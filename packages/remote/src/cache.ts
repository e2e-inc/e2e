import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { extract, scratch } from './uploads.ts';

const cacheBytes = 8 * 1024 ** 3;
const cacheEntries = 1024;

interface Entry {
  dir: string;
  path: string;
  bytes: number;
  holders: Set<object>;
}

export class Cache {
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;
  private root: Promise<string> | undefined;

  constructor(private readonly limit = cacheBytes) {}

  acquire(digest: string, holder: object) {
    const entry = this.entries.get(digest);
    if (!entry) return undefined;
    entry.holders.add(holder);
    this.entries.delete(digest);
    this.entries.set(digest, entry);
    return entry.path;
  }

  async store(digest: string, holder: object, source: AsyncIterable<Buffer>, signal: AbortSignal) {
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('Invalid upload digest');
    signal.throwIfAborted();
    this.root ??= scratch('cache-').catch((error: unknown) => {
      this.root = undefined;
      throw error;
    });
    const dir = await mkdtemp(join(await this.root, 'entry-'));
    const hash = createHash('sha256');
    let bytes = 0;
    let first = false;
    const hashed = (async function* () {
      for await (const chunk of source) {
        hash.update(chunk);
        bytes += chunk.length;
        yield chunk;
      }
    })();
    try {
      const path = join(dir, await extract(dir, hashed, signal));
      signal.throwIfAborted();
      if (hash.digest('hex') !== digest) {
        throw new Error('Upload does not match its digest. The file may have changed while it was sent');
      }
      first = !this.entries.has(digest);
      if (first) {
        this.entries.set(digest, { dir, path, bytes, holders: new Set() });
        this.bytes += bytes;
      }
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    if (!first) await rm(dir, { recursive: true, force: true });
    const kept = this.acquire(digest, holder) as string;
    await this.evict();
    return kept;
  }

  async release(holder: object) {
    for (const entry of this.entries.values()) entry.holders.delete(holder);
    await this.evict();
  }

  private async evict() {
    const removed: Promise<void>[] = [];
    for (const [digest, entry] of this.entries) {
      if (this.bytes <= this.limit && this.entries.size <= cacheEntries) break;
      if (entry.holders.size) continue;
      this.entries.delete(digest);
      this.bytes -= entry.bytes;
      removed.push(rm(entry.dir, { recursive: true, force: true }).catch(() => {}));
    }
    await Promise.all(removed);
  }

  async clear() {
    this.entries.clear();
    this.bytes = 0;
    const root = await this.root?.catch(() => undefined);
    if (root !== undefined) await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}
