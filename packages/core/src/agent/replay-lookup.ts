import type { AgentCacheContext, CacheWrite, ClaimedKey } from '../cache/context.ts';
import { keyContextChanges } from '../cache/identity.ts';
import type { RecordedModel } from '../cache/provenance.ts';
import { parseReplay, recordingSlug, recordingTitle, serializeReplay, type ReplayRecording } from '../cache/replay-file.ts';
import type { CacheReadResult } from '../cache/store.ts';
import { errorMessage } from '../internal/errors.ts';
import { isPlainObject } from '../internal/options.ts';
import { bound } from '../internal/text.ts';
import type { StepCacheInfo } from '../run/steps.ts';
import { compileCode } from './code-source.ts';
import { AgentError } from './error.ts';

const MAX_CACHE_DETAIL_CHARS = 600;
const MAX_LABEL_CHARS = 300;
const KEY_CHARS = 16;
const STRICT_HANDS_OFF_NOTHING = 'cache.strict hands no step to the agent';

export interface LoadedReplay {
  readonly recording: ReplayRecording;
  readonly firstLine: number;
}

export type ReplayLookup =
  | { readonly status: 'hit'; readonly replay: LoadedReplay }
  | { readonly status: 'miss'; readonly reason: 'retry' | 'no-entry' | 'invalid-entry'; readonly detail?: string; readonly unavailable?: true };

type Recorded = Pick<ReplayRecording, 'body' | 'alerts' | 'route'>;

function contentOf({ body, alerts = [], route = '' }: Recorded): string {
  return [route, alerts.toSorted().join(' '), body.trim()].join('\n');
}

export class ReplayEntry {
  private readonly file: string;
  edited = false;
  private readonly title: string;
  private readonly slug: string;
  private version: string | null | undefined;
  private stored: string | undefined;

  constructor(
    readonly cache: AgentCacheContext,
    private readonly claim: ClaimedKey,
    private readonly kind: ReplayRecording['kind'],
    private readonly redact: (text: string) => string,
  ) {
    this.title = recordingTitle(claim.testId);
    this.slug = recordingSlug(this.title);
    this.file = `${this.slug}.${claim.key.slice(0, KEY_CHARS)}.replay.md`;
  }

  get key(): string {
    return this.claim.key;
  }

  get records(): boolean {
    return this.cache.mode === 'read-write' && !this.edited && this.version !== undefined;
  }

  async read(): Promise<ReplayLookup> {
    const { cache } = this;
    if (!cache.replayEligible && cache.mode !== 'read-write') return { status: 'miss', reason: 'retry' };
    let found: CacheReadResult;
    try {
      found = await cache.store.read(this.key);
    } catch {
      return { status: 'miss', reason: 'invalid-entry', unavailable: true };
    }
    if (!isPlainObject(found)) return this.invalid('cache.store.read() returned no result');
    if (found.status === 'miss') {
      this.version = null;
      return { status: 'miss', reason: cache.replayEligible ? 'no-entry' : 'retry' };
    }
    if (found.status === 'invalid') return this.invalid(found.reason);
    if (typeof found.source !== 'string' || typeof found.version !== 'string') return this.invalid('cache.store.read() returned a hit without a string source and a string version');
    this.version = found.version;
    const parsed = parseReplay(found.source);
    this.edited = parsed.edited;
    if (parsed.status === 'invalid') return this.invalid(parsed.reason);
    const { recording, firstLine } = parsed;
    if (recording.key !== this.key || recording.kind !== this.kind) return this.invalid('the header belongs to another step');
    this.stored = contentOf(recording);
    if (!cache.replayEligible) return { status: 'miss', reason: 'retry' };
    try {
      compileCode(recording.body, firstLine);
    } catch (cause) {
      return this.invalid(errorMessage(cause));
    }
    return { status: 'hit', replay: { recording, firstLine } };
  }

  private invalid(reason: string): ReplayLookup {
    return { status: 'miss', reason: 'invalid-entry', detail: this.detail(`${this.file}: ${reason}`) };
  }

  detail(text: string): string {
    return bound(this.redact(text), MAX_CACHE_DETAIL_CHARS);
  }

