import { types } from 'node:util';
import type { JSONSchema7, Tool, ToolExecutionOptions, ToolSet } from 'ai';
import type { z } from 'zod';
import { loadAiSdk, loadAiSdkIfInstalled, loadedAiSdk } from '@e2e-dev/core/lib/agent/ai-sdk';
import { GRAMMAR_TOOL_NAMES } from '@e2e-dev/core/lib/agent/action-names';
import type { ExecutorObservation } from '@e2e-dev/core/lib/agent/executor';
import { isFailedResult } from '@e2e-dev/core/lib/agent/loop-guards';
import { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';
import { codedMessage, ConfigurationError, errorMessage, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { describeIssue } from '@e2e-dev/core/lib/internal/standard-schema';
import { redactError } from '@e2e-dev/core/lib/run/secrecy';
import type { StandardSchemaV1 } from '@e2e-dev/core/lib/types';
import { isPromiseLike } from '../internal/promise-like.ts';
import { sessionHints, type SessionGateway } from './surface.ts';
import type { ToolContract } from './tool-contract.ts';

export type McpContent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string };

export interface McpToolResult {
  readonly content: McpContent[];
  readonly isError?: boolean;
  [key: string]: unknown;
}

export interface McpToolCallExtra {
  readonly signal: AbortSignal;
}

export interface McpToolSpec<Shape extends z.ZodRawShape = z.ZodRawShape> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodObject<Shape>;
  readonly readOnly: boolean;
  readonly openWorld: boolean;
  call(args: z.infer<z.ZodObject<Shape>>, extra: McpToolCallExtra): Promise<McpToolResult>;
}

export function defineMcpTool<Shape extends z.ZodRawShape>(spec: McpToolSpec<Shape>): McpToolSpec<Shape> {
  return spec;
}

export function textResult(text: string): McpToolResult {
  return { content: [{ type: 'text', text }] };
}

export function errorResult(cause: unknown): McpToolResult {
  return { content: [{ type: 'text', text: codedMessage(cause) }], isError: true };
}

export function actionResult(name: string, result: McpToolResult, recordedFailure: boolean): McpToolResult {
  if (!GRAMMAR_TOOL_NAMES.has(name)) return result;
  if (recordedFailure) return { ...result, isError: true };
  const lead = result.content.find((part) => part.type === 'text');
  return lead !== undefined && isFailedResult(name, lead.text) ? { ...result, isError: true } : result;
}

const SAFE_IMAGE_MIME = /^image\/[a-z0-9][a-z0-9.+-]*$/;

function normalizeImageMimeType(mimeType: string, redact?: (text: string) => string): string {
  const base = mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
  const normalized = base === 'image/jpg' ? 'image/jpeg' : base;
  if (!SAFE_IMAGE_MIME.test(normalized)) return 'application/octet-stream';
  if (redact !== undefined && redact(normalized) !== normalized) return 'application/octet-stream';
  return normalized;
}

export function redactResult(result: McpToolResult, redact: (text: string) => string): McpToolResult {
  return {
    ...result,
    content: result.content.map((part) =>
      part.type === 'text'
        ? { type: 'text', text: redact(part.text) }
        : { type: 'image', data: part.data, mimeType: normalizeImageMimeType(part.mimeType, redact) },
    ),
  };
}

const FOLDED_NODES =
  'Lines that start with … stand for nodes not listed. They keep their ids, and action results report their changes; read them with run_code: a locator\'s allTextContents() or count(), or screen.tree().';

export function sessionScreen(): ScreenPresenter {
  return new ScreenPresenter({ fold: { more: FOLDED_NODES } });
}

export function firstScreenLine(
  screen: Pick<ScreenPresenter, 'unlisted'>,
  observation: ExecutorObservation,
  gateway: SessionGateway = 'mcp',
): string {
  const hints = sessionHints(gateway);
  const named = `Screen: ${screen.unlisted(observation)}`;
  if (observation.treeUnavailable === true) return `${named}; ${hints.callExample('screenshot')} shows it.`;
  return `${named}, not listed. Action results report changes against it; ${hints.callExample('observe')} lists its nodes.`;
}

const CATALOG_SENTENCE_MAX = 160;

