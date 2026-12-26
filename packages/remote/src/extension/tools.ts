/**
 * The engine's agent tools across the channel. A tool's `execute` and its
 * input check run on the host; the runner gets a `defineTool` value whose
 * input schema is the tool's JSON Schema, so the model sees what it would
 * see locally, and whose check asks the host's schema. Every other field of
 * a tool crosses when it is plain data. One that is not (a function such as
 * `toModelOutput`) is left out, and so is a tool that cannot run across the
 * channel at all (no `execute`, or an input schema with no JSON Schema): the
 * runner says so once, and the session opens without them.
 */

import type { EngineExtension } from '@e2e-dev/core/engine';
import { isUnsafeKey } from '../wire.ts';
import { defineField, isPlainObject, type Peer, type Wire } from './codec.ts';

type AgentTool = NonNullable<EngineExtension['agentTools']>[string];

/** Where the agent hands a running tool its observation context; a registered symbol, shared by every copy of core. */
const TOOL_CONTEXT = Symbol.for('e2e.tool-context.v1');
/** AI SDK's marker of a `jsonSchema()` value; a registered symbol, shared by every copy of the SDK. */
const AI_SCHEMA = Symbol.for('vercel.ai.schema');

/** The fields of a tool this file carries itself, by reference. */
const CARRIED_FIELDS: ReadonlySet<string> = new Set(['inputSchema', 'execute']);

/** Whether `value` is JSON-like data all the way down: nothing that would cross by reference, or not at all. */
function isData(value: unknown, path = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || path.has(value) || !(Array.isArray(value) || isPlainObject(value))) return false;
  path.add(value);
  const plain = Object.values(value).every((item) => isData(item, path));
  path.delete(value);
  return plain;
}

/** The lists of left-out tool fields this process already warned about. */
const warned = new Set<string>();

/** What the host's check of an input answers. */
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

/** The JSON Schema of a tool's input, as AI SDK hands it to the model, or undefined for a schema that has none of its own. */
async function jsonSchemaOf(schema: unknown): Promise<unknown> {
  if (typeof schema === 'object' && schema !== null && AI_SCHEMA in schema) return await Reflect.get(schema, 'jsonSchema');
  if (isStandard(schema) && schema['~standard'].jsonSchema !== undefined) return schema['~standard'].jsonSchema.input({ target: 'draft-07' });
  return undefined;
}

/** One key of a Standard Schema issue's path: a number, or a key that may come wrapped as `{ key }`. */
function pathKey(part: unknown): string | number {
  if (typeof part === 'number') return part;
  return String(isPlainObject(part) ? part['key'] : part);
}

/** Checks `input` against the tool's own schema, as AI SDK checks it before `execute`. */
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
  return result.success ? { ok: true, value: result.value } : { ok: false, issues: [{ message: String(result.error?.message ?? 'invalid input') }] };
}

/**
 * Host side: each tool as plain data with its `execute` and input check by
 * reference, and the names of what was left out, for the runner to report.
 */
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
    for (const [key, value] of Object.entries(tool)) {
      if (CARRIED_FIELDS.has(key) || value === undefined) continue;
      if (isData(value) && !isUnsafeKey(key)) defineField(data, key, value);
      else dropped.push(`${member}.${key}`);
    }
    defineField(encoded, name, {
      annotations: defined.annotations,
      data,
      ...(inputSchema === undefined ? {} : { inputSchema: jsonSchema, check: (input: unknown) => check(inputSchema, input) }),
      execute: (input: unknown, meta: { toolCallId: string; context?: object }) => {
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
  /** The tool's own fields that are plain data, such as `description` and `strict`. */
  readonly data: Readonly<Record<string, unknown>>;
  readonly inputSchema?: unknown;
  readonly check?: (input: unknown) => Promise<InputVerdict>;
  readonly execute: unknown;
}

/**
 * Runner side: a `defineTool` value per tool. Its `execute` hands the host
 * the agent's observation context by reference, so a tool that observes or
 * attaches a screenshot does so through the runner's agent, and aborting its
 * `abortSignal` aborts the host's execution. Warns once, naming what the
 * host left out. Called only when the extension declares tools, so
 * `@e2e-dev/core/agent` loads only then.
 */
export async function decodeTools(peer: Peer, wire: Wire): Promise<Readonly<Record<string, AgentTool>>> {
  const { defineTool, getToolContext } = await import('@e2e-dev/core/agent');
  const tools: Record<string, AgentTool> = {};
  const { tools: sent, dropped } = peer.decode(wire) as { tools: Record<string, ToolWire>; dropped: readonly string[] };
  const left = dropped.join(', ');
  // Once per process: every session of a run opens with the same tools.
  if (left !== '' && !warned.has(left)) {
    warned.add(left);
    process.emitWarning(`remote(): the host left out what cannot cross to the runner, so the agent runs without it: ${left}`);
  }
  for (const [name, value] of Object.entries(sent)) {
    const { annotations, inputSchema, check: checkInput, execute, data } = value;
    const schema = inputSchema === undefined || checkInput === undefined
      ? undefined
      : {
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
    const tool: object = {
      ...data,
      ...(schema === undefined ? {} : { inputSchema: schema }),
      execute: (input: unknown, options: { toolCallId: string; abortSignal?: AbortSignal }) => {
        let context: object | undefined;
        try {
          context = getToolContext(options);
        } catch {
          // Called outside the built-in agent: the tool gets no observation context, as it would locally.
          context = undefined;
        }
        return peer.callProxy(execute, [input, { toolCallId: options.toolCallId, ...(context === undefined ? {} : { context }) }], options.abortSignal);
      },
    };
    tools[name] = defineTool(tool as Parameters<typeof defineTool>[0], annotations);
  }
  return tools;
}
