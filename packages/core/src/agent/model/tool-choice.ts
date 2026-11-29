/**
 * Recognizes a provider refusing a forced tool choice. The act loop asks for
 * a tool call on every turn (`toolChoice: 'required'`) and names
 * `complete_step` on the final ones; some models reject that request shape
 * outright (Anthropic's Claude Fable 5.1 answers HTTP 400 with
 * `tool_choice: type "tool" and "any" are not supported for this model.`, and
 * manual extended thinking on Claude answers
 * `Thinking may not be enabled when tool_choice forces tool use.`;
 * DeepSeek's V4 models think by default and answer a forced choice with
 * `Thinking mode does not support this tool_choice`; Meta's Muse Spark models
 * answer ``only `"auto"` is supported for `tool_choice` ``), and a gateway
 * forwards the provider's words.
 *
 * The loop reacts to this refusal differently from any other provider
 * failure: the same request with `toolChoice: 'auto'` and an instruction to
 * answer with tool calls can still succeed, where a 5xx needs only time.
 */

const FORCED_CHOICE_PATTERNS: readonly RegExp[] = [
  /tool_choice.*not supported/i, // Anthropic
  /\bThinking may not be enabled when tool_choice forces tool use\b/i, // Anthropic manual thinking
  /does not support (?:this |the )?tool_choice/i, // DeepSeek V4 in thinking mode (its default)
  /tool_choice.*(?:unsupported|is not allowed|cannot be)/i, // OpenAI-compatible proxies
  /only\W+auto\W+is supported for\W+tool_choice/i, // Meta Muse Spark
  /(?:forced|required) tool (?:choice|call|use).*not supported/i, // generic
  /does not support (?:forced|required) tool/i, // generic
];

/**
 * Whether a call warning says the provider sent `auto` in place of the
 * forced choice it was asked for. The AI SDK's Anthropic provider does this
 * itself for models it knows reject forced tool use (Claude Sonnet 5.5), so
 * the request succeeds and no refusal ever reaches the loop.
 */
export function isForcedToolChoiceDowngraded(warning: { readonly type: string; readonly feature?: string }): boolean {
  return warning.type === 'unsupported' && warning.feature === 'toolChoice';
}

/**
 * Whether the AI SDK threw `AI_ToolChoiceViolationError`: a reply that broke
 * the forced tool choice. Only the AI SDK 7.0.88 and later throws it, and it
 * is matched by name, since earlier 7.x releases, which the peer range
 * allows, export no such class.
 */
export function isToolChoiceViolation(
  error: unknown,
): error is { readonly finishReason?: unknown; readonly content?: unknown } {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AI_ToolChoiceViolationError';
}

/**
 * Whether a turn under a forced choice came back as a finished reply without
 * a tool call. That is how a downgrading provider's prose answer surfaces; a
 * reply cut off by the token limit or a content filter says nothing about the
 * provider and does not count.
 */
export function isForcedToolCallSkipped(error: unknown): error is { readonly content?: readonly unknown[] } {
  return isToolChoiceViolation(error) && error.finishReason === 'stop';
}

/**
 * Whether a turn forced to call `complete_step` called other tools only. The
 * AI SDK throws `AI_ToolChoiceViolationError` for that too, with the reply's
 * raw content; it is the model breaking the protocol, as when it names a tool
 * the turn does not offer, not the provider failing.
 */
export function isForcedToolCallMismatched(error: unknown): error is { readonly content: readonly unknown[] } {
  return (
    isToolChoiceViolation(error) &&
    Array.isArray(error.content) &&
    error.content.some((part: unknown) => typeof part === 'object' && part !== null && 'type' in part && part.type === 'tool-call')
  );
}

/** Longest cause chain walked; a wrapped error rarely nests deeper. */
const MAX_CAUSE_DEPTH = 8;

/**
 * Whether a provider failure says the model does not accept a forced tool
 * choice. Reads the message and the raw response body of the error and of
 * everything it wraps (`cause`, or the last attempt of a spent retry chain).
 * Only a 4xx counts: a gateway or proxy that fails for its own reasons while
 * quoting the request never reads as a model limitation.
 */
export function isForcedToolChoiceRejected(error: unknown): boolean {
  let current: unknown = error;
  let matched = false;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== undefined && current !== null; depth += 1) {
    if (typeof current !== 'object') break;
    const record = current as {
      message?: unknown;
      statusCode?: unknown;
      status?: unknown;
      responseBody?: unknown;
      cause?: unknown;
      lastError?: unknown;
    };
    const status = record.statusCode ?? record.status;
    if (typeof status === 'number' && (status < 400 || status >= 500)) return false;
    if (
      !matched &&
      [record.message, record.responseBody].some(
        (text) => typeof text === 'string' && FORCED_CHOICE_PATTERNS.some((pattern) => pattern.test(text)),
      )
    ) {
      matched = true;
    }
    current = record.cause ?? record.lastError;
  }
  return matched;
}

/**
 * Models — and, when `providerOptions` is set, the specific option sets — that
 * refused or downgraded a forced tool choice once. A refusal with no
 * `providerOptions` records `'*'`, since the model itself rejects forced tool
 * use; a refusal under explicit options (such as manual extended thinking)
 * scopes `auto` to matching options so sibling agents sharing the model
 * instance keep forced tool calls.
 */
const AUTO_TOOL_CHOICE_SCOPES = new WeakMap<object, Set<string>>();

/** Whether earlier steps learned that `model` needs `auto` under `providerOptions`. */
export function prefersAutoToolChoice(model: object, providerOptions: unknown): boolean {
  const scopes = AUTO_TOOL_CHOICE_SCOPES.get(model);
  if (scopes === undefined) return false;
  return scopes.has('*') || scopes.has(providerOptionsScope(providerOptions));
}

/** Records that `model` rejected or downgraded forced tool choice under `providerOptions`. */
export function rememberAutoToolChoice(model: object, providerOptions: unknown): void {
  let scopes = AUTO_TOOL_CHOICE_SCOPES.get(model);
  if (scopes === undefined) {
    scopes = new Set();
    AUTO_TOOL_CHOICE_SCOPES.set(model, scopes);
  }
  scopes.add(providerOptionsScope(providerOptions));
}

/** Stable scope key for `providerOptions`, or `'*'` when no options narrow the refusal. */
function providerOptionsScope(value: unknown): string {
  if (value === undefined) return '*';
  try {
    return JSON.stringify(canonicalize(value));
  } catch {
    return '*';
  }
}

/** Recursively sorts plain-object keys and drops `undefined` properties for deterministic JSON hashing. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries.map(([key, entry]) => [key, canonicalize(entry)]));
}
