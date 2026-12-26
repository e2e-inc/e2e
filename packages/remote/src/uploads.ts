import { lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createReadStream, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { connect, createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { TestError, type EngineApp } from '@e2e-dev/core/engine';
import type { SessionFiles } from './channel.ts';

type Entry = { name: string; mode?: number; link?: string };
const prefix = `e2e-remote-${process.getuid?.() ?? 'user'}-`;
/** How long a directory may exist without its lock before it counts as abandoned. */
const claimMs = 60_000;

/** Where the host that owns `dir` listens for as long as it lives. A named pipe on Windows, which has no socket files. */
function lockAddress(dir: string) {
  return process.platform === 'win32' ? '\\\\.\\pipe\\' + basename(dir) : join(dir, 'lock');
}

/** Ask whether the host that owns `dir` is alive, which its pid cannot say: pids repeat in a container. */
async function ownerState(dir: string): Promise<'live' | 'dead' | 'unknown'> {
  const info = await lstat(dir).catch(() => undefined);
  if (!info?.isDirectory()) return 'unknown';
  const young = Date.now() - Math.max(info.birthtimeMs, info.mtimeMs) < claimMs;
  if (process.platform !== 'win32') {
    const lock = await lstat(lockAddress(dir)).catch(() => undefined);
    // A host claims its directory just after creating it, so one without a lock is only abandoned once it is old.
    if (!lock) return young ? 'unknown' : 'dead';
    // A host that could not listen left a plain file, and nothing can tell whether it lives.
    if (!lock.isSocket()) return 'unknown';
  }
  const code = await new Promise<string | undefined>((done) => {
    const socket = connect(lockAddress(dir));
    socket.once('connect', () => {
      socket.destroy();
      done(undefined);
    });
    socket.once('error', (error: NodeJS.ErrnoException) => done(error.code ?? 'UNKNOWN'));
  });
  if (code === undefined) return 'live';
  if (code === 'ECONNREFUSED') return 'dead';
  return code === 'ENOENT' && !young ? 'dead' : 'unknown';
}

/** Remove only dead owners' scratch trees, leaving concurrent hosts and runners alone. */
export async function sweep() {
  for (const name of await readdir(tmpdir())) {
    if (!name.startsWith(prefix)) continue;
    const dir = join(tmpdir(), name);
    if ((await ownerState(dir)) === 'dead') await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Claim a directory for everything this process stages. The claim is a
 * listening socket, which ends with the process however it ends, so the next
 * one to start can tell these files are abandoned.
 */
async function claim() {
  const dir = await mkdtemp(resolve(tmpdir(), prefix));
  const lock = createServer((socket) => socket.destroy()).unref();
  lock.on('error', () => {});
  try {
    lock.listen(lockAddress(dir));
    await once(lock, 'listening');
  } catch {
    // The path is too long for a socket. Without a lock nobody sweeps this directory but its owner.
    if (process.platform !== 'win32') {
      await rm(lockAddress(dir), { force: true });
      await writeFile(lockAddress(dir), '');
    }
  }
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

let home: Promise<string> | undefined;

/**
 * Allocate a private directory under the one this process claimed: a project
 * root per run by default, or with another `kind`, a home for a host's cache.
 */
export async function scratch(kind = 'run-') {
  home ??= claim().catch((error: unknown) => {
    home = undefined;
    throw error;
  });
  return mkdtemp(join(await home, kind));
}

/** Only portable relative components can enter the scratch tree. */
function safe(name: string) {
  if (
    typeof name !== 'string' ||
    name.split('/').some((part) => !part || part === '.' || part === '..' || /[\\:\0]|[. ]$/.test(part))
  ) {
    throw new Error('Unsafe upload path');
  }
  return name;
}

/**
 * The name a runner's build takes under the host's private root: its relative
 * path, or its last component when it is outside the project. The project
 * itself (`.`) is sent as `app`.
 */
export function buildPath(app: EngineApp) {
  const path = app.declared.appPath;
  if (path === undefined) return undefined;
  if (typeof path !== 'string') throw new Error('Invalid appPath');
  const name =
    isAbsolute(path) || path.split(/[\\/]/).includes('..')
      ? basename(path)
      : path
          .split(sep)
          .join('/')
          .replace(/^(\.\/)+/, '')
          .replace(/\/$/, '');
  return safe(name === '' || name === '.' ? 'app' : name);
}

/** Stream one bundle in bounded frames, without following embedded symlinks. */
export async function* archive(file: string, name: string, signal: AbortSignal): AsyncGenerator<string | Buffer> {
  signal.throwIfAborted();
  yield* entries(await realpath(file), name, signal);
}

/** Digests of files already hashed, by path and archive name. A directory has no cheap fingerprint, so it is hashed each time. */
const digests = new Map<string, { size: number; mtimeMs: number; digest: string }>();

/**
 * The sha256 of exactly what `archive(file, name)` yields, read through
 * without holding it. A host that has this digest is not sent the bytes.
 */
export async function archiveDigest(file: string, name: string, signal: AbortSignal) {
  const info = await stat(file);
  const key = file + '\0' + name;
  const known = digests.get(key);
  if (info.isFile() && known?.size === info.size && known.mtimeMs === info.mtimeMs) return known.digest;
  const hash = createHash('sha256');
  for await (const chunk of archive(file, name, signal)) hash.update(chunk);
  const digest = hash.digest('hex');
  if (info.isFile()) digests.set(key, { size: info.size, mtimeMs: info.mtimeMs, digest });
  return digest;
}

/** Follow only the declared root link. */
async function* entries(file: string, name: string, signal: AbortSignal): AsyncGenerator<string | Buffer> {
  signal.throwIfAborted();
  const info = await lstat(file);
  if (info.isDirectory()) {
    yield JSON.stringify({ name, mtime: info.mtimeMs }) + '\n';
    for (const child of await readdir(file)) yield* entries(join(file, child), name + '/' + safe(child), signal);
  } else if (info.isFile()) {
    yield JSON.stringify({ name, mtime: info.mtimeMs, size: info.size, mode: info.mode & 0o777 }) + '\n';
    for await (const chunk of createReadStream(file, { signal })) yield chunk as Buffer;
  } else if (info.isSymbolicLink()) {
    yield JSON.stringify({ name, link: await readlink(file) }) + '\n';
  } else {
    throw new Error('Unsupported upload entry');
  }
}

/** Split on wire boundaries independent of HTTP chunk sizes. */
async function* lines(source: AsyncIterable<Buffer>) {
  let pending = Buffer.alloc(0);
  let remaining = 0;
  for await (let chunk of source) {
    while (chunk.length) {
      if (remaining) {
        const count = Math.min(remaining, chunk.length);
        yield chunk.subarray(0, count);
        remaining -= count;
        chunk = chunk.subarray(count);
        continue;
      }
      const end = chunk.indexOf(10);
      pending = Buffer.concat([pending, end < 0 ? chunk : chunk.subarray(0, end)]);
      if (pending.length > 128 * 1024) throw new Error('Invalid upload frame');
      if (end < 0) break;
      const header: unknown = JSON.parse(pending.toString());
      if (header && typeof header === 'object' && 'mode' in header) {
        if (!('size' in header) || typeof header.size !== 'number') throw new Error('Missing upload size');
        if (!Number.isSafeInteger(header.size) || header.size < 0) throw new Error('Invalid upload size');
        remaining = header.size;
      }
      yield header;
      pending = Buffer.alloc(0);
      chunk = chunk.subarray(end + 1);
    }
  }
  if (pending.length || remaining) throw new Error('Incomplete upload');
}

/** Create links last so no archive write can follow a link. */
export async function extract(root: string, source: AsyncIterable<Buffer>, signal: AbortSignal) {
  let path: string | undefined;
  let output: Awaited<ReturnType<typeof open>> | undefined;
  const links: Entry[] = [];
  const times = new Map<string, number>();
  try {
    for await (const header of lines(source)) {
      signal.throwIfAborted();
      if (Buffer.isBuffer(header)) {
        if (!output) throw new Error('Unexpected upload content');
        await output.writeFile(header);
        continue;
      }
      await output?.close();
      output = undefined;

      if (!header || typeof header !== 'object' || !('name' in header) || typeof header.name !== 'string') {
        throw new Error('Invalid upload header');
      }
      const entry: Entry = { name: header.name };
      if ('link' in header) {
        if (typeof header.link !== 'string') throw new Error('Invalid upload link');
        entry.link = header.link;
      }
      if ('mode' in header) {
        if (typeof header.mode !== 'number') throw new Error('Invalid upload mode');
        entry.mode = header.mode;
      }
      const name = safe(entry.name);
      path ??= name;
      if (name !== path && !name.startsWith(path + '/')) throw new Error('Entry outside uploaded build');
      const file = join(root, name);
      if ('mtime' in header && entry.link === undefined) {
        if (typeof header.mtime !== 'number' || !Number.isFinite(header.mtime)) throw new Error('Invalid upload time');
        times.set(file, header.mtime / 1000);
      }
      if (entry.link !== undefined) {
        // A bundle may link upward within itself (`sub/back -> ../file`), so `..` is judged by where it lands.
        if (entry.link === '' || isAbsolute(entry.link) || /[\\:\0]/.test(entry.link)) throw new Error('Unsafe upload link');
        if (name === path || relative(join(root, path), resolve(dirname(file), entry.link)).startsWith('..')) {
          throw new Error('Unsafe upload link');
        }
        links.push(entry);
      } else if (entry.mode !== undefined) {
        await mkdir(dirname(file), { recursive: true });
        output = await open(file, 'wx', entry.mode & 0o777);
      } else {
        await mkdir(file, { recursive: true });
      }
    }
  } finally {
    await output?.close();
  }
  if (!path) throw new Error('Missing upload');
  for (const entry of links) {
    signal.throwIfAborted();
    await symlink(entry.link!, join(root, entry.name));
  }
  // Through a linked directory, `..` can climb further than the link's own text says.
  const bundle = await realpath(join(root, path));
  for (const entry of links) {
    signal.throwIfAborted();
    const file = join(root, entry.name);
    // A link to nothing has no real path, but the directory it would land in does.
    const target = await realpath(file)
      // Not `join`, which would fold the `..` away before the file system sees it.
      .catch(() => realpath(dirname(file) + sep + dirname(entry.link!)))
      .catch(() => undefined);
    if (target !== undefined && relative(bundle, target).startsWith('..')) throw new Error('Unsafe upload link');
  }
  for (const [file, time] of times) {
    signal.throwIfAborted();
    await utimes(file, time, time);
  }
  return path;
}

/**
 * Check the sender's path before publishing it. `source` can be opened again,
 * so a cut transfer can restart, and `digest` hashes it for a receiver that
 * keeps what it was sent before.
 */
export function sessionFiles(
  closed: AbortSignal,
  send: (source: () => AsyncIterable<string | Buffer>, signal: AbortSignal, digest: () => Promise<string>) => Promise<string>,
): SessionFiles {
  return {
    async send(path, options) {
      const signal = options?.signal ? AbortSignal.any([closed, options.signal]) : closed;
      signal.throwIfAborted();
      try {
        await stat(path);
      } catch (error) {
        throw new TestError('INVALID_ARGUMENT', (error as Error).message);
      }
      signal.throwIfAborted();
      const name = safe(basename(path));
      return send(() => archive(path, name, signal), signal, () => archiveDigest(path, name, signal));
    },
  };
}

/** A fresh parent keeps equal base names distinct and isolates partial extractions. */
export async function stage(root: string, source: AsyncIterable<Buffer>, signal: AbortSignal) {
  signal.throwIfAborted();
  const dir = await mkdtemp(join(root, 'files-'));
  try {
    const name = await extract(dir, source, signal);
    signal.throwIfAborted();
    return join(dir, name);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
