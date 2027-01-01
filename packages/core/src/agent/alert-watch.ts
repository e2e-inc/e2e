import { TestError } from '../internal/errors.ts';
import { sha256Hex } from '../internal/ids.ts';
import { takesText } from '../internal/roles.ts';
import { normalizeText } from '../internal/text.ts';
import type { AgentObservation, RedactedNode } from './observation.ts';
import type { ParamTemplate } from './step-params.ts';

const DIGEST_CHARS = 16;
const LOOK_EVERY_MS = 250;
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
  private nextLookAt = 0;
  private costMs = 0;
  private finished = 0;
  private lookedAfter = -1;
  private suspected: ReadonlySet<string> = new Set();
  private found: string | undefined;

  constructor(private readonly options: AlertWatchOptions) {}

  get unexpected(): string | undefined {
    return this.found;
  }

  refuse(): void {
    if (this.found !== undefined) throw new TestError('ACTION_FAILED', unexpectedAlert(this.found));
  }

  actionEnded(): void {
    this.finished += 1;
  }

  async look(signal: AbortSignal): Promise<void> {
    if (this.found !== undefined) return;
    const finished = this.finished;
    const shown = await this.unknown(signal, false);
    const held = shown.size === 0 ? shown : await this.unknown(signal, true);
    this.suspected = new Set();
    this.lookedAfter = Math.max(this.lookedAfter, finished);
    this.confirm(held.values().next().value);
  }

  async beforeAction(signal: AbortSignal): Promise<void> {
    await this.look(signal);
    this.refuse();
  }

  async beforeSending(signal: AbortSignal): Promise<void> {
    if (this.lookedAfter !== this.finished || Date.now() >= this.nextLookAt) await this.look(signal);
    this.refuse();
  }

  async whileWaiting(signal: AbortSignal, remainingMs: number): Promise<void> {
    const budgetMs = remainingMs / WAIT_SHARE;
    if (this.found !== undefined || budgetMs <= 0 || this.costMs > budgetMs || Date.now() < this.nextLookAt) return;
    this.nextLookAt = Number.POSITIVE_INFINITY;
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(new Error('the look for alerts took too long')), budgetMs);
    try {
      const shown = await this.unknown(AbortSignal.any([signal, stop.signal]), false);
      this.confirm([...shown].find(([digest]) => this.suspected.has(digest))?.[1]);
      this.suspected = new Set(shown.keys());
    } catch {
      this.nextLookAt = Date.now() + WAIT_SHARE * budgetMs;
    } finally {
      clearTimeout(timer);
    }
  }

  private confirm(text: string | undefined): void {
    this.found ??= text;
  }

  private async unknown(signal: AbortSignal, settled: boolean): Promise<ReadonlyMap<string, string>> {
    const startedAt = Date.now();
    const shown = await this.options.glance(signal, settled);
    if (!settled) this.costMs = Date.now() - startedAt;
    this.nextLookAt = Date.now() + Math.max(LOOK_EVERY_MS, WAIT_SHARE * this.costMs);
    return new Map(shown.map(({ text }) => [this.options.digest(text), text] as const).filter(([digest]) => !this.options.expected.has(digest)));
  }
}

export function unexpectedAlert(text: string): string {
  return `an alert the recording does not know showed: ${JSON.stringify(text)}`;
}
