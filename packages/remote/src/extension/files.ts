/**
 * Members that read or write a file on the machine they run on. On a remote
 * target that is the host, not the runner where the test names or opens the
 * file, so the file crosses: one a member reads goes to the host before the
 * call, and one it wrote comes back to the runner with its result.
 *
 * Which members those are is the engine's to say (`Engine.files`), and each
 * side reads its own copy of the engine, never what the other side sent. The
 * runner also names a function by where the test reached it (the member it
 * called, or a member of a value its own callback was handed), never by the
 * name the host gave it. So a file leaves the runner only when the test
 * passed its path to a member the runner's engine lists, and a host cannot
 * have one sent by describing a member as something else.
 */

import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Engine } from '@e2e-dev/core/engine';
import type { SessionFiles } from '../channel.ts';
import { isPlainObject } from './codec.ts';

/** Call arguments that name files on the host instead of the runner. */
export interface SentArgs {
  readonly args: readonly unknown[];
  /** Names the runner's path again where an error the call failed with names the host's. */
  readonly restore: (cause: unknown) => unknown;
}

/** The members of `engine` that `direction` names, for a lookup per call. */
export function fileMembers(engine: Engine, direction: 'reads' | 'writes'): ReadonlySet<string> {
  const names: unknown = engine.files?.[direction];
  return new Set(Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : []);
}

/**
 * Runner side: sends the file the first of `args` names when `place`, the
 * member as the runner itself names it, is one of `reads`, and resolves to
 * the arguments naming its copy on the host. The path is the one the test
 * passed: a string, or the `path` of an object. Undefined, at once, for a
 * call that names no file.
 */
export function sendArgs(files: SessionFiles, projectRoot: string, reads: ReadonlySet<string>, place: string, args: readonly unknown[], signal: AbortSignal | undefined): Promise<SentArgs> | undefined {
  if (!reads.has(place)) return undefined;
  const [first, ...rest] = args;
  // Anything but a non-empty string goes as it is, so the engine refuses it as it would locally.
  const named = isPlainObject(first) ? first['path'] : first;
  if (typeof named !== 'string' || named === '') return undefined;
  const local = path.resolve(projectRoot, named);
  return stage(files, local, signal).then((remote) => ({
    args: [isPlainObject(first) ? { ...first, path: remote } : remote, ...rest],
    restore: (cause) => renamed(cause, remote, local),
  }));
}

/**
 * Host side: when `member`, a step of the host's own engine, is one of
 * `writes`, sends each file its result names to the runner, and resolves to
 * the result naming the runner's copies. Where a copy lands is the runner's
 * choice alone (`SessionFiles.send`): the host names a file to read here,
 * never a place to write there.
 */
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

/**
 * The host path that stands for the runner's `local`: a copy of the file,
 * else a path the member fails on as it would on `local`. A directory
 * becomes an empty one of the same name, so its contents never cross, and a
 * path that cannot be read becomes a name in an empty directory.
 */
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
    // The host's separator, which need not be the runner's.
    return `${dir}${dir.includes('\\') && !dir.includes('/') ? '\\' : '/'}${name}`;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** `cause` with every mention of `remote` in its message replaced by `local`, as a local target would name the file. */
function renamed(cause: unknown, remote: string, local: string): unknown {
  if (cause instanceof Error && cause.message.includes(remote)) cause.message = cause.message.replaceAll(remote, local);
  return cause;
}
