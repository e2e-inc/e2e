import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { extract, scratch } from './uploads.ts';

/** How much a host keeps of what runners sent it before the least recently used goes. Entries a live run uses stay. */
const cacheBytes = 8 * 1024 ** 3;
/** How many entries a host keeps: a test can send any number of tiny files, each a directory here. */
const cacheEntries = 1024;

interface Entry {
  /** The entry's own directory, which holds nothing else. */
  dir: string;
  /** The extracted file or bundle, under its original name. */
  path: string;
  bytes: number;
  /** The runs that were handed `path` and are still live. */
  holders: Set<object>;
}

/**
 * The builds and files one host has received, by the sha256 of their archive.
 * Runs share an entry by path, as an engine only reads what it is given. The
 * directory is under the one this process claimed, so it goes with the process.
 */
export class Cache {
  /** In order of use, the least recent first. */
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;
  private root: Promise<string> | undefined;

  constructor(private readonly limit = cacheBytes) {}

  /** The path of the entry for `digest`, kept for as long as `holder` is not released. Undefined when there is none. */
  acquire(digest: string, holder: object) {
    const entry = this.entries.get(digest);
    if (!entry) return undefined;
    entry.holders.add(holder);
    this.entries.delete(digest);
    this.entries.set(digest, entry);
    return entry.path;
  }

  /**
   * Extract `source` and keep it under `digest` once its bytes hash to that,
   * which the sender's word alone never decides. A transfer that fails or is
   * cut leaves nothing, and of two that arrive at once the first to finish stays.
   */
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
    // Another transfer of the same bytes finished first, and its copy is the one both use.
    if (!first) await rm(dir, { recursive: true, force: true });
    const kept = this.acquire(digest, holder) as string;
    await this.evict();
    return kept;
  }

  /** Let go of every entry `holder` was handed, as the run is over. */
  async release(holder: object) {
    for (const entry of this.entries.values()) entry.holders.delete(holder);
    await this.evict();
  }

  /** Remove the least recently used entries no live run holds, for as long as the cache is over a limit. */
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

  /** Remove everything, as the host is closing. */
  async clear() {
    this.entries.clear();
    this.bytes = 0;
    const root = await this.root?.catch(() => undefined);
    if (root !== undefined) await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}
