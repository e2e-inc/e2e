/**
 * `--debug` presentation of agent steps, derived entirely from the step
 * records every run already collects for the report. There is no separate
 * debug telemetry channel for agent steps: the timeline is the single account
 * of what happened.
 */

import { formatMs, table } from '@e2e-dev/core/lib/internal/debug';
import type { ResultRecord, SerialGroupRecord } from '../run/records.ts';
import type { StepRecord } from '@e2e-dev/core/lib/run/steps';
import { modelsText, stepModelLabel, stepsModelTally, stepsUsage } from './format.ts';

/**
 * Renders one aligned table of every agent step in the run, in execution
 * order, with per-phase splits summed from the step's child events. Returns
 * the empty string when the run performed no agent steps.
 */
export function agentStepTable(
  results: readonly ResultRecord[],
  serialGroups: readonly SerialGroupRecord[],
): string {
  const steps = collectAgentSteps(results, serialGroups);
  if (steps.length === 0) return '';

  const { calls, pricedCalls, costUsd } = stepsUsage([steps]);
  const models = stepsModelTally([steps]);
  const sharedModel = models.size === 1 ? modelsText(models, calls) : undefined;
  const mixedModels = models.size > 0 && sharedModel === undefined;

  const rows = steps.map((step) => [
    truncate(step.label === '' ? step.api : `${step.api} ${JSON.stringify(step.label)}`, 64),
    ...(mixedModels ? [viaLabel(step) ?? '-'] : []),
    formatMs(step.durationMs),
    formatMs(eventMs(step, 'model')),
    formatMs(eventMs(step, 'observation')),
    formatMs(eventMs(step, 'engine')),
    String(step.metrics?.modelCalls ?? step.model?.calls ?? 0),
    `${String(step.model?.inputTokens ?? 0)}/${String(step.model?.outputTokens ?? 0)}`,
    cachedShare(step),
    step.model?.estimatedCostUsd === undefined ? '-' : formatUsd(step.model.estimatedCostUsd, step.model.pricedCalls, step.model.calls),
  ]);

  const total = costUsd === undefined || !Number.isFinite(costUsd) ? '' : `, total ${formatUsd(costUsd, pricedCalls, calls)}`;

  return table(
    `[e2e debug] agent steps (execution order${sharedModel === undefined ? '' : `, model ${sharedModel}`}${total})`,
    [
      'step',
      ...(mixedModels ? ['via'] : []),
      'total',
      'model',
      'observe',
      'action',
      'calls',
      'tokens in/out',
      'cached',
      'cost',
    ],
    rows,
    '(no agent steps recorded)',
  );
}

/** The model a step reported, as the `via` column names it; undefined for a step with no model or no provenance. */
function viaLabel(step: StepRecord): string | undefined {
  return step.model === undefined ? undefined : stepModelLabel(step.model);
}

/** Agent steps from every attempt and serial member, in record order. */
function collectAgentSteps(
  results: readonly ResultRecord[],
  serialGroups: readonly SerialGroupRecord[],
): StepRecord[] {
  const steps: StepRecord[] = [];
  for (const result of results) {
    for (const attempt of result.attempts) {
      steps.push(...attempt.steps.filter((step) => step.kind === 'agent'));
    }
  }
  for (const group of serialGroups) {
    for (const attempt of group.attempts) {
      for (const member of attempt.members) {
        steps.push(...member.steps.filter((step) => step.kind === 'agent'));
      }
    }
  }
  return steps;
}

function eventMs(step: StepRecord, kind: 'model' | 'observation' | 'engine'): number {
  return step.events
    .filter((event) => event.kind === kind)
    .reduce((total, event) => total + event.durationMs, 0);
}

/**
 * The share of the step's input the provider served from its prompt cache,
 * `38% (5700)`; `-` when the provider reports no cache split.
 */
function cachedShare(step: StepRecord): string {
  const model = step.model;
  if (model?.cacheReadTokens === undefined) return '-';
  if (model.inputTokens === 0) return '0%';
  const share = Math.round((model.cacheReadTokens / model.inputTokens) * 100);
  return `${String(share)}% (${String(model.cacheReadTokens)})`;
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength - 1)}…`;
}

function formatUsd(value: number, priced: number | undefined, calls: number): string {
  const digits = value >= 0.1 ? 2 : 6;
  const trimmed = value.toFixed(digits).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  return `$${trimmed}${priced !== undefined && priced < calls ? '+' : ''}`;
}