export function toolJsonSchema(tool: ToolSet[string]): JSONSchema7 {
  const sdk = loadedAiSdk();
  const raw = sdk === undefined ? standardJsonSchema(tool.inputSchema) : sdk.asSchema(tool.inputSchema).jsonSchema;
  if (raw === undefined || isPromiseLike(raw)) return { type: 'object' };
  const { $schema: _draft, ...schema } = raw as JSONSchema7;
  return schema;
}

interface StandardToolSchema extends StandardSchemaV1 {
  readonly '~standard': StandardSchemaV1['~standard'] & {
    readonly jsonSchema?: { readonly input: (options: { readonly target: string }) => unknown };
  };
}

function standardSchemaOf(schema: unknown): StandardToolSchema | undefined {
  const props = (schema as Partial<StandardToolSchema> | undefined)?.['~standard'];
  return typeof props === 'object' && props !== null && typeof props.validate === 'function' ? (schema as StandardToolSchema) : undefined;
}

function standardJsonSchema(schema: unknown): unknown {
  return standardSchemaOf(schema)?.['~standard'].jsonSchema?.input({ target: 'draft-07' });
}

export function catalogLine(
  name: string,
  tool: ToolSet[string],
  readOnly: boolean,
  redact: (text: string) => string = (text) => text,
): string {
  return `- ${redact(toolSignature(name, tool))}: ${firstSentence(redact(toolDescription(name, tool)))}${readOnly ? ' [read-only]' : ''}`;
}

function formatSignature(name: string, schema: ReturnType<typeof toolJsonSchema>): string {
  const required = new Set(schema.required ?? []);
  const args = Object.keys(schema.properties ?? {}).map((key) => (required.has(key) ? key : `${key}?`));
  return args.length === 0 ? name : `${name} {${args.join(', ')}}`;
}

export function toolSignature(name: string, tool: ToolSet[string]): string {
  return formatSignature(name, toolJsonSchema(tool));
}

export function catalogTool(catalog: { readonly tools: ToolSet }, name: string): ToolSet[string] | undefined {
  return Object.hasOwn(catalog.tools, name) ? catalog.tools[name] : undefined;
}

export function unavailableSessionTool(
  target: string,
  catalog: { readonly tools: ToolSet },
  name: string,
  gateway: SessionGateway = 'mcp',
): ConfigurationError {
  if (GRAMMAR_TOOL_NAMES.has(name)) {
    return new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `tool "${name}" is not available in this session: the engine of target "${target}" declares no such action; ${sessionHints(gateway).toolsName} lists what it can do`,
    );
  }

  return new ConfigurationError('UNKNOWN_TOOL', `tool "${name}" is not available in this session; tools: ${Object.keys(catalog.tools).join(', ')}`);
}

export function toolContract(
  name: string,
  tool: ToolSet[string],
  readOnly: boolean,
  project: boolean,
  redact: (text: string) => string = (text) => text,
): ToolContract {
  const schema = toolJsonSchema(tool);
  return {
    name: redact(name),
    description: redact(toolDescription(name, tool)),
    signature: redact(formatSignature(name, schema)),
    readOnly,
    project,
    inputSchema: structuredSchema(schema, redact, `the input schema of tool ${JSON.stringify(redact(name))}`),
  };
}

const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependentRequired', 'dependencies']);
const SCHEMA_VALUES = new Set(['default', 'const', 'enum', 'examples', 'example']);
const SCHEMA_KEYWORDS = new Set([
  '$id', '$ref', '$schema', 'type', 'title', 'description', 'format', 'pattern', 'required',
  'items', 'additionalItems', 'contains', 'additionalProperties', 'propertyNames',
  'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
  'minLength', 'maxLength', 'minItems', 'maxItems', 'uniqueItems',
  'minProperties', 'maxProperties', 'readOnly', 'writeOnly',
  'contentEncoding', 'contentMediaType', 'nullable',
]);
const JSON_SCHEMA_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);
const SCHEMA_INDEX = /^(?:0|[1-9]\d*)$/;

function isSchemaTypeToken(value: unknown): boolean {
  if (typeof value === 'string') return JSON_SCHEMA_TYPES.has(value);
  if (!holdsPlainData(value) || !Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor === undefined) continue;
    if (typeof descriptor.value !== 'string' || !JSON_SCHEMA_TYPES.has(descriptor.value)) return false;
  }
  return true;
}

