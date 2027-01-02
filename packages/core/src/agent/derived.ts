import type { SemanticNode } from '../engine/surface.ts';
import { isReadonlyArray } from '../internal/objects.ts';
import type { JsonValue } from '../types.ts';
import { hasWord, normalizeReading } from './reading.ts';

export type DerivedReason = 'whole-node' | 'minted-token' | 'pixels';

export interface StepEvidence {
  readonly shown?: Iterable<string>;
  readonly pixels?: boolean;
  readonly inputPurpose?: SemanticNode['inputPurpose'] | undefined;
}

export function derivedReason(
  value: string,
  instruction: string,
  params: Readonly<Record<string, JsonValue>> | undefined,
  evidence: StepEvidence = {},
): DerivedReason | undefined {
  const needle = normalizeReading(value);
  if (needle === '') return undefined;
  if (evidence.inputPurpose === 'one-time-code') {
    return [...needle].length > 1 && spellsOutWhole(needle, instruction, params) ? undefined : 'minted-token';
  }
  if (isLiteral(needle, instruction, params)) return undefined;
  if (evidence.pixels === true) return 'pixels';
  return shownReason(needle, evidence.shown ?? []);
}

export function derivedJoinReason(
  joined: string,
  instruction: string,
  params: Readonly<Record<string, JsonValue>> | undefined,
  evidence: Pick<StepEvidence, 'shown'> = {},
): 'whole-node' | 'minted-token' | undefined {
  const needle = normalizeReading(joined);
  if (needle === '' || isLiteral(needle, instruction, params)) return undefined;
  return shownReason(needle, evidence.shown ?? []);
}

function shownReason(needle: string, shown: Iterable<string>): 'whole-node' | 'minted-token' | undefined {
  const dataShaped = isDataShaped(needle);
  const code = codeOf(needle);
  let mintedToken = false;
  for (const text of shown) {
    const normalized = normalizeReading(text);
    if (normalized === needle) return 'whole-node';
    if (mintedToken) continue;
    mintedToken = (dataShaped && hasWord(normalized, needle)) || (code !== undefined && GROUP_MARKS.some((mark) => hasWord(normalized.replace(mark, ''), code)));
  }
  return mintedToken ? 'minted-token' : undefined;
}

const MIN_CODE_DIGITS = 4;
const DIGIT_GROUPS = /(?<=\p{N})[-.\u00b7\s](?=\p{N})/gu;
const WORD_GROUPS = /(?<=[\p{L}\p{N}])[-.\u00b7](?=[\p{L}\p{N}])|(?<=\p{N})\s(?=\p{N})/gu;
const GROUP_MARKS = [DIGIT_GROUPS, WORD_GROUPS] as const;

function codeOf(reading: string): string | undefined {
  const code = reading.replace(WORD_GROUPS, '');
  return isDataShaped(code) && code.replace(/\P{N}/gu, '').length >= MIN_CODE_DIGITS ? code : undefined;
}

function isLiteral(value: string, instruction: string, params: Readonly<Record<string, JsonValue>> | undefined): boolean {
  const needle = normalizeReading(value);
  const code = codeOf(needle);
  return [instruction, ...paramStrings(params)].some((given) => {
    const text = normalizeReading(given);
    return text.includes(needle) || (code !== undefined && GROUP_MARKS.some((mark) => hasWord(text.replace(mark, ''), code)));
  });
}

function spellsOutWhole(needle: string, instruction: string, params: Readonly<Record<string, JsonValue>> | undefined): boolean {
  return hasWord(normalizeReading(instruction), needle) || paramStrings(params).some((text) => normalizeReading(text) === needle);
}

function isDataShaped(needle: string): boolean {
  return !/\s/u.test(needle) && /\p{N}/u.test(needle);
}

function paramStrings(params: Readonly<Record<string, JsonValue>> | undefined): string[] {
  const out: string[] = [];
  const visit = (value: JsonValue): void => {
    if (typeof value === 'string') out.push(value);
    else if (typeof value === 'number' || typeof value === 'boolean') out.push(String(value));
    else if (isReadonlyArray(value)) for (const item of value) visit(item);
    else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) visit(item);
  };
  if (params !== undefined) visit(params);
  return out;
}
