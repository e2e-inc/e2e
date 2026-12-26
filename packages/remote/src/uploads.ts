import { lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createReadStream, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { connect, createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { TestError } from '@e2e-dev/core/engine';
import type { SessionFiles } from './channel.ts';

type Entry = { name: string; mode?: number; link?: string };
const prefix = `e2e-remote-${process.getuid?.() ?? 'user'}-`;
const claimMs = 60_000;

function lockAddress(dir: string) {
  return process.platform === 'win32' ? '\\\\.\\pipe\\' + basename(dir) : join(dir, 'lock');
}

async function ownerState(dir: string): Promise<'live' | 'dead' | 'unknown'> {
  const info = await lstat(dir).catch(() => undefined);
  if (!info?.isDirectory()) return 'unknown';
  const young = Date.now() - Math.max(info.birthtimeMs, info.mtimeMs) < claimMs;
  if (process.platform !== 'win32') {
    const lock = await lstat(lockAddress(dir)).catch(() => undefined);
    if (!lock) return young ? 'unknown' : 'dead';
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

export async function sweep() {
  for (const name of await readdir(tmpdir())) {
    if (!name.startsWith(prefix)) continue;
    const dir = join(tmpdir(), name);
    if ((await ownerState(dir)) === 'dead') await rm(dir, { recursive: true, force: true });
  }
}

async function claim() {
  const dir = await mkdtemp(resolve(tmpdir(), prefix));
  const lock = createServer((socket) => socket.destroy()).unref();
  lock.on('error', () => {});
  try {
    lock.listen(lockAddress(dir));
    await once(lock, 'listening');
  } catch {
    if (process.platform !== 'win32') {
      await rm(lockAddress(dir), { force: true });
      await writeFile(lockAddress(dir), '');
    }
  }
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

let home: Promise<string> | undefined;

export async function scratch(kind = 'run-') {
  home ??= claim().catch((error: unknown) => {
    home = undefined;
    throw error;
  });
  return mkdtemp(join(await home, kind));
}

function safe(name: string) {
  if (
    typeof name !== 'string' ||
    name.split('/').some((part) => !part || part === '.' || part === '..' || /[\\:\0]|[. ]$/.test(part))
  ) {
    throw new Error('Unsafe upload path');
  }
  return name;
}

export function buildPath(path: string | undefined) {
  if (path === undefined) return undefined;
  const parts = path.split(/[\\/]/);
  const rooted = isAbsolute(path) || /^[a-zA-Z]:[\\/]|^\\\\/.test(path);
  const name =
    rooted || parts.includes('..')
      ? (parts.findLast((part) => part !== '') ?? '')
      : parts
          .join('/')
          .replace(/^(\.\/)+/, '')
          .replace(/\/$/, '');
  return safe(name === '' || name === '.' ? 'app' : name);
}

function settle(from: readonly string[], link: string, links: ReadonlyMap<string, string>) {
  const at = [...from];
  const ahead = link.split('/');
  let hops = 0;
  for (let part = ahead.shift(); part !== undefined; part = ahead.shift()) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (at.pop() === undefined) return false;
      continue;
    }
    at.push(part);
    const next = links.get(at.join('/'));
    if (next === undefined) continue;
    if (++hops > 64) return false;
    at.pop();
    ahead.unshift(...next.split('/'));
  }
  return true;
}

function contained(path: string, names: readonly string[], links: readonly Entry[]) {
  const inside = (name: string) => name.slice(path.length + 1);
  const targets = new Map(links.map((entry) => [inside(entry.name), entry.link!]));
  for (const name of names) {
    const parts = inside(name).split('/');
    for (let depth = 1; depth < parts.length; depth++) {
      if (targets.has(parts.slice(0, depth).join('/'))) return false;
    }
  }
  return links.every((entry) => settle(inside(entry.name).split('/').slice(0, -1), entry.link!, targets));
}

export async function* archive(file: string, name: string, signal: AbortSignal): AsyncGenerator<string | Buffer> {
  signal.throwIfAborted();
  yield* entries(await realpath(file), name, signal);
}

export async function archiveDigest(file: string, name: string, signal: AbortSignal) {
  const hash = createHash('sha256');
  for await (const chunk of archive(file, name, signal)) hash.update(chunk);
  return hash.digest('hex');
}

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

export async function extract(root: string, source: AsyncIterable<Buffer>, signal: AbortSignal) {
  let path: string | undefined;
  let output: Awaited<ReturnType<typeof open>> | undefined;
  const links: Entry[] = [];
  const names: string[] = [];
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
      names.push(name);
      if (name !== path && !name.startsWith(path + '/')) throw new Error('Entry outside uploaded build');
      const file = join(root, name);
      if ('mtime' in header && entry.link === undefined) {
        if (typeof header.mtime !== 'number' || !Number.isFinite(header.mtime)) throw new Error('Invalid upload time');
        times.set(file, header.mtime / 1000);
      }
      if (entry.link !== undefined) {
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
  if (!contained(path, names, links)) throw new Error('Unsafe upload link');
  for (const entry of links) {
    signal.throwIfAborted();
    await symlink(entry.link!, join(root, entry.name));
  }
  const bundle = await realpath(join(root, path));
  for (const entry of links) {
    signal.throwIfAborted();
    const file = join(root, entry.name);
    const target = await realpath(file)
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