function schemaCycle(subject: string, cause?: unknown): ConfigurationError {
  return new ConfigurationError('POLICY_DENIED', `${subject} contains a reference cycle, so it was not sent: remove the cycle`, cause === undefined ? {} : { cause });
}

function schemaTooDeep(subject: string, cause?: unknown): ConfigurationError {
  return new ConfigurationError(
    'POLICY_DENIED',
    `${subject} is nested too deep to mask secret values, so it was not sent: flatten it, or move the nested part into $defs`,
    cause === undefined ? {} : { cause },
  );
}

function assertPlainSchema(value: unknown, path: WeakSet<object>, subject: string): void {
  if (typeof value !== 'object' || value === null) return;
  if (!holdsPlainData(value)) {
    throw new ConfigurationError('POLICY_DENIED', `${subject} contains a value that is not plain schema data, so it was not sent: use plain JSON Schema objects`);
  }
  if (path.has(value)) throw schemaCycle(subject);
  path.add(value);
  try {
    if (Array.isArray(value)) {
      const descriptors = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
      const lengthValue: unknown = descriptors['length']?.value;
      const length = typeof lengthValue === 'number' ? lengthValue : 0;
      for (const [key, descriptor] of Object.entries(descriptors)) {
        if (SCHEMA_INDEX.test(key) && Number(key) < length) assertPlainSchema(descriptor.value, path, subject);
      }
      return;
    }
    const descriptors = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
    for (const descriptor of Object.values(descriptors)) {
      if (descriptor.enumerable === true) assertPlainSchema(descriptor.value, path, subject);
    }
  } finally {
    path.delete(value);
  }
}

function structuredSchema(schema: unknown, redact: (text: string) => string, subject: string): JSONSchema7 {
  const masked = redactSchema(schema, redact, subject);
  assertPlainSchema(masked, new WeakSet(), subject);
  return masked as JSONSchema7;
}

function schemaJsonText(schema: unknown, subject: string): string {
  try {
    redactSchema(schema, (text) => text, subject);
    assertPlainSchema(schema, new WeakSet(), subject);
    return JSON.stringify(schema, null, 2);
  } catch (cause) {
    if (cause instanceof RangeError) throw schemaTooDeep(subject, cause);
    if (cause instanceof TypeError && cause.message.includes('circular')) throw schemaCycle(subject, cause);
    throw cause;
  }
}

function rewriteSchemaData(
  value: unknown,
  redact: (text: string) => string,
  path: WeakSet<object>,
  subject: string,
): unknown {
  if (typeof value === 'string') return redact(value);
  if (typeof value === 'number') {
    const text = String(value);
    const redacted = redact(text);
    return redacted === text ? value : redacted;
  }
  if (!holdsPlainData(value)) return value;
  if (path.has(value)) throw schemaCycle(subject);
  path.add(value);
  try {
    if (Array.isArray(value)) return rewriteDataArray(value, redact, path, subject);
    const descriptors = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
    const next: Record<string, PropertyDescriptor> = Object.create(null) as Record<string, PropertyDescriptor>;
    let changed = false;
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (descriptor.enumerable !== true) {
        next[key] = descriptor;
        continue;
      }
      const redactedKey = redact(key);
      const nextValue = rewriteSchemaData(descriptor.value, redact, path, subject);
      if (redactedKey === key && Object.is(nextValue, descriptor.value)) {
        next[key] = descriptor;
      } else {
        next[redactedKey] = { ...descriptor, value: nextValue };
        changed = true;
      }
    }
    if (!changed) return value;
    return Object.create(Object.getPrototypeOf(value) as object | null, next);
  } finally {
    path.delete(value);
  }
}

