import { TestError } from '../internal/errors.ts';
import { sha256Hex } from '../internal/ids.ts';
import { takesText } from '../internal/roles.ts';
import { normalizeText } from '../internal/text.ts';
import { Deadline, POLL_INTERVAL_MS, sleep } from '../internal/time.ts';
import type { AgentObservation, RedactedNode } from './observation.ts';
import type { ParamTemplate } from './step-params.ts';

const DIGEST_CHARS = 16;
const POLL_EVERY_MS = 250;
const UNREADABLE_MS = 5_000;
const WAIT_SHARE = 4;
const VARYING = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[A-Za-z]*\p{N}[A-Za-z\p{N}]*(?:[.,:/]\p{N}+)*/giu;

export interface ShownAlert {
  readonly text: string;
  readonly listed: boolean;
}

function* partsOf(node: RedactedNode): Generator<{ readonly id: string; readonly texts: readonly (string | undefined)[] }> {
  if (node.states?.hidden === true || node.states?.secure === true) return;
  yield { id: node.ref.id, texts: [node.name, node.text, takesText(node) ? undefined : node.value] };
  for (const child of node.children ?? []) yield* partsOf(child);
}

export function alertsOn(observation: AgentObservation): readonly ShownAlert[] {
  if (observation.kind !== 'semantic') return [];
  const { listed } = observation;
  return [...observation.nodes.values()].filter(({ role }) => role === 'alert' || role === 'alertdialog').flatMap((node) => {
    const parts = [...partsOf(node)];
    const texts: string[] = [];
    for (const text of parts.flatMap((part) => part.texts.map((each) => normalizeText(each ?? '')))) {
      if (!texts.some((kept) => kept.includes(text))) texts.push(text);
    }
    const text = texts.filter((each) => each !== '').join(' ');
    return text === '' ? [] : [{ text, listed: listed === undefined || parts.every(({ id }) => listed.has(id)) }];
  });
}

export function alertDigest(text: string, templates: readonly ParamTemplate[]): string {
  const values = templates.map(({ pointer, value }) => ({ pointer, value: normalizeText(value) })).filter(({ value }) => value !== '');
  const masked = values.toSorted((a, b) => b.value.length - a.value.length)
    .reduce((masking, { pointer, value }) => masking.replaceAll(value, `{{${pointer}}}`), text);
  return sha256Hex(masked.replace(VARYING, '#')).slice(0, DIGEST_CHARS);
}

export interface AlertWatchOptions {
  readonly glance: (signal: AbortSignal, settled: boolean) => Promise<readonly ShownAlert[]>;
  readonly expected: ReadonlySet<string>;
  readonly digest: (text: string) => string;
}

export class AlertWatch {
  private nextPollAt = 0;
  private costMs = 0;
  private polling = false;
  private suspected: ReadonlySet<string> = new Set();
  private found: string | undefined;

  constructor(private readonly options: AlertWatchOptions) {}

  get unexpected(): string | undefined {
    return this.found;
  }

  refuse(): void {
    if (this.found !== undefined) throw new TestError('ACTION_FAILED', unexpectedAlert(this.found));
  }

  async lookWithin(signal: AbortSignal, timeoutMs: number): Promise<void> {
    await limited(signal, timeoutMs, (limit) => this.look(limit));
  }

  async look(signal: AbortSignal): Promise<void> {
    if (this.found !== undefined) return;
    const unreadable = new Deadline(UNREADABLE_MS);
    const shown = await this.readable(signal, false, unreadable);
    const held = shown.size === 0 ? shown : await this.readable(signal, true, unreadable);
    this.suspected = new Set();
    this.confirm(held.values().next().value);
  }

  async whileWaiting(signal: AbortSignal, remainingMs: number): Promise<void> {
    const budgetMs = remainingMs / WAIT_SHARE;
    if (this.found !== undefined || this.polling || Date.now() < this.nextPollAt) return;
    if (budgetMs <= 0 || this.costMs > budgetMs) return;
    this.polling = true;
    try {
      const shown = await limited(signal, budgetMs, (limit) => this.unknown(limit, false));
      this.confirm([...shown].find(([digest]) => this.suspected.has(digest))?.[1]);
      this.suspected = new Set(shown.keys());
    } catch {
      this.nextPollAt = Date.now() + WAIT_SHARE * budgetMs;
    } finally {
      this.polling = false;
    }
  }

  private confirm(text: string | undefined): void {
    this.found ??= text;
  }

  private async readable(signal: AbortSignal, settled: boolean, unreadable: Deadline): Promise<ReadonlyMap<string, string>> {
    for (;;) {
      try {
        return await this.unknown(signal, settled);
      } catch (cause) {
        if (signal.aborted || unreadable.expired()) throw cause;
        await sleep(POLL_INTERVAL_MS, signal);
      }
    }
  }

  private async unknown(signal: AbortSignal, settled: boolean): Promise<ReadonlyMap<string, string>> {
    const startedAt = Date.now();
    const shown = await this.options.glance(signal, settled);
    if (!settled) this.costMs = Date.now() - startedAt;
    this.nextPollAt = Date.now() + Math.max(POLL_EVERY_MS, WAIT_SHARE * this.costMs);
    return new Map(shown.map(({ text }) => [this.options.digest(text), text] as const).filter(([digest]) => !this.options.expected.has(digest)));
  }
}

async function limited<T>(signal: AbortSignal, timeoutMs: number, body: (limit: AbortSignal) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(new Error('the look for alerts took too long')), timeoutMs);
  try {
    return await body(AbortSignal.any([signal, stop.signal]));
  } finally {
    clearTimeout(timer);
  }
}

export function unexpectedAlert(text: string): string {
  return `an alert the recording does not know showed: ${JSON.stringify(text)}`;
}
