/**
 * `createAgent` from `@e2e-dev/core/agent`: another agent over one context,
 * configured in code, beside `context.agent`. `act`, `assert`, `waitFor`,
 * and `extract` behave as they do in a test. With `cache`, `act` replays
 * recorded flows, keyed as a run keys them: the instruction, its params, the
 * app, and the agent, and `act`'s `cacheKey` when given.
 */

import type { AgentContext, AgentSelection } from '../agent/invocation.ts';
import { resolveAgentConfig, type ResolvedAgentConfig } from '../config/agent.ts';
import { resolveProgramCache } from '../config/resolve.ts';
import { AgentError } from '../agent/error.ts';
import { TestError } from '../internal/errors.ts';
import { sha256Hex } from '../internal/ids.ts';
import { lazily, lazyBuiltInAgent } from '../run/fixtures.ts';
import { WorkerModels } from '../run/worker-models.ts';
import type { Agent, AgentConfig, AgentTool, CacheConfig, CacheMode } from '../types.ts';
import type { AgentConfigEntry } from '../types/agent-config.ts';
import { keyedAgent, keyedCaches } from './agent-cache.ts';
import { contextInternals } from './internals.ts';
import type { Context } from '../types/context.ts';

export type {
  ActionEvent, ActionHook, ActionName, ActOptions, ActResult, Agent, AgentConfig, AgentErrorCode, AgentTool, AssertOptions,
  BeforeActionEvent, BeforeActionHook, CacheReadResult, CacheStore, ExtractOptions, ModelInstance, ProviderOptions, VisionMode,
  WaitForOptions,
} from '../types.ts';
// What a custom executor is written against, as the `e2e` entry has it.
export type {
  ExecutorActions, ExecutorAnswer, ExecutorAttempt, ExecutorBudgets, ExecutorExtension, ExecutorImage, ExecutorModelCall, ExecutorNode, ExecutorObservation, ExecutorObserveOptions,
  ExecutorPixels, ExecutorQuestion, ExecutorReadOptions, ExecutorReadResult, ExecutorStep, ExecutorTarget, ExecutorVerb, PointDragResult, PointHit,
  PointTapResult, ReplayedPrefix, ReplayHandOffReason, StepExecutor, StepExecutorContext, StepVerdict, StepVerdictStatus,
} from '../agent/executor.ts';
export type { StepCacheInfo } from '../run/steps.ts';
// The project tools and executor seam an agent is built from, as `e2e/agent` has them.
export * from '../agent/public.ts';

/**
 * The agent's model, budgets, and context, as an `agents` entry of a config
 * takes them, plus what only a program sets. Each tool is a `defineTool`
 * value: a program starts no services for a tool factory to read.
 */
export type CreateAgentOptions = AgentConfigEntry<AgentTool> & {
  /**
   * Replays recorded `act` flows, as `launch({ cache })` takes it: a mode
   * such as `'read-write'`, or `{ dir, mode, store, strict }`. Left out, the
   * agent uses the cache of the context's `launch()`.
   */
  readonly cache?: CacheConfig | CacheMode;
};

const AGENT_NAME = 'agent';

/** Creates an agent over `context` with its own model and options. */
export function createAgent(context: Context, options: CreateAgentOptions): Agent {
  const internals = contextInternals(context);
  if (typeof options !== 'object' || options === null) throw new TestError('INVALID_ARGUMENT', 'createAgent options must be an object with a model');
  const { cache, ...entry } = options;
  const resolved = resolveAgentConfig(entry as AgentConfig, 'createAgent', { allowToolFactories: false });
  const { config, attempt, target } = internals;
  const cacheConfig = cache === undefined ? config.cache : resolveProgramCache(cache, config.projectRoot, process.env);
  // A missing model fails the first call that needs one, as `MODEL_UNAVAILABLE`, never the construction.
  const models = new WorkerModels();
  const tools = () => attempt.agentRuntime.withEngineTools(resolved.tools, 'createAgent');
  const selection: AgentSelection = {
    name: AGENT_NAME,
    config: resolved,
    executor: resolved.executor ?? lazyBuiltInAgent(resolved, tools),
    customExecutor: resolved.executor !== undefined,
    judge: lazily(() => models.judge(resolved, AGENT_NAME, attempt.agentRuntime.attempt)),
    agentContext: resolved.context,
    ...(resolved.executor === undefined ? { tools } : {}),
  };
  const { cache: _contextCache, ...shared } = attempt.agentRuntime;
  const base: AgentContext = {
    ...shared,
    select: (requested) => {
      if (requested !== undefined) throw new TestError('INVALID_ARGUMENT', 'an agent createAgent made takes no agent option: create another agent for another configuration');
      if (resolved.model === undefined && resolved.executor === undefined) {
        throw new AgentError('MODEL_UNAVAILABLE', "the agent has no model: pass one to createAgent, an AI SDK model instance such as createAgent(context, { model: gateway('openai/gpt-6-luna-fast') })");
      }
      models.preflight(resolved, AGENT_NAME);
      return selection;
    },
    reportUnservedModel: models.unservedModel,
  };

  // One cache context per key; all settle when the context is disposed of.
  const caches = keyedCaches(cacheConfig, config.projectRoot, target, recordingsOf(resolved, attempt.redact));
  if (cacheConfig.mode !== 'off') internals.closers.push(() => caches.settle(internals.settlement()));
  return keyedAgent(base, caches);
}

/**
 * The name this agent's `act` calls without a `cacheKey` record under: one
 * of its executor, models, tools, and context, so another `createAgent`
 * configured otherwise on the same app never replays its recordings, and a
 * program run again finds them. Two agents alike in all of these share them;
 * a `cacheKey` tells their calls apart. Each input is redacted first: the
 * name is written into recordings, and a hash of a secret confirms a guess.
 */
function recordingsOf(agent: ResolvedAgentConfig, redact: (text: string) => string): string {
  const model = (resolved: ResolvedAgentConfig['model']) => (resolved === undefined ? null : redact(`${resolved.provider}/${resolved.id}`));
  const executor = agent.executor === undefined ? null : redact(`${agent.executor.name}@${agent.executor.version ?? ''}`);
  const tools = Object.keys(agent.tools).toSorted().map(redact);
  const identity = [executor, model(agent.model), model(agent.judge), tools, agent.context === undefined ? null : redact(agent.context)];
  return `agent-${sha256Hex(JSON.stringify(identity)).slice(0, 16)}`;
}
