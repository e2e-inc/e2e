import { BLOCKABLE_CODES } from '@e2e-dev/core/lib/agent/executor';
import type { AgentErrorCode } from '@e2e-dev/core/lib/types';
import { E2EError, serializeError } from '@e2e-dev/core/lib/internal/errors';
import { canonicalDigest } from '@e2e-dev/core/lib/internal/ids';
import { isUnreached } from '../run/last-run.ts';
import { isCutSerialRetry } from '../run/retry.ts';
import type { Report1Document as Report, ReportError } from './build.ts';
import { outcome, type AttemptView } from './outcome.ts';
import { summarizeResults } from './summary.ts';

type ReportRun = Report['run'];
type ReportResult = ReportRun['results'][number];
type ReportSerialGroup = ReportRun['serialGroups'][number];

const FAILED_STATUSES = new Set<ReportResult['status']>(['failed', 'timed-out']);

export function testKey(result: ReportResult): string {
  return JSON.stringify([result.testId, result.targetId, result.agent]);
}

function foldedStatus(current: ReportResult, before: readonly ReportResult[], unreached: boolean): ReportResult['status'] {
  if (current.status !== 'passed' && !unreached) return current.status;

  const priorFailure = before.findLast((result) => FAILED_STATUSES.has(result.status));
  const wasFlaky = before.some((result) => result.status === 'flaky');

  if (current.status === 'passed') {
    return priorFailure !== undefined || wasFlaky ? 'flaky' : 'passed';
  }
  if (priorFailure !== undefined) return priorFailure.status;
  if (wasFlaky) return 'flaky';
  if (before.some((result) => result.status === 'passed')) return 'passed';
  return current.status;
}

function foldRerun(current: ReportResult, history: readonly ReportResult[]): ReportResult {
  if (history.length === 0 || current.skip?.cause === 'todo') return current;

  const before = history.toSorted((a, b) => a.repeat - b.repeat);
  const unreached = isUnreached(current);
  const status = foldedStatus(current, before, unreached);
  let serialGroupId = current.serialGroupId;
  if (serialGroupId === undefined && unreached) {
    serialGroupId = before.findLast((result) => result.serialGroupId !== undefined)?.serialGroupId;
  }
  const attempts =
    serialGroupId === undefined
      ? [...before.flatMap((result) => result.attempts), ...current.attempts].map((attempt, index) => ({ ...attempt, index }))
      : [];

  const { skip, ...row } = current;
  return {
    ...row,
    status,
    attempts,
    ...(status === 'skipped' && skip !== undefined ? { skip } : {}),
    ...(serialGroupId === undefined ? {} : { serialGroupId }),
  };
}

function attemptIds(group: ReportSerialGroup | undefined): ReadonlySet<string> {
  return new Set(group?.attempts.map((attempt) => attempt.id));
}

function viewsOf(row: ReportResult, group: ReportSerialGroup, keep: (attemptId: string) => boolean): readonly AttemptView[] {
  const kept = { ...group, attempts: group.attempts.filter((attempt) => keep(attempt.id)) };
  return outcome({ ...row, serialGroupId: group.id }, new Map([[group.id, kept]])).attempts;
}

function withLinkedStatus(row: ReportResult, prior: readonly AttemptView[]): ReportResult {
  const verdicts = prior.flatMap(({ ran, cut, status }) => (ran && !cut && (status === 'passed' || FAILED_STATUSES.has(status)) ? [status] : []));
  const last = verdicts.at(-1);
  if (last === undefined) return row;
  const recovered = last === 'passed' && verdicts.some((status) => FAILED_STATUSES.has(status));
  return foldRerun(row, [{ ...row, status: recovered ? 'flaky' : last }]);
}

