
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConfigurationError, type Engine } from '@e2e-dev/core/engine';
import type { SessionFiles } from '../channel.ts';
import { isPlainObject } from './codec.ts';

export interface SentArgs {
  readonly args: readonly unknown[];
  readonly restore: (cause: unknown) => unknown;
}

export interface FileRead {
  readonly path: 'argument' | 'property';
  readonly build: boolean;
}

export function fileReads(engine: Engine): ReadonlyMap<string, FileRead> {
  const entries: unknown = engine.files?.reads;
  const reads = new Map<string, FileRead>();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!isPlainObject(entry)) continue;
    const { member, path: shape, build } = entry;
    if (typeof member === 'string' && (shape === 'argument' || shape === 'property')) reads.set(member, { path: shape, build: build === true });
  }
  return reads;
}

export function fileWrites(engine: Engine): ReadonlySet<string> {
  const names: unknown = engine.files?.writes;
  return new Set(Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : []);
}

export function sendArgs(files: SessionFiles, projectRoot: string, reads: ReadonlyMap<string, FileRead>, place: string, args: readonly unknown[], signal: AbortSignal | undefined): Promise<SentArgs> | undefined {
  const read = reads.get(place);
  if (read === undefined) return undefined;
  const [first, ...rest] = args;
  const holder = read.path === 'property' && isPlainObject(first) ? first : undefined;
  const named = namedPath(read, args);
  if (named === undefined) return undefined;
  if (read.build && files.builds === false) return Promise.reject(refusedBuild(place));
  const local = path.resolve(projectRoot, named);
  return stage(files, local, signal).then((remote) => ({
    args: [holder === undefined ? remote : { ...holder, path: remote }, ...rest],
    restore: (cause) => renamed(cause, remote, local),
  }));
}

export function sendResult(files: SessionFiles, listed: boolean, result: Promise<unknown>, signal: AbortSignal): Promise<unknown> {
  if (!listed) return result;
  const one = async (value: unknown): Promise<unknown> => {
    if (!isPlainObject(value) || typeof value['path'] !== 'string') return value;
    return { ...value, path: await files.send(value['path'], { signal }) };
  };
  return result.then(async (value) => {
    if (!Array.isArray(value)) return one(value);
    const sent: unknown[] = [];
    for (const item of value) sent.push(await one(item));
    return sent;
  });
}

export function namedPath(read: FileRead, args: readonly unknown[]): string | undefined {
  const [first] = args;
  const holder = read.path === 'property' && isPlainObject(first) ? first : undefined;
  const named = read.path === 'property' ? holder?.['path'] : first;
  return typeof named === 'string' && named !== '' ? named : undefined;
}

export function refusedBuild(place: string): ConfigurationError {
  return new ConfigurationError('POLICY_DENIED', `${place} installs a build the runner sends, which this host does not take; start the host with allowUploads: true`);
}

async function stage(files: SessionFiles, local: string, signal: AbortSignal | undefined): Promise<string> {
  const options = signal === undefined ? {} : { signal };
  const stats = await stat(local).catch(() => undefined);
  if (stats !== undefined) return files.send(local, options);
  const name = path.basename(local);
  const scratch = await mkdtemp(path.join(tmpdir(), 'e2e-remote-'));
  try {
    const dir = await files.send(scratch, options);
    if (name === '') return dir;
    return `${dir}${dir.includes('\\') && !dir.includes('/') ? '\\' : '/'}${name}`;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function renamed(cause: unknown, remote: string, local: string): unknown {
  if (cause instanceof Error && cause.message.includes(remote)) cause.message = cause.message.replaceAll(remote, local);
  return cause;
}