  missed(reason: NonNullable<StepCacheInfo['reason']>, totalActions: number, detail?: string): StepCacheInfo {
    const notes = [detail, this.edited ? 'The recording was edited by hand, so it is kept as it is: fix or delete it.' : undefined].filter((note) => note !== undefined);
    return {
      mode: 'missed',
      reason,
      replayedActions: 0,
      totalActions,
      entry: this.key,
      ...(notes.length === 0 ? {} : { detail: this.detail(notes.join(' ')) }),
    };
  }

  async write(options: Recorded & { readonly summary: string; readonly actions: number; readonly recordedBy?: RecordedModel | undefined }): Promise<CacheWrite> {
    if (!this.records || this.version === undefined) return 'kept';
    if (this.stored === contentOf(options)) return 'kept';
    const { claim, redact } = this;
    const label = (text: string, fallback: string): string => bound(redact(text).trim(), MAX_LABEL_CHARS) || fallback;
    const source = serializeReplay({
      key: claim.key,
      kind: this.kind,
      summary: label(options.summary, 'step passed'),
      actions: options.actions,
      test: label(this.title, 'test'),
      target: label(claim.targetId, 'target'),
      call: claim.call,
      keyedBy: claim.context,
      ...(options.recordedBy === undefined ? {} : { recordedBy: options.recordedBy }),
      ...(options.alerts === undefined ? {} : { alerts: options.alerts }),
      ...(options.route === undefined ? {} : { route: options.route }),
      body: options.body,
    });
    const written = await this.cache.store.write(this.key, { name: this.slug, source }, { expectedVersion: this.version });
    return written ? 'saved' : 'superseded';
  }

  async evict(): Promise<CacheWrite> {
    const { store } = this.cache;
    if (!this.records || typeof this.version !== 'string' || store.delete === undefined) return 'kept';
    return (await store.delete(this.key, { expectedVersion: this.version })) ? 'evicted' : 'superseded';
  }

  async missingError(lookup: Extract<ReplayLookup, { status: 'miss' }>): Promise<AgentError> {
    const { strict } = this.cache;
    const advice = strict === false ? '' : strict.recordAdvice;
    const unavailable = new AgentError('REPLAY_MISSING', `the cache store could not be read, and ${STRICT_HANDS_OFF_NOTHING}; restore access to the store, then rerun`);
    if (lookup.unavailable === true) return unavailable;
    if (lookup.reason === 'invalid-entry') {
      const what = lookup.detail ?? 'the recording is not valid';
      return new AgentError('REPLAY_STALE', this.edited ? `fix or delete the edited recording. ${what}` : `${what}, and ${STRICT_HANDS_OFF_NOTHING}; ${strict === false ? '' : strict.advice}`);
    }
    const previous = strict === false ? undefined : await strict.recordings?.underAnotherKey(this.key, this.claim.call);
    if (previous === 'unlisted') return unavailable;
    if (previous !== undefined && strict !== false) {
      const changes = keyContextChanges(previous.keyedBy, this.claim.context);
      const why = changes.length === 0 ? "an earlier act, the runner, the engine, the app, or the agent's context changed after it was recorded" : `${changes.join(', ')} changed after it was recorded`;
      return new AgentError('REPLAY_STALE', `the recording of this step no longer replays: the store holds it under another cache key (key ${previous.key}), since ${why}, and ${STRICT_HANDS_OFF_NOTHING}; ${strict.advice}`);
    }
    return new AgentError('REPLAY_MISSING', `this step has no recording, and ${STRICT_HANDS_OFF_NOTHING}; ${advice}. If a read-write run saved nothing, its cache detail says why`);
  }

  staleError(reason: string, detail: string | undefined): AgentError {
    const { strict } = this.cache;
    const advice = strict === false ? '' : strict.advice;
    const fix = this.edited ? 'fix or delete the edited recording' : advice;
    return new AgentError('REPLAY_STALE', `the recording of this step no longer replays (${reason}${detail === undefined ? '' : `: ${detail}`}), and ${STRICT_HANDS_OFF_NOTHING}; ${fix}`);
  }
}
