import type { Tool, ToolExecutionOptions } from 'ai';
import type { StepExecutorContext } from './executor.ts';
import type { AgentTool } from '../types.ts';
import { errorMessage, TestError } from '../internal/errors.ts';
import { isReadonlyArray } from '../internal/objects.ts';
import { realmSlot } from '../internal/realm-slot.ts';
import { appLogReaders, type AgentAppLogReader, type AgentAppLogSnapshot } from './app-log.ts';
import { HARNESS_TOOL_NAMES } from './action-names.ts';
import { AgentError } from './error.ts';
import { describeIssue, isStandardSchema } from '../internal/standard-schema.ts';

const DEFINED_TOOL_MARKER = Symbol.for('e2e.defined-tool.v1');

export interface ToolAnnotations {
  /**
   * Whether executing the tool can change application state. A mutating tool
   * consumes an action-budget slot, and a call that throws ends the step's
   * actions, since the change may have gone through. A replay of the step
   * calls the tool again with the recorded input.
   */
  readonly mutates: boolean;
  /**
   * Platforms this tool is offered on; absent means every platform. A suite
   * that mixes targets of different platforms keeps a gesture tool off the
   * platforms that cannot honor it by declaring this, not by splitting
   * configs.
   */
  readonly platforms?: readonly string[];
}

export interface DefinedTool {
  readonly tool: Tool;
  readonly annotations: ToolAnnotations;
}

/** Attaches required semantics to an AI SDK tool. */
export function defineTool(tool: Tool, annotations: ToolAnnotations): DefinedTool {
  if (typeof tool !== 'object' || tool === null || typeof tool.execute !== 'function') {
    throw new TestError('INVALID_ARGUMENT', 'defineTool requires an AI SDK tool with an execute function');
  }
  if (annotations === undefined || typeof annotations !== 'object') {
    throw new TestError('INVALID_ARGUMENT', 'defineTool requires annotations: { mutates }');
  }
  if (typeof annotations.mutates !== 'boolean') {
    throw new TestError('INVALID_ARGUMENT', 'annotations.mutates must be a boolean');
  }
  if (
    annotations.platforms !== undefined &&
    (!isReadonlyArray(annotations.platforms) ||
      annotations.platforms.length === 0 ||
      annotations.platforms.some((platform) => typeof platform !== 'string' || platform === ''))
  ) {
    throw new TestError(
      'INVALID_ARGUMENT',
      'annotations.platforms must be a non-empty array of platform names when present',
    );
  }
  const defined: DefinedTool = {
    tool,
    annotations: {
      mutates: annotations.mutates,
      ...(annotations.platforms === undefined ? {} : { platforms: [...annotations.platforms] }),
    },
  };
  Object.defineProperty(defined, DEFINED_TOOL_MARKER, { value: true });
  return Object.freeze(defined);
}

export function toolAppliesTo(defined: Pick<DefinedTool, 'annotations'>, platform: string): boolean {
  return defined.annotations.platforms === undefined || defined.annotations.platforms.includes(platform);
}

export function isDefinedTool(value: unknown): value is DefinedTool {
  return typeof value === 'object' && value !== null && DEFINED_TOOL_MARKER in value;
}

/** Project tools can attach screenshots. Read-only tools can also observe the screen. */
export type ToolContext = Pick<StepExecutorContext, 'observe' | 'attachScreenshot'>;

/** The capabilities the built-in agent supplied to the running tool. */
export function getToolContext(options: object): ToolContext {
  const context = (options as { [TOOL_CONTEXT]?: ToolContext })[TOOL_CONTEXT];
  if (context === undefined || typeof context.observe !== 'function') {
    throw new TestError('INVALID_ARGUMENT', 'this tool needs the observation context the built-in agent supplies');
  }
  return {
    observe: context.observe,
    attachScreenshot: context.attachScreenshot,
  };
}

const TOOL_CONTEXT = Symbol.for('e2e.tool-context.v1');

export function withToolContext(options: ToolExecutionOptions<unknown>, context: ToolContext): ToolExecutionOptions<unknown> {
  return Object.assign({}, options, { [TOOL_CONTEXT]: context });
}

export function readToolAppLog(options: object): AgentAppLogSnapshot {
  const reader = appLogReaders.get((options as { [TOOL_CONTEXT]?: ToolContext })[TOOL_CONTEXT]);
  if (reader === undefined) throw new AgentError('POLICY_DENIED', 'the app log is unavailable in this run');
  return reader();
}

const refuseAppLog: AgentAppLogReader = () => {
  throw new AgentError('POLICY_DENIED', 'only read-only tools may read the app log');
};

export function replaysAsCode(name: string, defined: AgentTool): boolean {
  const tool = defined.tool as Tool;
  return !HARNESS_TOOL_NAMES.has(name) && (tool.needsApproval === undefined || tool.needsApproval === false);
}

export async function parseToolInput(name: string, defined: AgentTool, input: unknown): Promise<unknown> {
  const raw = (defined.tool as Tool).inputSchema;
  const inputSchema: unknown = typeof raw === 'function' ? (await import('ai')).asSchema(raw as never) : raw;
  const invalid = (why: string): TestError => new TestError('INVALID_ARGUMENT', `tools.${name}: the input does not match its schema: ${why}`);
  if (isStandardSchema(inputSchema)) {
    const result = await inputSchema['~standard'].validate(input);
    if (result.issues !== undefined) throw invalid(result.issues.map(describeIssue).join('; '));
    return result.value;
  }
  const validate: unknown = typeof inputSchema === 'object' && inputSchema !== null ? Reflect.get(inputSchema, 'validate') : undefined;
  if (typeof validate !== 'function') return input;
  const result = (await Reflect.apply(validate, inputSchema, [input])) as { readonly success: boolean; readonly value?: unknown; readonly error?: unknown };
  if (!result.success) throw invalid(errorMessage(result.error));
  return result.value;
}

export interface SentToolInput {
  readonly input: unknown;
}

export const sentToolInputs = realmSlot<SentToolInput>('e2e.tool-input.v1');

export function executeProjectTool(
  defined: AgentTool,
  input: unknown,
  options: ToolExecutionOptions<unknown>,
  context: ToolContext & { readonly budgets?: object | undefined },
): unknown {
  const { mutates } = defined.annotations;
  const tool = defined.tool as Tool;
  const toolContext: ToolContext = {
    observe: (observeOptions) => {
      if (mutates) {
        throw new AgentError('POLICY_DENIED', 'only read-only tools may request observations; observe in a separate tool call');
      }
      return context.observe(observeOptions);
    },
    attachScreenshot: (pixels, label) => context.attachScreenshot(pixels, label),
  };
  const reader = appLogReaders.get(context.budgets);
  if (reader !== undefined) appLogReaders.set(toolContext, mutates ? refuseAppLog : reader);
  return tool.execute!(input, withToolContext(options, toolContext));
}
