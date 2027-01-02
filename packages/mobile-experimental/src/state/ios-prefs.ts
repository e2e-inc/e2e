import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { EngineError } from '@e2e-dev/core/engine';
import { invalidState } from '../support.ts';
import {
  isEnoent,
  isValidPlistName,
  MAX_STATE_UNCOMPRESSED_BYTES,
} from './codec.ts';
import { commandFailure, type CommandExecOptions, type StateCommandRunner } from './runner.ts';

const EMPTY_PLIST = /<dict\s*\/>\s*<\/plist>/;
const MAX_PLIST_CONCURRENCY = 4;

async function runBounded<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  let failed: { readonly cause: unknown } | undefined;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (failed === undefined) {
      const index = next;
      if (index >= items.length) return;
      next += 1;
      try {
        await work(items[index]!);
      } catch (cause) {
        failed ??= { cause };
        return;
      }
    }
  });
  await Promise.all(workers);
  if (failed !== undefined) throw failed.cause;
}

interface SafeIosPrefsDir {
  readonly prefsDir: string;
  readonly exists: boolean;
}

function resolveSafeIosPrefsDir(containerDir: string): SafeIosPrefsDir | undefined {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync.native(containerDir);
  } catch {
    return undefined;
  }
  let current = canonicalRoot;
  let exists = true;
  for (const segment of ['Library', 'Preferences']) {
    const next = path.join(current, segment);
    if (exists) {
      let stat;
      try {
        stat = lstatSync(next);
      } catch (cause) {
        if (isEnoent(cause)) {
          exists = false;
          current = next;
          continue;
        }
        return undefined;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
    }
    current = next;
  }
  if (exists) {
    let canonicalPrefs: string;
    try {
      canonicalPrefs = realpathSync.native(current);
    } catch {
      return undefined;
    }
    if (!canonicalPrefs.startsWith(`${canonicalRoot}${path.sep}`)) return undefined;
    return { prefsDir: canonicalPrefs, exists: true };
  }
  return { prefsDir: current, exists: false };
}

