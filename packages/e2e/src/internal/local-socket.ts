/**
 * Shared local-IPC primitives for background processes (`e2e run --step` and
 * `e2e session`): user-private directory creation/verification, socket probing,
 * exclusive lockfile claiming, and bounded line-delimited JSON reading.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net, { type Socket } from 'node:net';
import type { z } from 'zod';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';

/** A claim lock older than this was left by a process killed mid-claim. */
const STALE_LOCK_MS = 10_000;
/** How long a socket reachability probe waits before treating the peer as unresponsive. */
const PROBE_TIMEOUT_MS = 2_000;
/** Default ceiling on one buffered IPC line (64 MiB), enough for screenshots while capping memory. */
const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024;

/** Result of probing a local socket or named pipe. */
export type SocketProbe = 'listening' | 'absent' | 'error';

/** True while `lockPath` exists and is younger than `STALE_LOCK_MS` (a peer is actively claiming). */
export function isLockFresh(lockPath: string): boolean {
  const stat = fs.statSync(lockPath, { throwIfNoEntry: false });
  return stat !== undefined && Date.now() - stat.mtimeMs < STALE_LOCK_MS;
}

export interface PrivateDirOptions {
  /** Optional environment variable name that overrides this directory, quoted in remediation hints. */
  readonly envVar?: string | undefined;
}

const WINDOWS_SYSTEM_TRUSTEES = new Set(['SY', 'S-1-5-18', 'BA', 'S-1-5-32-544']);
const WINDOWS_ALLOW_ACE_TYPES = new Set(['A', 'OA', 'XA', 'AL']);
let cachedWindowsUserSid: string | undefined;

/** Returns the current Windows user's SID via `whoami /user /fo csv /nh` (locale-independent). */
function currentWindowsUserSid(): string | undefined {
  if (cachedWindowsUserSid !== undefined) return cachedWindowsUserSid;
  try {
    const out = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 5_000 });
    const match = /"(S-1-[0-9-]+)"/.exec(out);
    if (match?.[1] !== undefined) {
      cachedWindowsUserSid = match[1];
      return cachedWindowsUserSid;
    }
  } catch {
    // Fall through: callers fail closed when SID cannot be verified.
  }
  return undefined;
}

/**
 * Verifies a Windows SDDL string has a safe owner (`O:`) and a non-empty DACL
 * (`D:`) granting access only to `userSid`, SYSTEM, or Built-in Administrators.
 * Fails closed when the owner or DACL section is absent.
 */
function isWindowsSddlPrivate(sddl: string, userSid: string): boolean {
  const allowed = (trustee: string): boolean => {
    const upper = trustee.trim().toUpperCase();
    return upper === userSid.toUpperCase() || WINDOWS_SYSTEM_TRUSTEES.has(upper);
  };
  const ownerMatch = /(?:^|[^A-Za-z])O:([A-Za-z0-9-]+?)(?=[GDS]:|$)/.exec(sddl);
  if (ownerMatch?.[1] === undefined || !allowed(ownerMatch[1])) return false;

  const daclIndex = sddl.indexOf('D:');
  if (daclIndex === -1) return false;
  const afterDacl = sddl.slice(daclIndex + 2);
  const saclMatch = /(?:^|\))S:/.exec(afterDacl);
  const dacl = saclMatch === null ? afterDacl : afterDacl.slice(0, saclMatch.index + (saclMatch[0].startsWith(')') ? 1 : 0));
  if (dacl.includes('NO_ACCESS_CONTROL')) return false;

  const aces = [...dacl.matchAll(/\(([^)]*)\)/g)];
  if (aces.length === 0) return false;
  for (const [, body] of aces) {
    if (body === undefined) return false;
    const fields = body.split(';');
    if (fields.length < 6) return false;
    const aceType = fields[0]?.trim().toUpperCase() ?? '';
    const trustee = fields[5]?.trim() ?? '';
    // Any Allow ACE (standard, object, callback) for another principal exposes token metadata.
    if (WINDOWS_ALLOW_ACE_TYPES.has(aceType) && !allowed(trustee)) {
      return false;
    }
  }
  return true;
}

/**
 * Reads both owner (`O:`) and DACL (`D:`) SDDL for `dir` via .NET `Get-Acl`
 * (locale-independent, passing `dir` through the environment to avoid quoting issues).
 */
function readWindowsOwnerAndDaclSddl(dir: string): string {
  return execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "(Get-Acl -LiteralPath $env:E2E_ACL_PATH).GetSecurityDescriptorSddlForm('Owner,Access')",
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, E2E_ACL_PATH: dir },
      windowsHide: true,
      timeout: 5_000,
    },
  ).trim();
}

