import type { ResolvedCacheConfig } from '../config/resolve.ts';
import { testId } from '../internal/ids.ts';
import type { ClaimedKey } from './context.ts';
import { keyContextChanges } from './identity.ts';
import { recordingTitle, type ReplayRecording } from './replay-file.ts';
import { FileCacheStore, MAX_CACHE_WIRE_BYTES } from './store.ts';

interface StoredCall {
  readonly name: string;
  readonly edited: boolean;
  readonly recording: ReplayRecording;
}

export class StoredRecordings {
  private readonly claimed = new Set<string>();
  private readonly store: FileCacheStore;
  private listing: Promise<readonly StoredCall[]> | undefined;

  constructor(store: FileCacheStore) {
    this.store = store;
  }

  claim(key: string): void {
    this.claimed.add(key);
  }

  async underAnotherKey({ key, call }: ClaimedKey): Promise<ReplayRecording | 'unlisted' | undefined> {
    const stored = await this.list();
    return stored === 'unlisted' ? stored : stored.find(({ recording }) => recording.call === call && recording.key !== key)?.recording;
  }

  async editsLeftBehind(claim: ClaimedKey): Promise<string | undefined> {
    const stored = await this.list();
    if (stored === 'unlisted') return undefined;
    const edits = stored.filter(({ edited, recording }) => edited && !this.claimed.has(recording.key));
    const rekeyed = edits.find(({ recording }) => recording.call === claim.call);
    if (rekeyed !== undefined) return `${rekeyed.name} holds hand edits for this step, but ${rekeyedBy(rekeyed.recording, claim)}. Carry the edits over to the new recording`;
    const renamed = edits.find(({ recording }) => claim.callIn(testIdOf(recording.test)) === recording.call);
    if (renamed !== undefined) return `${renamed.name} holds hand edits for the same step of ${JSON.stringify(renamed.recording.test)}. If this test was renamed or moved, carry the edits over to the new recording`;
    const title = recordingTitle(claim.testId);
    const reworded = edits.filter(({ recording }) => recording.test === title && recording.target === claim.targetId).map(({ name }) => name);
    return reworded.length === 0 ? undefined : `${reworded.join(', ')}: hand edits for another instruction, params, or agent of this test. If this step replaces it, carry the edits over to the new recording`;
  }

  private async list(): Promise<readonly StoredCall[] | 'unlisted'> {
    try {
      this.listing ??= this.store.recordings().then((stored) =>
        stored.flatMap(({ name, read }) => (read.status === 'hit' ? [{ name, edited: read.edited, recording: read.recording }] : [])));
      return await this.listing;
    } catch {
      this.listing = undefined;
      return 'unlisted';
    }
  }
}

export function rekeyedBy(recorded: ReplayRecording, { context }: ClaimedKey): string {
  const changes = keyContextChanges(recorded.keyedBy, context);
  return changes.length === 0 ? "an earlier act, the runner, the engine, the app, or the agent's context changed after it was recorded" : `${changes.join(', ')} changed after it was recorded`;
}

function testIdOf(title: string): string {
  const [file = '', ...titles] = title.split('::');
  return testId(file, titles);
}

export function storedRecordingsFor(cache: ResolvedCacheConfig): StoredRecordings | undefined {
  if (cache.mode === 'off' || cache.store !== undefined) return undefined;
  return new StoredRecordings(new FileCacheStore({ directory: cache.dir, maxBytes: MAX_CACHE_WIRE_BYTES, writable: false }));
}