function safeIosPlistIdentity(plistPath: string): { readonly inode?: string } | undefined {
  try {
    const stat = lstatSync(plistPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
    return { inode: `${stat.dev}:${stat.ino}` };
  } catch (cause) {
    return isEnoent(cause) ? {} : undefined;
  }
}

function isSafeIosPlistFile(plistPath: string): boolean {
  return safeIosPlistIdentity(plistPath) !== undefined;
}

function listContainerPlists(resolved: SafeIosPrefsDir, primaryPlistName: string): Set<string> {
  const names = new Set<string>();
  const seenInodes = new Set<string>();
  const add = (name: string): void => {
    const identity = safeIosPlistIdentity(path.join(resolved.prefsDir, name));
    if (identity === undefined) return;
    if (identity.inode !== undefined) {
      if (seenInodes.has(identity.inode)) return;
      seenInodes.add(identity.inode);
    }
    names.add(name);
  };
  add(primaryPlistName);
  if (!resolved.exists) return names;
  for (const name of readdirSync(resolved.prefsDir)) {
    if (!isValidPlistName(name)) continue;
    add(name);
  }
  return names;
}

export async function validatePlistMap(
  plists: ReadonlyMap<string, Buffer>,
  label: string,
  runner: StateCommandRunner,
  options: CommandExecOptions,
): Promise<void> {
  const entries = [...plists];
  for (const [name, plist] of entries) {
    if (plist.length === 0) {
      throw invalidState(`${label} (${name}) is empty`);
    }
  }
  await runBounded(entries, MAX_PLIST_CONCURRENCY, async ([name, plist]) => {
    const lint = await runner.execWithStdin('plutil', ['-lint', '-s', '-'], plist, options);
    if (lint.exitCode !== 0) {
      throw invalidState(`${label} (${name}) is not a valid plist`);
    }
  });
}

export async function exportIosContainerPreferences(
  udid: string,
  containerDir: string,
  primaryPlistName: string,
  runner: StateCommandRunner,
  options: CommandExecOptions,
  limits?: {
    readonly maxUncompressedBytes?: number;
    readonly onUncompressedBytes?: (bytes: number) => void;
  },
): Promise<Map<string, Buffer>> {
  const exported = new Map<string, Buffer>();
  const resolved = resolveSafeIosPrefsDir(containerDir);
  if (resolved === undefined) return exported;
  const names = [...listContainerPlists(resolved, primaryPlistName)];
  let remaining = limits?.maxUncompressedBytes ?? MAX_STATE_UNCOMPRESSED_BYTES;
  let exportedBytes = 0;
  for (let offset = 0; offset < names.length; offset += MAX_PLIST_CONCURRENCY) {
    const batch = names.slice(offset, offset + MAX_PLIST_CONCURRENCY);
    const maxPerRead = Math.max(1024, remaining);
    const fetched: Array<Buffer | undefined> = Array.from({ length: batch.length }, () => undefined);
    await runBounded(
      batch.map((name, index) => ({ name, index })),
      MAX_PLIST_CONCURRENCY,
      async ({ name, index }) => {
        const plistPath = path.join(resolved.prefsDir, name);
        if (!isSafeIosPlistFile(plistPath)) return;
        const result = await runner.execBuffer(
          'xcrun',
          ['simctl', 'spawn', udid, 'defaults', 'export', plistPath, '-'],
          { ...options, maxBytes: maxPerRead },
        );
        if (result.exitCode !== 0) {
          const detail = result.stderr.trim();
          if (/does not exist|not found/i.test(detail)) return;
          throw commandFailure(`could not export iOS preferences "${name}" on simulator ${udid}`, result.stderr);
        }
        if (result.stdout.length === 0 || EMPTY_PLIST.test(result.stdout.toString('utf8'))) return;
        fetched[index] = result.stdout;
      },
    );
    for (let index = 0; index < batch.length; index += 1) {
      const stdout = fetched[index];
      if (stdout === undefined) continue;
      const name = batch[index]!;
      if (stdout.length > remaining) {
        throw new EngineError('ENGINE_FAILURE', `iOS preferences (${name}) exceeds the session state limit`, {
          retryable: false,
        });
      }
      exported.set(name, stdout);
      remaining -= stdout.length;
      exportedBytes += stdout.length;
    }
  }
  limits?.onUncompressedBytes?.(exportedBytes);
  return exported;
}

export async function importIosContainerPreferences(
  udid: string,
  containerDir: string,
  capturedPlists: ReadonlyMap<string, Buffer>,
  runner: StateCommandRunner,
  options: CommandExecOptions,
): Promise<void> {
  if (capturedPlists.size === 0) return;
  let resolved = resolveSafeIosPrefsDir(containerDir);
  if (resolved === undefined) {
    throw invalidState('iOS container Library/Preferences is not a safe directory');
  }
  if (!resolved.exists) {
    const canonicalRoot = realpathSync.native(containerDir);
    let current = canonicalRoot;
    let restoredLibMode: { readonly dir: string; readonly mode: number } | undefined;
    try {
      for (const segment of ['Library', 'Preferences']) {
        const next = path.join(current, segment);
        let stat;
        try {
          stat = lstatSync(next);
        } catch (cause) {
          if (isEnoent(cause)) {
            mkdirSync(next, { mode: 0o755 });
            current = next;
            continue;
          }
          throw cause;
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw invalidState('iOS container Library/Preferences is not a safe directory');
        }
        if (segment === 'Library' && (stat.mode & 0o700) !== 0o700) {
          restoredLibMode = { dir: next, mode: stat.mode & 0o777 };
          chmodSync(next, (stat.mode & 0o777) | 0o700);
        }
        current = next;
      }
    } finally {
      if (restoredLibMode !== undefined) {
        chmodSync(restoredLibMode.dir, restoredLibMode.mode);
      }
    }
    resolved = resolveSafeIosPrefsDir(containerDir);
    if (resolved === undefined || !resolved.exists) {
      throw invalidState('iOS container Library/Preferences is not a safe directory');
    }
  }
  const prefsDir = resolved.prefsDir;
  await runBounded([...capturedPlists], MAX_PLIST_CONCURRENCY, async ([name, plist]) => {
    const plistPath = path.join(prefsDir, name);
    if (!isSafeIosPlistFile(plistPath)) {
      throw invalidState(`iOS preference target "${name}" is not a regular file`);
    }
    const imported = await runner.execWithStdin('xcrun', ['simctl', 'spawn', udid, 'defaults', 'import', plistPath, '-'], plist, options);
    if (imported.exitCode !== 0) {
      throw commandFailure(`could not restore iOS preferences "${name}" on simulator ${udid}`, imported.stderr);
    }
  });
}

export async function clearIosContainerPreferences(
  udid: string,
  containerDir: string,
  primaryPlistName: string,
  runner: StateCommandRunner,
  options: CommandExecOptions,
): Promise<void> {
  const resolved = resolveSafeIosPrefsDir(containerDir);
  if (resolved === undefined) return;
  const staleNames = [...listContainerPlists(resolved, primaryPlistName)];
  await runBounded(staleNames, MAX_PLIST_CONCURRENCY, async (staleName) => {
    const plistPath = path.join(resolved.prefsDir, staleName);
    if (!isSafeIosPlistFile(plistPath)) {
      throw invalidState(`iOS preference target "${staleName}" is not a regular file`);
    }
    const deleted = await runner.execText('xcrun', ['simctl', 'spawn', udid, 'defaults', 'delete', plistPath], options);
    if (deleted.exitCode !== 0 && !/does not exist|not found/i.test(deleted.stderr)) {
      throw commandFailure(`could not clear stale iOS preferences "${staleName}" on simulator ${udid}`, deleted.stderr);
    }
  });
}
