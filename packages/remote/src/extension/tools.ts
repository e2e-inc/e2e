
import type { EngineExtension } from '@e2e-dev/core/engine';
import { isUnsafeKey, wireText } from '../wire.ts';
import { defineField, isPlainObject, type Peer, type Wire } from './codec.ts';

type AgentTool = NonNullable<EngineExtension['agentTools']>[string];

const TOOL_CONTEXT = Symbol.for('e2e.tool-context.v1');
const AI_SCHEMA = Symbol.for('vercel.ai.schema');

const CARRIED_FIELDS: ReadonlySet<string> = new Set(['inputSchema', 'execute']);
const CALLED_FIELDS: ReadonlySet<string> = new Set(['needsApproval', 'toModelOutput']);

function isData(value: unknown, path = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || path.has(value) || !(Array.isArray(value) || isPlainObject(value))) return false;
  path.add(value);
  const plain = Object.values(value).every((item) => isData(item, path));
  path.delete(value);
  return plain;
}

const warned = new Set<string>();

interface InputVerdict {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly issues?: readonly { readonly message: string; readonly path?: readonly (string | number)[] }[];
}

interface StandardSchema {
  readonly '~standard': {
    validate(value: unknown): unknown;
    readonly jsonSchema?: { input(options: { target: string }): unknown };
  };
}

function isStandard(schema: unknown): schema is StandardSchema {
  return typeof schema === 'object' && schema !== null && '~standard' in schema;
}

async function jsonSchemaOf(schema: unknown): Promise<unknown> {
  if (typeof schema === 'object' && schema !== null && AI_SCHEMA in schema) return await Reflect.get(schema, 'jsonSchema');
  if (isStandard(schema) && schema['~standard'].jsonSchema !== undefined) return schema['~standard'].jsonSchema.input({ target: 'draft-07' });
  return undefined;
}

function pathKey(part: unknown): string | number {
  if (typeof part === 'number') return part;
  return String(isPlainObject(part) ? part['key'] : part);
}

function validates(schema: unknown): boolean {
  return isStandard(schema) || typeof (schema as { validate?: unknown } | null)?.validate === 'function';
}

async function check(schema: unknown, input: unknown): Promise<InputVerdict> {
  if (isStandard(schema)) {
    const result = (await schema['~standard'].validate(input)) as { value?: unknown; issues?: readonly { message: string; path?: readonly unknown[] }[] };
    if (result.issues === undefined) return { ok: true, value: result.value };
    return {
      ok: false,
      issues: result.issues.map((issue) => ({
        message: issue.message,
        ...(issue.path === undefined ? {} : { path: issue.path.map(pathKey) }),
      })),
    };
  }
  const validate = (schema as { validate?: (value: unknown) => unknown }).validate;
  if (typeof validate !== 'function') return { ok: true, value: input };
  const result = (await validate.call(schema, input)) as { success: boolean; value?: unknown; error?: { message?: string } };
  return result.success ? { ok: true, value: result.value } : { ok: false, issues: [{ message: wireText(result.error?.message ?? 'invalid input') }] };
}