function foldGroup(current: ReportSerialGroup, before: readonly ReportSerialGroup[], restored?: ReadonlySet<string>): ReportSerialGroup {
  if (before.length === 0) return current;
  const prior = before.flatMap((group) => group.attempts).filter((attempt) => !restored?.has(attempt.id));
  const unique = before.length === 1 ? prior : [...new Map(prior.map((attempt) => [attempt.id, attempt])).values()];
  const mayInterleave = unique.length < prior.length || new Set(before.map((group) => group.repeat)).size < before.length;
  const ordered = mayInterleave ? unique.toSorted((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt)) : prior;
  const attempts = [...ordered, ...current.attempts].map((attempt, index) => ({
    ...attempt,
    cutRetry: attempt.cutRetry ?? isCutSerialRetry(attempt.status, attempt.index, true),
    index,
  }));
  return { ...current, attempts };
}

function hasUnpricedStep(run: ReportRun): boolean {
  const steps = [
    ...run.results.flatMap((result) => result.attempts.flatMap((attempt) => attempt.steps)),
    ...run.serialGroups.flatMap((group) => group.attempts.flatMap((attempt) => attempt.members.flatMap((member) => member.steps))),
  ];
  return steps.some(({ model }) => model !== undefined && model.calls > 0 && model.estimatedCostUsd === undefined);
}

export function usageWithKnownGaps(run: ReportRun): ReportRun['usage'] {
  const { usage } = run;
  if (usage.modelCostStatus !== undefined || (usage.modelCalls !== undefined && usage.pricedModelCalls !== undefined)) return usage;
  return hasUnpricedStep(run) ? { ...usage, modelCostStatus: 'partial' } : usage;
}

function foldGroups(
  current: readonly ReportSerialGroup[],
  previous: ReadonlyMap<string, ReportSerialGroup>,
  absorbed: ReadonlyMap<string, Set<ReportSerialGroup>>,
): Map<string, ReportSerialGroup> {
  const histories = current.map((group) => {
    const same = previous.get(group.id);
    const before = [...(absorbed.get(group.id) ?? [])].toSorted((a, b) => a.repeat - b.repeat);
    if (same !== undefined) before.unshift(same);
    return { group, before, key: JSON.stringify([group.serialId, group.targetId, group.agent]) };
  });
  const restored = new Map<string, Set<string>>();
  for (const { group, before, key } of histories) {
    if (group.repeat === 0 || group.status === 'skipped' || before.length === 0) continue;
    const ids = restored.get(key) ?? new Set<string>();
    for (const prior of before) {
      for (const attempt of prior.attempts) ids.add(attempt.id);
    }
    restored.set(key, ids);
  }
  const groups = new Map<string, ReportSerialGroup>();
  for (const { group, before, key } of histories) {
    const folded = group.status === 'skipped'
      ? previous.get(group.id) ?? group
      : foldGroup(group, before, group.repeat === 0 ? restored.get(key) : undefined);
    groups.set(group.id, folded);
  }
  return groups;
}

