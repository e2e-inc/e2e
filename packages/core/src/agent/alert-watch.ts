import { shownText } from '../engine/resolve.ts';
import { sha256Hex } from '../internal/ids.ts';
import { normalizeText } from '../internal/text.ts';
import { TestError } from '../internal/errors.ts';
import type { AgentObservation, RedactedNode } from './observation.ts';
import type { ParamTemplate } from './step-params.ts';

const DIGEST_CHARS = 16;
const LOOK_EVERY_MS = 250;
const WAIT_SHARE = 4;
const VARYING_WORD = /\S*\p{N}\S*/gu;

function textOf(node: RedactedNode): string {
  if (node.states?.hidden === true || node.states?.secure === true) return '';
  if (node.text !== undefined && node.text.trim() !== '') return node.text;
  const inside = (node.children ?? []).map(textOf).filter((text) => text !== '').join(' ');
  return inside === '' ? shownText(node) ?? '' : inside;
}

export function alertsOn(observation: AgentObservation): readonly string[] {
  if (observation.kind !== 'semantic') return [];
  return [...observation.nodes.values()]
    .filter(({ role, states }) => (role === 'alert' || role === 'alertdialog') && states?.hidden !== true)
    .map((node) => normalizeText([...new Set([node.name ?? '', textOf(node)])].join(' ')))
    .filter((text) => text !== '');
}

export function alertDigest(text: string, templates: readonly ParamTemplate[]): string {
  const values = templates.map(({ pointer, value }) => ({ pointer, value: normalizeText(value) })).filter(({ value }) => value !== '');
  const masked = values.toSorted((a, b) => b.value.length - a.value.length)
    .reduce((masking, { pointer, value }) => masking.replaceAll(value, `{{${pointer}}}`), text);
  return sha256Hex(masked.replace(VARYING_WORD, '#')).slice(0, DIGEST_CHARS);
}

export interface AlertWatchOptions {
  readonly glance: (signal: AbortSignal) => Promise<readonly string[]>;
  readonly expected: ReadonlySet<string>;
  readonly digest: (text: string) => string;
}

export class AlertWatch {
  private nextLookAt = 0;
  private found: string | undefined;

  constructor(private readonly options: AlertWatchOptions) {}

  get unexpected(): string | undefined {
    return this.found;
  }

  async look(signal: AbortSignal): Promise<void> {
    const startedAt = Date.now();
    const shown = await this.options.glance(signal);
    this.found ??= shown.find((text) => !this.options.expected.has(this.options.digest(text)));
    const now = Date.now();
    this.nextLookAt = now + Math.max(LOOK_EVERY_MS, WAIT_SHARE * (now - startedAt));
  }

  async beforeAction(signal: AbortSignal): Promise<void> {
    if (this.found === undefined) await this.look(signal);
    if (this.found !== undefined) throw new TestError('ACTION_FAILED', unexpectedAlert(this.found));
  }

  async whileWaiting(signal: AbortSignal): Promise<void> {
    if (this.found !== undefined || Date.now() < this.nextLookAt) return;
    this.nextLookAt = Number.POSITIVE_INFINITY;
    await this.look(signal).catch(() => {
      this.nextLookAt = Date.now() + LOOK_EVERY_MS;
    });
  }
}

export function unexpectedAlert(text: string): string {
  return `an alert the recording does not know showed: ${JSON.stringify(text)}`;
}