export async function encodeTools(peer: Peer, tools: Readonly<Record<string, AgentTool>>): Promise<Wire> {
  const encoded: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [name, defined] of Object.entries(tools)) {
    const member = `agentTools.${name}`;
    const tool = defined.tool as Record<string, unknown>;
    const { inputSchema, execute } = tool;
    if (typeof execute !== 'function') {
      dropped.push(`${member} (it has no execute)`);
      continue;
    }
    const jsonSchema = inputSchema === undefined ? undefined : await jsonSchemaOf(inputSchema).catch(() => undefined);
    if (inputSchema !== undefined && !isData(jsonSchema)) {
      dropped.push(`${member} (its input schema has no JSON Schema)`);
      continue;
    }
    const data: Record<string, unknown> = {};
    const { needsApproval, toModelOutput } = tool;
    for (const [key, value] of Object.entries(tool)) {
      if (CARRIED_FIELDS.has(key) || value === undefined || (CALLED_FIELDS.has(key) && typeof value === 'function')) continue;
      if (isData(value) && !isUnsafeKey(key)) defineField(data, key, value);
      else dropped.push(`${member}.${key}`);
    }
    defineField(encoded, name, {
      annotations: defined.annotations,
      data,
      ...(inputSchema === undefined ? {} : { inputSchema: jsonSchema }),
      ...(inputSchema === undefined || !validates(inputSchema) ? {} : { check: (input: unknown) => check(inputSchema, input) }),
      ...(typeof needsApproval !== 'function' ? {} : {
        needsApproval: (input: unknown, meta: { toolCallId: string }): unknown => Reflect.apply(needsApproval, tool, [input, { toolCallId: meta.toolCallId, messages: [] }]),
      }),
      ...(typeof toModelOutput !== 'function' ? {} : { toModelOutput: (options: unknown): unknown => Reflect.apply(toModelOutput, tool, [options]) }),
      execute: (input: unknown, meta: { toolCallId: string; context?: object }): unknown => {
        const signal = peer.scope.getStore()?.signal;
        return Reflect.apply(execute, tool, [input, {
          toolCallId: meta.toolCallId,
          messages: [],
          ...(signal === undefined ? {} : { abortSignal: signal }),
          ...(meta.context === undefined ? {} : { [TOOL_CONTEXT]: meta.context }),
        }]);
      },
    });
  }
  return peer.encode({ tools: encoded, dropped }, 'agentTools');
}

interface ToolWire {
  readonly annotations: AgentTool['annotations'];
  readonly data: Readonly<Record<string, unknown>>;
  readonly inputSchema?: unknown;
  readonly check?: (input: unknown) => Promise<InputVerdict>;
  readonly needsApproval?: unknown;
  readonly toModelOutput?: unknown;
  readonly execute: unknown;
}

function schemaFor(inputSchema: unknown, checkInput: ToolWire['check']): object | undefined {
  if (!isPlainObject(inputSchema)) return undefined;
  if (checkInput === undefined) return { [AI_SCHEMA]: true, _type: undefined, jsonSchema: inputSchema, validate: undefined };
  return {
    '~standard': {
      version: 1,
      vendor: 'e2e-remote',
      validate: async (input: unknown) => {
        const verdict = await checkInput(input);
        return verdict.ok ? { value: verdict.value } : { issues: verdict.issues ?? [] };
      },
      jsonSchema: { input: () => inputSchema, output: () => inputSchema },
    },
  };
}

export async function decodeTools(peer: Peer, wire: Wire): Promise<Readonly<Record<string, AgentTool>>> {
  const { defineTool, getToolContext } = await import('@e2e-dev/core/agent');
  const tools: Record<string, AgentTool> = {};
  const { tools: sent, dropped } = peer.decode(wire) as { tools: Record<string, ToolWire>; dropped: readonly string[] };
  const left = dropped.join(', ');
  if (left !== '' && !warned.has(left)) {
    warned.add(left);
    process.emitWarning(`remote(): the host left out what cannot cross to the runner, so the agent runs without it: ${left}`);
  }
  for (const [name, value] of Object.entries(sent)) {
    const { annotations, inputSchema, check: checkInput, execute, data, needsApproval, toModelOutput } = value;
    const schema = schemaFor(inputSchema, checkInput);
    const tool = {
      ...data,
      ...(schema === undefined ? {} : { inputSchema: schema }),
      ...(typeof needsApproval !== 'function' ? {} : {
        needsApproval: (input: unknown, options: { toolCallId: string }) => peer.callProxy(needsApproval, [input, { toolCallId: options.toolCallId }], undefined),
      }),
      ...(typeof toModelOutput !== 'function' ? {} : {
        toModelOutput: (options: { toolCallId: string; input: unknown; output: unknown }) =>
          peer.callProxy(toModelOutput, [{ toolCallId: options.toolCallId, input: options.input, output: options.output }], undefined),
      }),
      execute: (input: unknown, options: { toolCallId: string; abortSignal?: AbortSignal }) => {
        let context: object | undefined;
        try {
          context = getToolContext(options);
        } catch {
          context = undefined;
        }
        return peer.callProxy(execute, [input, { toolCallId: options.toolCallId, ...(context === undefined ? {} : { context }) }], options.abortSignal);
      },
    };
    tools[name] = defineTool(tool as Parameters<typeof defineTool>[0], annotations);
  }
  return tools;
}
