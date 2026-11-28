/**
 * The lock a process holds while it writes a project's Electron binary, so
 * two never extract into one `electron` package at once. A file that names
 * its holder, as `e2e` keeps for its login store (`internal/file-lock.ts`),
 * which an engine cannot import.
 */

import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** Where the lock of the `electron` package at `directory` is: beside its `install.js`, so projects that link to one package share one lock. */
export function installLockPath(directory: string): string {
  return path.join(directory, '.e2e-install.lock');
}

const RETRY_MS = 50;
/** How long a lock may go untouched before waiters take it over, whoever it names. */
const STALE_MS = 10_000;

/**
 * Waits for the lock at `lockPath` and returns its release. `onWait` is
 * called once, when another process holds it.
 */
export async function holdInstallLock(lockPath: string, onWait: () => void): Promise<() => void> {
  const token = `${holderHost()} ${process.pid} ${randomUUID()}`;
  let waited = false;
  for (;;) {
    if (claim(lockPath, token)) {
      const heartbeat = setInterval(() => {
        if (readLock(lockPath) === token) touch(lockPath);
      }, STALE_MS / 4);
      heartbeat.unref();
      return () => {
        clearInterval(heartbeat);
        if (readLock(lockPath) === token) rmSync(lockPath, { force: true });
      };
    }
    if (abandoned(lockPath) && breakAbandoned(lockPath)) continue;
    if (!waited) onWait();
    waited = true;
    await sleep(RETRY_MS);
  }
}

/** Creates `lockPath` holding `token`, false when it exists; a lock whose write failed is removed. */
function claim(lockPath: string, token: string): boolean {
  let fd: number;
  try {
    fd = openSync(lockPath, 'wx', 0o600);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw cause;
  }
  try {
    writeFileSync(fd, token);
  } catch (cause) {
    rmSync(lockPath, { force: true });
    throw cause;
  } finally {
    closeSync(fd);
  }
  return true;
}

/** This host and, where the system has them, its pid namespace: a container on the same host sees none of the pids outside it. */
function holderHost(): string {
  try {
    return `${hostname()}/${readlinkSync('/proc/self/ns/pid')}`;
  } catch {
    return hostname();
  }
}

/** Marks the lock as held now. */
function touch(lockPath: string): void {
  const now = new Date();
  try {
    utimesSync(lockPath, now, now);
  } catch {
    // Released meanwhile.
  }
}

/** The lock's holder token, undefined when there is no lock. */
function readLock(lockPath: string): string | undefined {
  try {
    return readFileSync(lockPath, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * True when the lock's holder on this host and pid namespace has exited, or
 * the lock has gone untouched for the stale bound, which covers another
 * host's holder and a pid another program now has.
 */
function abandoned(lockPath: string): boolean {
  const [host, pid] = (readLock(lockPath) ?? '').split(' ');
  if (host === holderHost() && pid !== undefined && /^\d+$/.test(pid) && !running(Number(pid))) return true;
  try {
    return Date.now() - statSync(lockPath).mtimeMs > STALE_MS;
  } catch {
    return false;
  }
}

/** True while `pid` exists, whoever owns it. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    // EPERM: the process exists but belongs to another user.
    return (cause as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Removes an abandoned lock, false when another waiter is removing it. The
 * waiter checks again inside its turn, so a lock created since stays.
 */
function breakAbandoned(lockPath: string): boolean {
  const breaker = `${lockPath}.break`;
  if (!claim(breaker, `${holderHost()} ${process.pid} ${randomUUID()}`)) {
    if (abandoned(breaker)) rmSync(breaker, { force: true });
    return false;
  }
  try {
    if (abandoned(lockPath)) rmSync(lockPath, { force: true });
    return true;
  } finally {
    rmSync(breaker, { force: true });
  }
}