/**
 * Verifies (and, for freshly created directories, enforces) a user-private ACL
 * and owner on Windows using locale-independent SIDs and Owner+Access SDDL.
 */
function ensureWindowsPrivateDir(dir: string, created: boolean, envHint: string): void {
  const deny = (reason: string, cause?: unknown): never => {
    if (created) {
      try {
        fs.rmdirSync(dir);
      } catch {
        // Best-effort cleanup so a freshly created unrestricted directory is not left behind.
      }
    }
    throw new ConfigurationError('POLICY_DENIED', `${dir} ${reason}${envHint} and run again`, cause === undefined ? undefined : { cause });
  };
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    deny('must be a real directory only you can open; remove it');
  }
  const sid = currentWindowsUserSid();
  if (sid === undefined) {
    deny('privacy could not be verified (could not read current Windows user SID); fix permissions');
  }
  if (created) {
    try {
      execFileSync('icacls', [dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '/grant:r', '*S-1-5-18:(OI)(CI)F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5_000,
      });
    } catch (cause) {
      deny('could not be restricted to your Windows user account; fix its ACL', cause);
    }
  }
  try {
    const sddl = readWindowsOwnerAndDaclSddl(dir);
    if (sddl === '' || !isWindowsSddlPrivate(sddl, sid!)) {
      deny('must be owned by you and have a Windows ACL restricted to your user account; remove it or tighten its permissions');
    }
  } catch (cause) {
    if (cause instanceof ConfigurationError) throw cause;
    deny('Windows owner and ACL could not be verified; tighten its permissions', cause);
  }
}

/**
 * Ensures `dir` exists with mode `0o700` and verifies it is a real directory
 * private to the current user (POSIX uid/mode check, Windows SDDL ACL check).
 * Fails closed when privacy cannot be confirmed.
 */
export function ensurePrivateDir(dir: string, options: PrivateDirOptions = {}): string {
  const envHint = options.envVar === undefined ? '' : `, or set ${options.envVar} to a private path`;
  const existed = fs.existsSync(dir);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code !== 'EEXIST' && code !== 'ENOTDIR') throw cause;
    throw new ConfigurationError('POLICY_DENIED', `${dir} must be a directory, and a file is in the way; remove it${envHint} and run again`, { cause });
  }
  const uid = process.getuid?.();
  if (uid !== undefined) {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
      throw new ConfigurationError(
        'POLICY_DENIED',
        `${dir} must be a directory only you can open (mode 0700); remove it, fix its permissions${envHint} and run again`,
      );
    }
    return dir;
  }
  if (process.platform === 'win32') {
    ensureWindowsPrivateDir(dir, !existed, envHint);
    return dir;
  }
  throw new ConfigurationError('POLICY_DENIED', `${dir} privacy could not be verified on this platform${envHint} and run again`);
}

/**
 * Probes `socket` within `timeoutMs`: `listening` when a peer accepts,
 * `absent` only on `ENOENT` or `ECONNREFUSED`, and `error` on timeouts or
 * indeterminate errors (resource limits, permissions). Always destroys the
 * probe socket immediately so a wedged peer cannot hold it open.
 */
