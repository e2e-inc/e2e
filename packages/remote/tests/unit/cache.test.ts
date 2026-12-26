import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { Cache } from '../../src/cache.ts';

it('evicts the least recently used entry no live run holds, and never one a run was handed', async () => {
  const signal = new AbortController().signal;
  // Smaller than any one entry, so the cache is over its limit from the first.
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
    expect(cache.acquire(first.digest, {})).toBeUndefined();
    expect(existsSync(second.path)).toBe(true);
    expect(cache.acquire(second.digest, {})).toBe(second.path);
  } finally {
    await cache.clear();
  }
});
