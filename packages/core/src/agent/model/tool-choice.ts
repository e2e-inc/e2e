import { canonicalJson } from '../../internal/ids.ts';
import { causeChain } from './overflow.ts';

const FORCED_CHOICE_PATTERNS: readonly RegExp[] = [
  /tool_choice.*not supported/i,
  /\bThinking may not be enabled when tool_choice forces tool use\b/i,
  /does not support (?:this |the )?tool_choice/i,
  /tool_choice.*(?:unsupported|is not allowed|cannot be)/i,
  /only\W+auto\W+is supported for\W+tool_choice/i,
  /(?:forced|required) tool (?:choice|call|use).*not supported/i,
  /does not support (?:forced|required) tool/i,
];

const MODEL_WIDE_PATTERNS: readonly RegExp[] = [
  /tool_choice.*not supported for this model/i,
  /only\W+auto\W+is supported for\W+tool_choice/i,
];

export type ForcedToolChoiceRefusal = 'model' | 'options';

export function isForcedToolChoiceDowngraded(warning: { readonly type: string; readonly feature?: string }): boolean {
  return warning.type === 'unsupported' && warning.feature === 'toolChoice';
}

export function isToolChoiceViolation(
  error: unknown,
): error is { readonly finishReason?: unknown; readonly content?: unknown } {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AI_ToolChoiceViolationError';
}

export function isForcedToolCallSkipped(error: unknown): error is { readonly content?: readonly unknown[] } {
  return isToolChoiceViolation(error) && error.finishReason === 'stop';
}

export function isForcedToolCallMismatched(error: unknown): error is { readonly content: readonly unknown[] } {
  return (
    isToolChoiceViolation(error) &&
    Array.isArray(error.content) &&
    error.content.some((part: unknown) => typeof part === 'object' && part !== null && 'type' in part && part.type === 'tool-call')
  );
}

export function forcedToolChoiceRefusal(error: unknown): ForcedToolChoiceRefusal | undefined {
  let refusal: ForcedToolChoiceRefusal | undefined;
  for (const current of causeChain(error)) {
    const record = current as {
      message?: unknown;
      statusCode?: unknown;
      status?: unknown;
      responseBody?: unknown;
    };
    const status = record.statusCode ?? record.status;
    if (typeof status === 'number' && (status < 400 || status >= 500)) return undefined;
    for (const text of [record.message, record.responseBody]) {
      if (typeof text !== 'string' || refusal === 'model') continue;
      if (MODEL_WIDE_PATTERNS.some((pattern) => pattern.test(text))) refusal = 'model';
      else if (FORCED_CHOICE_PATTERNS.some((pattern) => pattern.test(text))) refusal = 'options';
    }
  }
  return refusal;
}

const AUTO_TOOL_CHOICE = new WeakMap<object, { model: boolean; readonly options: Set<string> }>();

export function prefersAutoToolChoice(model: object, providerOptions: unknown): boolean {
  const memory = AUTO_TOOL_CHOICE.get(model);
  if (memory === undefined) return false;
  if (memory.model) return true;
  const scope = providerOptionsScope(providerOptions);
  return scope !== undefined && memory.options.has(scope);
}

export function rememberAutoToolChoice(
  model: object,
  providerOptions: unknown,
  refusal: ForcedToolChoiceRefusal,
): void {
  const scope = refusal === 'options' ? providerOptionsScope(providerOptions) : undefined;
  if (refusal === 'options' && scope === undefined) return;
  let memory = AUTO_TOOL_CHOICE.get(model);
  if (memory === undefined) {
    memory = { model: false, options: new Set() };
    AUTO_TOOL_CHOICE.set(model, memory);
  }
  if (refusal === 'model') memory.model = true;
  else if (scope !== undefined) memory.options.add(scope);
}

function providerOptionsScope(value: unknown): string | undefined {
  if (value === undefined) return '';
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    return undefined;
  }
  return json === undefined ? undefined : canonicalJson(JSON.parse(json));
}