export function probeSocket(socket: string, timeoutMs = PROBE_TIMEOUT_MS, signal?: AbortSignal): Promise<SocketProbe> {
  if (signal?.aborted === true) return Promise.resolve('error');
  return new Promise((resolve) => {
    let settled = false;
    const finish = (status: SocketProbe): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      connection.destroy();
      resolve(status);
    };
    const onAbort = (): void => finish('error');
    const timer = setTimeout(() => finish('error'), timeoutMs);
    timer.unref();
    const connection = net.connect(socket, () => finish('listening'));
    connection.on('error', (cause: NodeJS.ErrnoException) => {
      finish(cause.code === 'ENOENT' || cause.code === 'ECONNREFUSED' ? 'absent' : 'error');
    });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Probes whether a process is currently listening on `socket`. */
export async function isSocketListening(socket: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  return (await probeSocket(socket, timeoutMs)) === 'listening';
}

/** Removes a POSIX socket file; Windows named pipes vanish with their process. */
function removeSocket(socket: string): void {
  if (process.platform !== 'win32') fs.rmSync(socket, { force: true });
}

export interface ClaimSocketMessages {
  readonly busy: string;
  readonly staleLock: (lockPath: string) => string;
}

/** Steps a caller runs while it holds the claim lock. */
export interface ClaimSocketHooks {
  /** Whether a peer already serves this address on another socket, which `listen` cannot detect (a per-process named pipe). */
  readonly occupied?: (() => Promise<boolean>) | undefined;
  /** Runs once listening, before the lock is released, so peers that wait on the lock see what it records. */
  readonly claimed?: (() => void) | undefined;
}

/**
 * Listens on `address.socket` under an exclusive `address.lock` file so two
 * processes starting concurrently over a dead socket cannot race. Removes the
 * socket on process exit if the server is still listening; otherwise
 * `server.close()` unlinks it.
 */
export async function claimSocket(
  server: net.Server,
  address: { readonly socket: string; readonly lock: string },
  messages: ClaimSocketMessages,
  hooks: ClaimSocketHooks = {},
): Promise<void> {
  const busy = (cause: unknown): ConfigurationError =>
    new ConfigurationError('RUNNER_BUSY', messages.busy, { cause });
  const listen = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const onError = (cause: Error): void => {
        server.off('listening', onListening);
        reject(cause);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(address.socket);
    });

  let held: number;
  try {
    held = fs.openSync(address.lock, 'wx', 0o600);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
    // Never removed here: two starters that both found it stale could both take it.
    const made = fs.statSync(address.lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
    if (Date.now() - made < STALE_LOCK_MS) throw busy(cause);
    throw new ConfigurationError('RUNNER_BUSY', messages.staleLock(address.lock), { cause });
  }

  try {
    if ((await hooks.occupied?.()) === true) throw busy(undefined);
    try {
      await listen();
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw cause;
      // Only reclaim a POSIX socket whose probe confirmed nothing listens on it.
      if (process.platform === 'win32' || (await probeSocket(address.socket)) !== 'absent') throw busy(cause);
      removeSocket(address.socket);
      await listen();
    }
    hooks.claimed?.();
  } finally {
    fs.closeSync(held);
    fs.rmSync(address.lock, { force: true });
  }

  const removeOnExit = (): void => {
    if (server.listening) removeSocket(address.socket);
  };
  process.once('exit', removeOnExit);
  server.once('close', () => process.off('exit', removeOnExit));
}

/** One JSON message `schema` reads, or undefined when the line is not one. */
export function parseLine<T>(line: string, schema: z.ZodType<T>): T | undefined {
  try {
    return schema.parse(JSON.parse(line));
  } catch {
    return undefined;
  }
}

export interface ReadSocketLinesOptions {
  /** Maximum UTF-8 bytes accepted for one line (or a getter so limits can grow after authentication). */
  readonly maxBytes?: number | (() => number) | undefined;
}

/**
 * Delivers complete lines even when split across chunks. Return false from
 * `receive` to stop reading. Destroys `socket` if a single buffered line
 * exceeds `maxBytes`.
 */
export function readSocketLines(
  socket: Socket,
  receive: (line: string, buffered: string) => boolean,
  options: ReadSocketLinesOptions = {},
): void {
  let chunks: Buffer[] = [];
  let pendingBytes = 0;
  const limit = (): number => {
    const raw = options.maxBytes;
    if (typeof raw === 'function') return raw();
    return raw ?? DEFAULT_MAX_LINE_BYTES;
  };

  const read = (raw: Buffer | string): void => {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
    let offset = 0;

    for (;;) {
      const end = chunk.indexOf(0x0a, offset);
      if (end === -1) {
        const rest = offset === 0 ? chunk : chunk.subarray(offset);
        if (rest.length > 0) {
          pendingBytes += rest.length;
          if (pendingBytes > limit()) {
            socket.off('data', read);
            socket.destroy();
            return;
          }
          chunks.push(rest);
        }
        return;
      }

      const part = chunk.subarray(offset, end);
      const lineBytes = pendingBytes + part.length;
      if (lineBytes > limit()) {
        socket.off('data', read);
        socket.destroy();
        return;
      }

      const line = chunks.length === 0 ? part.toString('utf8') : Buffer.concat([...chunks, part], lineBytes).toString('utf8');
      chunks = [];
      pendingBytes = 0;
      offset = end + 1;

      // Decode the unread suffix only when the receiver actually inspects the second argument.
      const buffered = receive.length >= 2 && offset < chunk.length ? chunk.subarray(offset).toString('utf8') : '';
      if (receive(line, buffered)) {
        continue;
      }

      socket.off('data', read);
      return;
    }
  };

  socket.on('data', read);
}
