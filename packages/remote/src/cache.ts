import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { extract, fingerprint, scratch } from './uploads.ts';

const cacheBytes = 8 * 1024 ** 3;
const cacheEntries = 1024;

interface Entry {
  dir: string;
  path: string;
  bytes: number;
  print: string;
  holders: Set<object>;
}

export class Cache {
  private readonly entries = new Map<string, Entry>();
  private readonly changed = new Set<Entry>();
  private bytes = 0;
  private root: Promise<string> | undefined;

  constructor(private readonly limit = cacheBytes) {}

  async acquire(digest: string, holder: object) {
    const entry = this.entries.get(digest);
    if (!entry) return undefined;
    entry.holders.add(holder);
    const print = await fingerprint(entry.path).catch(() => undefined);
    if (this.entries.get(digest) !== entry) return undefined;
    this.entries.delete(digest);
    if (print !== entry.print) {
      this.bytes -= entry.bytes;
      this.changed.add(entry);
      return undefined;
    }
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
    const root = await this.root;
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, 'entry-'));
    const hash = createHash('sha256');
    let bytes = 0;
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
      const print = await fingerprint(path);
      while (this.entries.has(digest)) {
        const kept = await this.acquire(digest, holder);
        if (kept === undefined) continue;
        await rm(dir, { recursive: true, force: true });
        return kept;
      }
      this.entries.set(digest, { dir, path, bytes, print, holders: new Set([holder]) });
      this.bytes += bytes;
      await this.evict();
      return path;
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  async release(holder: object) {
    for (const entry of [...this.entries.values(), ...this.changed]) entry.holders.delete(holder);
    await this.evict();
  }

  private async evict() {
    const removed: Promise<void>[] = [];
    for (const entry of this.changed) {
      if (entry.holders.size) continue;
      this.changed.delete(entry);
      removed.push(rm(entry.dir, { recursive: true, force: true }).catch(() => {}));
    }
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
    this.changed.clear();
    this.bytes = 0;
    const root = await this.root?.catch(() => undefined);
    if (root !== undefined) await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}