function rewriteDataArray(
  value: unknown[],
  redact: (text: string) => string,
  path: WeakSet<object>,
  subject: string,
): unknown[] {
  const descriptors = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
  const lengthValue: unknown = descriptors['length']?.value;
  const length = typeof lengthValue === 'number' ? lengthValue : 0;
  let changed = false;
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (!SCHEMA_INDEX.test(key) || Number(key) >= length) continue;
    const next = rewriteSchemaData(descriptor.value, redact, path, subject);
    if (Object.is(next, descriptor.value)) continue;
    descriptor.value = next;
    changed = true;
  }
  if (!changed) return value;
  return Object.defineProperties(Object.setPrototypeOf([], Object.getPrototypeOf(value) as object | null), descriptors) as unknown[];
}

function rewriteSchemaMap(
  value: Record<string, unknown>,
  redact: (text: string) => string,
  path: WeakSet<object>,
  subject: string,
): unknown {
  if (path.has(value)) throw schemaCycle(subject);
  path.add(value);
  try {
    const descriptors = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
    const next: Record<string, PropertyDescriptor> = Object.create(null) as Record<string, PropertyDescriptor>;
    let changed = false;
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (descriptor.enumerable !== true) {
        next[key] = descriptor;
        continue;
      }
      const redactedKey = redact(key);
      const nextValue = rewriteSchema(descriptor.value, redact, path, subject);
      if (redactedKey === key && Object.is(nextValue, descriptor.value)) {
        next[key] = descriptor;
      } else {
        next[redactedKey] = { ...descriptor, value: nextValue };
        changed = true;
      }
    }
    if (!changed) return value;
    return Object.create(Object.getPrototypeOf(value) as object | null, next);
  } finally {
    path.delete(value);
  }
}

function rewriteSchemaObject(
  value: Record<string, unknown>,
  redact: (text: string) => string,
  path: WeakSet<object>,
  subject: string,
): unknown {
  const descriptors = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
  const next: Record<string, PropertyDescriptor> = Object.create(null) as Record<string, PropertyDescriptor>;
  let changed = false;
  const keep = (key: string, descriptor: PropertyDescriptor, nextValue: unknown, keyChanged = false): void => {
    if (!keyChanged && Object.is(nextValue, descriptor.value)) {
      next[key] = descriptor;
    } else {
      next[key] = { ...descriptor, value: nextValue };
      changed = true;
    }
  };
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (descriptor.enumerable !== true) {
      next[key] = descriptor;
      continue;
    }
    const child: unknown = descriptor.value;
    if (key === 'type' && isSchemaTypeToken(child)) {
      next[key] = descriptor;
    } else if (SCHEMA_MAPS.has(key) && holdsPlainData(child) && !Array.isArray(child)) {
      keep(key, descriptor, rewriteSchemaMap(child, redact, path, subject));
    } else if (SCHEMA_MAPS.has(key) && !holdsPlainData(child)) {
      next[key] = descriptor;
    } else if (SCHEMA_VALUES.has(key)) {
      keep(key, descriptor, rewriteSchemaData(child, redact, path, subject));
    } else if (SCHEMA_KEYWORDS.has(key)) {
      if (typeof child === 'number' && redact(String(child)) !== String(child)) {
        changed = true;
        continue;
      }
      keep(key, descriptor, rewriteSchema(child, redact, path, subject));
    } else {
      const redactedKey = redact(key);
      keep(redactedKey, descriptor, rewriteSchemaData(child, redact, path, subject), redactedKey !== key);
    }
  }
  if (!changed) return value;
  return Object.create(Object.getPrototypeOf(value) as object | null, next);
}

function rewriteSchema(
  value: unknown,
  redact: (text: string) => string,
  path: WeakSet<object>,
  subject: string,
): unknown {
  if (typeof value === 'string') return redact(value);
  if (!holdsPlainData(value)) return value;
  if (path.has(value)) throw schemaCycle(subject);
  path.add(value);
  try {
    if (Array.isArray(value)) {
      const descriptors = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
      const lengthValue: unknown = descriptors['length']?.value;
      const length = typeof lengthValue === 'number' ? lengthValue : 0;
      let changed = false;
      for (const [key, descriptor] of Object.entries(descriptors)) {
        if (!SCHEMA_INDEX.test(key) || Number(key) >= length) continue;
        const next = rewriteSchema(descriptor.value, redact, path, subject);
        if (Object.is(next, descriptor.value)) continue;
        descriptor.value = next;
        changed = true;
      }
      if (!changed) return value;
      return Object.defineProperties(Object.setPrototypeOf([], Object.getPrototypeOf(value) as object | null), descriptors);
    }
    return rewriteSchemaObject(value, redact, path, subject);
  } finally {
    path.delete(value);
  }
}

