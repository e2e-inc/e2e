import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { Cache } from '../../src/cache.ts';

it('evicts the least recently used entry no live run holds, and never one a run was handed or one that changed on disk', async () => {
  const signal = new AbortController().signal;
  const cache = new Cache(16);
  const put = async (name: string, holder: object) => {
    const body = Buffer.from(JSON.stringify({ name, mtime: 0, size: 5, mode: 0o644 }) + '\nbytes');
    const digest = createHash('sha256').update(body).digest('hex');
    const path = await cache.store(digest, holder, (async function* () { yield body; })(), signal);
    return { digest, path };
  };
  try {
    const [early, late] = [{}, {}];
    const first = await put('first.apk', early);
    const second = await put('second.apk', late);
    expect(existsSync(first.path) && existsSync(second.path)).toBe(true);
    await cache.release(early);
    expect(existsSync(first.path)).toBe(false);
    expect(await cache.acquire(first.digest, {})).toBeUndefined();
    expect(existsSync(second.path)).toBe(true);
    expect(await cache.acquire(second.digest, late)).toBe(second.path);

    await rm(second.path);
    expect(await cache.acquire(second.digest, late)).toBeUndefined();
    const again = await put('second.apk', late);
    expect(await readFile(again.path, 'utf8')).toBe('bytes');
    await writeFile(again.path, 'changed by the app');
    expect(await cache.acquire(again.digest, late)).toBeUndefined();
  } finally {
    await cache.clear();
  }
});