export function combineReportUsage(a: ReportRun['usage'], b: ReportRun['usage'], discoveredResults: number): ReportRun['usage'] {
  const optional = (x: number | undefined, y: number | undefined): number | undefined => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  const cachedTokens = optional(a.modelCachedTokens, b.modelCachedTokens);
  const cost = optional(a.estimatedCostUsd, b.estimatedCostUsd);
  const inputs = [a, b];
  const overflowed = (cost !== undefined && !Number.isFinite(cost)) ||
    inputs.some((usage) => usage.modelCostStatus === 'overflow' || ((usage.pricedModelCalls ?? 0) > 0 && usage.estimatedCostUsd === undefined));
  const missingCounts = inputs.some((usage) => usage.modelCalls === undefined || usage.pricedModelCalls === undefined);
  const partial = inputs.some((usage) => {
    if (usage.modelCostStatus === 'partial') return true;
    if (usage.modelCalls !== undefined && usage.pricedModelCalls !== undefined) return usage.pricedModelCalls < usage.modelCalls;
    return usage.estimatedCostUsd === undefined && (usage.modelTokens > 0 || usage.maxModelCallsInStep > 0 || (usage.modelCalls ?? 0) > 0);
  });
  return {
    discoveredResults,
    maxAgentContextBytes: Math.max(a.maxAgentContextBytes, b.maxAgentContextBytes),
    maxLedgerBytes: Math.max(a.maxLedgerBytes, b.maxLedgerBytes),
    maxObservationBytes: Math.max(a.maxObservationBytes, b.maxObservationBytes),
    artifactBytes: a.artifactBytes + b.artifactBytes,
    downloads: a.downloads + b.downloads,
    events: a.events + b.events,
    modelTokens: Math.min(Number.MAX_SAFE_INTEGER, a.modelTokens + b.modelTokens),
    ...(a.modelCalls === undefined || b.modelCalls === undefined ? {} : { modelCalls: a.modelCalls + b.modelCalls }),
    ...(a.pricedModelCalls === undefined || b.pricedModelCalls === undefined ? {} : { pricedModelCalls: a.pricedModelCalls + b.pricedModelCalls }),
    ...(a.noModel === undefined || b.noModel === undefined ? {} : { noModel: a.noModel && b.noModel }),
    ...(a.strictCache === undefined || b.strictCache === undefined ? {} : { strictCache: a.strictCache && b.strictCache }),
    maxModelCallsInStep: Math.max(a.maxModelCallsInStep, b.maxModelCallsInStep),
    maxActionStepsInStep: Math.max(a.maxActionStepsInStep, b.maxActionStepsInStep),
    ...(cachedTokens === undefined ? {} : { modelCachedTokens: cachedTokens }),
    ...(cost === undefined || overflowed ? {} : { estimatedCostUsd: cost }),
    ...(missingCounts && (partial || overflowed) ? { modelCostStatus: overflowed ? 'overflow' : 'partial' } : {}),
  };
}

function rowsById<T extends { readonly id: string; readonly selected?: boolean }>(own: readonly T[], carried: readonly T[]): Map<string, T> {
  const rows = new Map(carried.map((row) => [row.id, row]));
  for (const row of own) if (row.selected !== false || !rows.has(row.id)) rows.set(row.id, row);
  return rows;
}

export function runDuration(run: ReportRun): number {
  return run.durationMs ?? Date.parse(run.finishedAt) - Date.parse(run.startedAt);
}

/**
 * The rerun folded into the run it selected from. A result the rerun has
 * under the same id is folded with it; a test the rerun left out keeps what
 * the run before said, or what the rerun carries for it when an earlier run
 * left it owed (`run.carried`), and so do the serial groups those results'
 * attempts live on. If the rerun reuses a group's id to combine repeats,
 * a test it left out keeps a separate link to its original group. Extra
 * repeats from a `--repeat-each` first pass fold into the rerun's first
 * result for that test. They stay separate when the rerun left the test
 * out or stopped before its serial group started. When later repeats run
 * again, attempts linked to those repeats move out of the first repeat, and
 * each repeat that lost or regained one takes its status from what it links.
 * A previous run from another project leaves the rerun unchanged. The
 * outcome is the rerun's unless it carries a failed result, a test it owed
 * but never ran (such as one skipped at the failure limit), or a suite hook
 * failure whose scope it did not run again (`run.carried`). Then the fold
 * fails, except that a blocked rerun stays blocked if every failure
 * is blockable and there are no run errors or carried skips for tests the
 * run still owes. A test interrupted on the first pass reached no verdict,
 * so carrying it leaves the outcome alone, and
 * the fold does not read as a pass. The first run's start time and shard
 * (or that it had none) are kept, and so is each row that run gave another
 * shard. A failure of one of those tests appears as a run error. The duration
 * and usage add up both runs. The rerun takes the previous filter records
 * and the change they judged, since the rows
 * those filters left out are the run before's too. `lastRun` may itself be a
 * fold, which is how the runner chains reruns: its rows then hold every
 * attempt so far, and they win over the rows the rerun carries. A target
 * the rerun made no attempt on, as when it left the target out, keeps the
 * run before's `appIdentity`, so a later rerun still sees that its app
 * changed. An
 * `e2e explore` run before leaves the rerun as it is. So does one that ran a
 * target against another app than the rerun did, except that the rerun drops
 * the rows it carried from that run, so a later rerun cannot fold them in.
 */
