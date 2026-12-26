
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Engine } from '@e2e-dev/core/engine';
import type { SessionFiles } from '../channel.ts';
import { isPlainObject } from './codec.ts';

export interface SentArgs {
  readonly args: readonly unknown[];
  readonly restore: (cause: unknown) => unknown;
}

export function fileMembers(engine: Engine, direction: 'reads' | 'writes'): ReadonlySet<string> {
  const names: unknown = engine.files?.[direction];
  return new Set(Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : []);
}

export function sendArgs(files: SessionFiles, projectRoot: string, reads: ReadonlySet<string>, place: string, args: readonly unknown[], signal: AbortSignal | undefined): Promise<SentArgs> | undefined {
  if (!reads.has(place)) return undefined;
  const [first, ...rest] = args;
  const named = isPlainObject(first) ? first['path'] : first;
  if (typeof named !== 'string' || named === '') return undefined;
  const local = path.resolve(projectRoot, named);
  return stage(files, local, signal).then((remote) => ({
    args: [isPlainObject(first) ? { ...first, path: remote } : remote, ...rest],
    restore: (cause) => renamed(cause, remote, local),
  }));
}

export function sendResult(files: SessionFiles, writes: ReadonlySet<string>, member: string, result: Promise<unknown>, signal: AbortSignal): Promise<unknown> {
  if (!writes.has(member)) return result;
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

async function stage(files: SessionFiles, local: string, signal: AbortSignal | undefined): Promise<string> {
  const options = signal === undefined ? {} : { signal };
  const stats = await stat(local).catch(() => undefined);
  if (stats?.isFile() === true) return files.send(local, options);
  const name = path.basename(local);
  const scratch = await mkdtemp(path.join(tmpdir(), 'e2e-remote-'));
  try {
    if (stats?.isDirectory() === true && name !== '') await mkdir(path.join(scratch, name));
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
