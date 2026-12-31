import { writeScreenshot } from '../run/artifacts.ts';
import { ActionDispatcher, type ActionDispatcherOptions, type ProjectToolCall } from './action-dispatcher.ts';
import { ActionHooks, type ActionHookOptions } from './action-hooks.ts';
import type { ExecutorBudgets, StepExecutorContext } from './executor.ts';
import type { AgentContext } from './invocation.ts';
import { tokenUpperBound } from './model/adapter.ts';
import { realmSlot } from '../internal/realm-slot.ts';
import { ObservationFeed, type ObservationFeedOptions } from './observation-feed.ts';
import { OperationQueue } from '../internal/operation-queue.ts';
import { ranItself } from './step-recording.ts';
import { StepAccounting, type StepAccountingOptions } from './step-accounting.ts';

type StepExecutionOptions = {
  readonly accounting: StepAccountingOptions;
  readonly observation: Omit<ObservationFeedOptions, 'instructionBytes'>;
  readonly actions: ActionDispatcherOptions;
  readonly hooks?: ActionHookOptions;
};

export type StepExecutionBindings = Pick<StepExecutorContext, 'budgets' | 'observe' | 'actions' | 'attachScreenshot'>;

type ToolRunner = <T>(call: ProjectToolCall, body: () => Promise<T>) => Promise<T>;

const toolRunners = realmSlot<ToolRunner>('e2e.tool-runner.v2');

export function runProjectTool<T>(budgets: Pick<ExecutorBudgets, 'runTool'>, call: ProjectToolCall, body: () => Promise<T>): Promise<T> {
  const runTool = toolRunners.get(budgets);
  return runTool === undefined ? budgets.runTool({ name: call.name, mutates: call.mutates }, body) : runTool(call, body);
}

export const toolGaps = realmSlot<(name: string) => void>('e2e.tool-gap.v1');

export type StepExecution = {
  accounting: StepAccounting;
  feed: ObservationFeed;
  bindings: StepExecutionBindings;
  hooks: ActionHooks;
};

export function createStepExecution(runtime: AgentContext, options: StepExecutionOptions): StepExecution {
  const accounting = new StepAccounting(runtime, options.accounting);
  const queue = new OperationQueue();
  const feed = new ObservationFeed(runtime, accounting, queue, {
    ...options.observation,
    instructionBytes:
      tokenUpperBound(options.actions.instruction) +
      (options.actions.params === undefined ? 0 : tokenUpperBound(JSON.stringify(options.actions.params))),
  });
  const hooks = new ActionHooks(accounting, options.hooks ?? {});
  const dispatcher = new ActionDispatcher(runtime, accounting, feed, queue, hooks, options.actions);
  const bindings: StepExecutionBindings = {
    budgets: {
      maxActions: accounting.maxActions,
      maxModelCalls: accounting.maxModelCalls,
      actionsUsed: () => accounting.metrics.actionSteps,
      remainingMs: () => accounting.remainingMs(),
      recordModelCall: (usage) => accounting.recordModelCall(usage),
      runTool: ({ name, mutates }, body) => dispatcher.runTool({ name, mutates }, body),
    },
    observe: async (observeOptions) => {
      const seen = await feed.observe(observeOptions);
      options.actions.recording?.().observed();
      return seen;
    },
    actions: dispatcher.actions,
    attachScreenshot: async (pixels, label) => {
      const name = await writeScreenshot(runtime.artifacts.dir, label, pixels.data);
      const id = runtime.artifacts.register('screenshot', name);
      runtime.steps.attachArtifact(id);
      return id;
    },
  };
  toolRunners.set(bindings.budgets, (call, body) => dispatcher.runTool(call, body));
  toolGaps.set(bindings.budgets, (name) => options.actions.recording?.().refuse(ranItself(name)));
  return { accounting, feed, bindings, hooks };
}