export function foldLastRun(current: Report, lastRun: Report): Report {
  if (lastRun.run.project.id !== current.run.project.id || lastRun.run.explore !== undefined) return current;
  const lastIdentities = new Map(lastRun.run.targets.map((target) => [target.id, target.appIdentity]));
  const attempted = new Set([...current.run.results, ...current.run.serialGroups].filter((unit) => unit.attempts.length > 0).map((unit) => unit.targetId));
  const changedApp = current.run.targets.some((target) => {
    const before = lastIdentities.get(target.id);
    return attempted.has(target.id) && before !== undefined && before !== target.appIdentity;
  });
  if (changedApp) {
    const { carried: _otherApp, ...run } = current.run;
    return { ...current, run };
  }
  const carried = current.run.carried;
  const carriedById = new Map((carried?.results ?? []).map((result) => [result.id, result]));
  const currentById = new Map(current.run.results.map((result) => [result.id, result]));
  const otherShardKeys = new Set(lastRun.run.results.filter((row) => row.skip?.otherShard === true).map(testKey));
  const belongsToOtherShard = (row: ReportResult) => otherShardKeys.has(testKey(row));
  const beforeById = rowsById(lastRun.run.results, (lastRun.run.carried?.results ?? []).filter((row) => !belongsToOtherShard(row)));
  const leftovers = new Map<string, ReportResult[]>();
  for (const result of beforeById.values()) {
    if (currentById.has(result.id)) continue;
    const key = testKey(result);
    leftovers.set(key, [...(leftovers.get(key) ?? []), result]);
  }
  const firstOfKey = new Map<string, string>();
  for (const result of current.run.results.toSorted((a, b) => a.repeat - b.repeat)) {
    if (!firstOfKey.has(testKey(result))) firstOfKey.set(testKey(result), result.id);
  }

  const rows: ReportResult[] = [];
  const otherShardFailures: ReportError[] = [];
  const otherShardGroupIds = new Set(
    [...(lastRun.run.carried?.results ?? []), ...carriedById.values()]
      .filter(belongsToOtherShard)
      .map((row) => row.serialGroupId),
  );
  const currentGroups = new Map(current.run.serialGroups.map((group) => [group.id, group]));
  const beforeGroups = rowsById(lastRun.run.serialGroups, lastRun.run.carried?.serialGroups ?? []);
  const absorbed = new Map<string, Set<ReportSerialGroup>>();
  const absorbGroups = (id: string, history: readonly ReportResult[]) => {
    const groups = absorbed.get(id) ?? new Set<ReportSerialGroup>();
    for (const row of history) {
      if (row.serialGroupId === undefined || row.serialGroupId === id) continue;
      const group = beforeGroups.get(row.serialGroupId);
      if (group !== undefined) groups.add(group);
    }
    if (groups.size > 0) absorbed.set(id, groups);
  };

  for (const result of current.run.results) {
    const previous = beforeById.get(result.id);
    if (belongsToOtherShard(result)) {
      if (result.serialGroupId !== undefined) otherShardGroupIds.add(result.serialGroupId);
      if (previous?.skip?.otherShard === true) rows.push(previous);
      if (result.selected !== false && FAILED_STATUSES.has(result.status)) {
        otherShardFailures.push(otherShardFailure(result, currentGroups));
      }
      continue;
    }
    if (result.selected === false) {
      const held = previous !== undefined && previous.selected !== false ? previous : undefined;
      rows.push(held ?? carriedById.get(result.id) ?? previous ?? result);
      continue;
    }
    const group = result.serialGroupId === undefined ? undefined : currentGroups.get(result.serialGroupId);
    if (group?.status === 'skipped') {
      const { serialGroupId: _unstarted, ...unlinked } = result;
      const skipped = beforeGroups.has(group.id) ? unlinked : result;
      rows.push(previous !== undefined && previous.selected !== false ? previous : skipped);
      continue;
    }
    const key = testKey(result);
    const extra = firstOfKey.get(key) === result.id ? (leftovers.get(key) ?? []) : [];
    if (result.serialGroupId === undefined && isUnreached(result) && extra.some((row) => row.serialGroupId !== undefined)) {
      rows.push(foldRerun(result, previous === undefined ? [] : [previous]));
      continue;
    }
    if (extra.length > 0) leftovers.delete(key);
    const history = previous === undefined ? extra : [previous, ...extra];
    if (group !== undefined) absorbGroups(group.id, history);
    rows.push(foldRerun(result, history));
  }
  for (const extra of leftovers.values()) rows.push(...extra);

  const foldedGroups = foldGroups(current.run.serialGroups, beforeGroups, absorbed);
  const rearranged = new Set(
    [...foldedGroups.values()].flatMap(({ id, attempts }) => {
      const appended = [...(beforeGroups.get(id)?.attempts ?? []), ...(currentGroups.get(id)?.attempts ?? [])];
      return attempts.length === appended.length && attempts.every((attempt, index) => attempt.id === appended[index]?.id) ? [] : [id];
    }),
  );
  const retainedGroups = new Map<string, ReportSerialGroup>();
  const results = rows.map((row): ReportResult => {
    const id = row.serialGroupId;
    const folded = id === undefined ? undefined : foldedGroups.get(id);
    const before = beforeById.get(row.id);
    if (id === undefined || folded === undefined || (before?.serialGroupId === id && !rearranged.has(id))) return row;
    const ran = currentById.get(row.id);
    if (ran?.serialGroupId === id) {
      const source = before?.serialGroupId === undefined ? undefined : beforeGroups.get(before.serialGroupId);
      const ranIds = attemptIds(currentGroups.get(id));
      const foldedIds = attemptIds(folded);
      const sourceIds = attemptIds(source);
      const prior = viewsOf(row, folded, (attempt) => !ranIds.has(attempt));
      const lost = source === undefined ? [] : viewsOf(row, source, (attempt) => !foldedIds.has(attempt));
      if (row.status !== ran.status && lost.some((view) => view.ran && FAILED_STATUSES.has(view.status))) return withLinkedStatus(ran, prior);
      const gained = viewsOf(row, folded, (attempt) => !ranIds.has(attempt) && !sourceIds.has(attempt)).length > 0;
      const reconcile = gained && row.repeat > 0 && ran.selected !== false && (row.status === 'passed' || isUnreached(row));
      return reconcile ? withLinkedStatus(row, prior) : row;
    }
    const previous = beforeGroups.get(id);
    if (previous === undefined || !rearranged.has(id)) return row;
    const retained = retainedGroups.get(id) ?? { ...previous, id: canonicalDigest({ runId: lastRun.run.id, groupId: id }) };
    retainedGroups.set(id, retained);
    return { ...row, serialGroupId: retained.id };
  });
  const referencedGroups = new Set(results.map((result) => result.serialGroupId));
  const absorbedGroups = new Set([...absorbed.values()].flatMap((groups) => [...groups]));
  const carriedGroups = (carried?.serialGroups ?? []).filter((group) => !currentGroups.has(group.id) && !beforeGroups.has(group.id));
  const serialGroups = [
    ...[...beforeGroups.values()].filter((group) => !currentGroups.has(group.id) && (!absorbedGroups.has(group) || referencedGroups.has(group.id))),
    ...carriedGroups,
    ...retainedGroups.values(),
    ...[...foldedGroups.values()].filter((group) => currentGroups.get(group.id)?.status !== 'skipped' || referencedGroups.has(group.id)),
  ].filter((group) => !otherShardGroupIds.has(group.id) || referencedGroups.has(group.id));

  const carriedGroupMap = new Map((carried?.serialGroups ?? []).map((group) => [group.id, group]));
  for (const row of carriedById.values()) {
    if (belongsToOtherShard(row) && FAILED_STATUSES.has(row.status)) {
      otherShardFailures.push(otherShardFailure(row, carriedGroupMap));
    }
  }
  const errors = [...current.run.errors, ...(carried?.errors ?? []), ...otherShardFailures];
  const summary = summarizeResults(results, serialGroups);
  const status = foldedRunStatus(current.run, results, serialGroups, errors.length > 0, summary.failed > 0, [...carriedById.values()]);
  const { shard: _rerunShard, merge: _rerunMerge, systemLoad: _rerunSystemLoad, ...currentRun } = current.run;
  const targets = current.run.targets.map((target) => ({ ...target, appIdentity: lastIdentities.get(target.id) ?? target.appIdentity }));
  const loads = [current.run.systemLoad, lastRun.run.systemLoad];
  const systemLoad = loads.find((load) => load?.warning !== undefined) ?? current.run.systemLoad ?? lastRun.run.systemLoad;
  return {
    ...current,
    run: {
      ...currentRun,
      status,
      exitCode: status === 'failed' && current.run.exitCode === 0 ? 1 : current.run.exitCode,
      targets,
      startedAt: lastRun.run.startedAt,
      durationMs: runDuration(lastRun.run) + runDuration(current.run),
      serialGroups,
      results,
      errors,
      summary,
      usage: combineReportUsage(usageWithKnownGaps(lastRun.run), usageWithKnownGaps(current.run), results.length),
      filters: lastRun.run.filters,
      changes: lastRun.run.changes,
      ...(lastRun.run.merge === undefined ? {} : { merge: lastRun.run.merge }),
      ...(lastRun.run.shard === undefined ? {} : { shard: lastRun.run.shard }),
      ...(systemLoad === undefined ? {} : { systemLoad }),
    },
  };
}