export function redactSchema(value: unknown, redact: (text: string) => string, subject = 'the schema'): unknown {
  try {
    return rewriteSchema(value, redact, new WeakSet(), subject);
  } catch (cause) {
    if (!(cause instanceof RangeError)) throw cause;
    throw schemaTooDeep(subject, cause);
  }
}

function holdsPlainData(node: unknown): node is Record<string, unknown> | unknown[] {
  if (typeof node !== 'object' || node === null || types.isProxy(node)) return false;
  const prototype = Object.getPrototypeOf(node) as object | null;
  const plain = Array.isArray(node)
    ? prototype === Array.prototype || isListPrototype(prototype)
    : prototype === Object.prototype || prototype === null || isObjectPrototype(prototype);
  return plain && !hasGetter(node) && !writesItsOwnJson(node);
}

function isObjectPrototype(prototype: object | null): boolean {
  return prototype !== null && !types.isProxy(prototype) && Object.getPrototypeOf(prototype) === null && holdsNoCode(prototype, '__proto__');
}

function isListPrototype(prototype: object | null): boolean {
  if (prototype === null || types.isProxy(prototype) || !Array.isArray(prototype)) return false;
  return holdsNoCode(prototype) && isObjectPrototype(Object.getPrototypeOf(prototype) as object | null);
}

function holdsNoCode(prototype: object, accessor?: string): boolean {
  if (Object.getOwnPropertyDescriptor(prototype, 'toJSON') !== undefined) return false;
  return Reflect.ownKeys(prototype).every((key) => key === accessor || 'value' in Object.getOwnPropertyDescriptor(prototype, key)!);
}

function hasGetter(node: object): boolean {
  return Reflect.ownKeys(node).some((key) => !('value' in Object.getOwnPropertyDescriptor(node, key)!));
}

function writesItsOwnJson(node: object): boolean {
  return typeof Object.getOwnPropertyDescriptor(node, 'toJSON')?.value === 'function';
}

export function describeToolDetail(name: string, tool: ToolSet[string], readOnly: boolean): string {
  return [
    `${name}${readOnly ? ' [read-only]' : ''}`,
    toolDescription(name, tool),
    '',
    'Arguments (JSON Schema):',
    schemaJsonText(toolJsonSchema(tool), `the input schema of tool ${JSON.stringify(name)}`),
  ].join('\n');
}

function toolDescription(name: string, tool: ToolSet[string]): string {
  return typeof tool.description === 'string' && tool.description !== '' ? tool.description : name;
}

const ABBREVIATIONS = /\b(?:e\.g|i\.e|etc|vs)\./gi;

function firstSentence(text: string): string {
  const flat = text.replaceAll(/\s+/g, ' ').trim();
  const guarded = flat.replaceAll(ABBREVIATIONS, (match) => match.replaceAll('.', '\u0000'));
  const end = guarded.search(/[.!?](?:\s|$)/);
  const sentence = (end === -1 ? guarded : guarded.slice(0, end + 1)).replaceAll('\u0000', '.');
  if (sentence.length <= CATALOG_SENTENCE_MAX) return sentence;
  const cut = sentence.lastIndexOf(' ', CATALOG_SENTENCE_MAX - 1);
  return `${sentence.slice(0, cut > 0 ? cut : CATALOG_SENTENCE_MAX - 1).replace(/[,;:]$/, '')}…`;
}

export async function invokeTool(
  name: string,
  tool: ToolSet[string],
  args: Record<string, unknown>,
  extra: McpToolCallExtra,
  gateway: SessionGateway = 'mcp',
): Promise<McpToolResult> {
  if (tool.execute === undefined) {
    throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `tool "${name}" has no execute function`);
  }
  const input = await validateArgs(name, tool, args, gateway);
  if (extra.signal.aborted) throw new InfrastructureError('CANCELLED', 'the tool call was cancelled');
  const options: ToolExecutionOptions<unknown> = {
    toolCallId: `${gateway}-${Date.now().toString(36)}`,
    messages: [],
    abortSignal: extra.signal,
    context: undefined,
  };
  return resultFromOutput(tool, await resolveOutput(await tool.execute(input, options)), input, options.toolCallId);
}

