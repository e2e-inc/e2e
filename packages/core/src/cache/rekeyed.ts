import type { ResolvedCacheConfig } from '../config/resolve.ts';
import type { ReplayRecording } from './replay-file.ts';
import { FileCacheStore, MAX_CACHE_WIRE_BYTES } from './store.ts';

export class StoredRecordings {
  private readonly store: FileCacheStore;
  private listing: Promise<ReadonlyMap<string, readonly ReplayRecording[]>> | undefined;

  constructor(store: FileCacheStore) {
    this.store = store;
  }

  async underAnotherKey(key: string, call: string): Promise<ReplayRecording | 'unlisted' | undefined> {
    try {
      this.listing ??= this.list();
      return (await this.listing).get(call)?.find((recording) => recording.key !== key);
    } catch {
      this.listing = undefined;
      return 'unlisted';
    }
  }

  private async list(): Promise<ReadonlyMap<string, readonly ReplayRecording[]>> {
    const calls = new Map<string, ReplayRecording[]>();
    for (const { read } of await this.store.recordings()) {
      if (read.status !== 'hit') continue;
      const { recording } = read;
      calls.set(recording.call, [...(calls.get(recording.call) ?? []), recording]);
    }
    return calls;
  }
}

export function storedRecordingsFor(cache: ResolvedCacheConfig): StoredRecordings | undefined {
  if (cache.strict === false || cache.mode === 'off' || cache.store !== undefined) return undefined;
  return new StoredRecordings(new FileCacheStore({ directory: cache.dir, maxBytes: MAX_CACHE_WIRE_BYTES, writable: false }));
}