function foldedRunStatus(run: ReportRun, results: readonly ReportResult[], serialGroups: readonly ReportSerialGroup[], hasErrors: boolean, hasFailed: boolean, carriedRows: readonly ReportResult[]): ReportRun['status'] {
  if (run.status === 'passed') return hasErrors || hasFailed || carriedRows.some((row) => row.status !== 'interrupted') ? 'failed' : 'passed';
  if (run.status !== 'blocked') return run.status;
  const groups = new Map(serialGroups.map((group) => [group.id, group]));
  const hasNonBlockableFailure = results.some((row) => {
    if (row.selected === false || !FAILED_STATUSES.has(row.status)) return false;
    const code = outcome(row, groups).verdict.error?.code;
    return code === undefined || !BLOCKABLE_CODES.has(code as AgentErrorCode);
  });
  const hasUndeliveredSkip = run.carried?.results.some((row) => row.status === 'skipped' && isUnreached(row)) === true;
  return hasErrors || hasNonBlockableFailure || hasUndeliveredSkip ? 'failed' : 'blocked';
}

function otherShardFailure(result: ReportResult, groups: ReadonlyMap<string, ReportSerialGroup>): ReportError {
  const error = outcome(result, groups).verdict.error;
  const detail = error === undefined ? result.status : error.message;
  const name = result.titlePath.join(' › ');
  const fields = serializeError(
    new E2EError(error?.category ?? 'test', error?.code ?? 'ERROR', `Rerun test assigned to another shard (${name}, repeat ${result.repeat + 1}): ${detail}`),
    { phase: 'report' },
  );
  return { category: fields.category, code: fields.code, message: fields.message, retryable: fields.retryable, phase: fields.phase, source: error?.source };
}