async function validateArgs(name: string, tool: ToolSet[string], args: Record<string, unknown>, gateway: SessionGateway): Promise<unknown> {
  const sdk = await loadAiSdkIfInstalled();
  const standard = standardSchemaOf(tool.inputSchema);
  if (sdk === undefined && standard !== undefined) {
    const result = await standard['~standard'].validate(args);
    if (result.issues === undefined) return result.value;
    throw invalidArgs(name, result.issues.map(describeIssue).join('; '), gateway);
  }
  const { asSchema } = sdk ?? (await loadAiSdk());
  const schema = asSchema(tool.inputSchema);
  if (schema.validate === undefined) return args;
  const result = await schema.validate(args);
  if (result.success) return result.value;
  throw invalidArgs(name, describeValidationError(result.error), gateway);
}

function invalidArgs(name: string, issues: string, gateway: SessionGateway): ConfigurationError {
  const hints = sessionHints(gateway);
  return new ConfigurationError(
    'INVALID_ARGUMENT',
    `call ${name}: ${issues}; ${hints.toolDetailExample(name)} shows its arguments`,
  );
}

function describeValidationError(error: Error): string {
  const issues = issuesOf(error) ?? issuesOf(error.cause);
  if (issues === undefined || issues.length === 0) return errorMessage(error);
  return issues
    .map((issue) => {
      const path = Array.isArray(issue.path) && issue.path.length > 0 ? `${issue.path.map(String).join('.')}: ` : '';
      return `${path}${typeof issue.message === 'string' ? issue.message : 'invalid'}`;
    })
    .join('; ');
}

function issuesOf(value: unknown): { path?: unknown; message?: unknown }[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const issues = (value as { issues?: unknown }).issues;
  return Array.isArray(issues) ? (issues as { path?: unknown; message?: unknown }[]) : undefined;
}

async function resolveOutput(value: unknown): Promise<unknown> {
  if (value !== null && typeof value === 'object' && Symbol.asyncIterator in value) {
    let last: unknown;
    for await (const part of value as AsyncIterable<unknown>) last = part;
    return last;
  }
  return value;
}

type ModelOutput = Awaited<ReturnType<NonNullable<Tool['toModelOutput']>>>;

export async function resultFromOutput(tool: ToolSet[string], output: unknown, input?: unknown, toolCallId = 'mcp'): Promise<McpToolResult> {
  if (tool.toModelOutput !== undefined) {
    const rendered = await tool.toModelOutput({ toolCallId, input, output });
    const content = contentFromModelOutput(rendered);
    if (content !== undefined) {
      return { content, ...(rendered.type === 'error-text' || rendered.type === 'error-json' ? { isError: true } : {}) };
    }
  }
  if (typeof output === 'string') return textResult(output);
  return textResult(output === undefined ? 'Done.' : JSON.stringify(output, null, 2));
}

function contentFromModelOutput(output: ModelOutput): McpContent[] | undefined {
  switch (output.type) {
    case 'text':
    case 'error-text':
      return [{ type: 'text', text: output.value }];
    case 'json':
    case 'error-json':
      return [{ type: 'text', text: JSON.stringify(output.value, null, 2) }];
    case 'content': {
      const parts: McpContent[] = [];
      for (const part of output.value) {
        if (part.type === 'text') {
          parts.push({ type: 'text', text: part.text });
        } else if (part.type === 'file' && part.data.type === 'data') {
          const data = typeof part.data.data === 'string' ? part.data.data : Buffer.from(new Uint8Array(part.data.data)).toString('base64');
          parts.push({ type: 'image', data, mimeType: part.mediaType });
        }
      }
      return parts.length === 0 ? undefined : parts;
    }
    default:
      return undefined;
  }
}

export function redacting(spec: McpToolSpec): McpToolSpec {
  return {
    ...spec,
    call: async (args, extra) => {
      let result: McpToolResult;
      try {
        result = await spec.call(args, extra);
      } catch (cause) {
        result = errorResult(cause);
      }
      return redactResult(result, redactError);
    },
  };
}
