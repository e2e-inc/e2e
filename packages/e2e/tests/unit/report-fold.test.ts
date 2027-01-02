import { describe, expect, it } from 'vitest';
import type { ReportSystemLoad } from '../../src/report/build.ts';
import { foldLastRun } from '../../src/report/fold.ts';
import { renderMarkdownReport } from '../../src/report/markdown.ts';
import { reportAttempt, reportDocument, reportError, reportResult, reportStep, reportTarget } from '../helpers/report.ts';
import { sampleReport } from '../helpers/sample-report.ts';

const quiet: ReportSystemLoad = { workers: 2, cpus: 4, samples: 3, saturatedPercent: 0, peakCpuPercent: 30, peakEventLoopDelayMs: 5 };

function warned(warning: string): ReportSystemLoad {
  return { ...quiet, saturatedPercent: 80, peakCpuPercent: 100, warning };
}

function pass(id: string, systemLoad?: ReportSystemLoad) {
  return reportDocument({ id, ...(systemLoad === undefined ? {} : { systemLoad }) });
}

describe('foldLastRun model usage', () => {
  it('keeps a known partial estimate through older history without guessing the missing call counts', () => {
    const current = pass('current');
    Object.assign(current.run.usage, { modelCalls: 2, pricedModelCalls: 1, estimatedCostUsd: 0.25 });
    const older = pass('older');
    older.run.usage.estimatedCostUsd = 0.5;
    for (const mixed of [foldLastRun(current, older), foldLastRun(older, current)]) {
      expect(mixed.run.usage).toMatchObject({ estimatedCostUsd: 0.75, modelCostStatus: 'partial' });
      expect(mixed.run.usage.modelCalls).toBeUndefined();
      expect(mixed.run.usage.pricedModelCalls).toBeUndefined();
      expect(renderMarkdownReport(mixed)).toContain('$0.75 (partial)');
      expect(renderMarkdownReport(foldLastRun(pass('later'), mixed))).toContain('$0.75 (partial)');
    }
    expect(renderMarkdownReport(foldLastRun(current, current))).toContain('$0.50 (partial, 2 unpriced)');
    expect(foldLastRun(older, older).run.usage).not.toHaveProperty('modelCostStatus');
  });

  it('keeps an earlier pricing gap when the first estimate comes from a later run', () => {
    const filter = pass('filter');
    Object.assign(filter.run.usage, { modelCalls: 1, pricedModelCalls: 0 });
    const mixed = foldLastRun(filter, pass('older'));
    expect(renderMarkdownReport(mixed)).toContain('cost unavailable');
    const priced = pass('priced');
    Object.assign(priced.run.usage, { modelCalls: 1, pricedModelCalls: 1, estimatedCostUsd: 0.25 });
    expect(renderMarkdownReport(foldLastRun(priced, mixed))).toContain('$0.25 (partial)');
    expect(foldLastRun(priced, pass('older')).run.usage).not.toHaveProperty('modelCostStatus');

    for (const activity of [{ modelTokens: 120 }, { maxModelCallsInStep: 1 }]) {
      const older = pass('older');
      Object.assign(older.run.usage, activity);
      for (const history of [foldLastRun(priced, older), foldLastRun(older, priced)]) {
        expect(history.run.usage.modelCalls).toBeUndefined();
        expect(renderMarkdownReport(history)).toContain('$0.25 (partial)');
        expect(renderMarkdownReport(foldLastRun(priced, history))).toContain('$0.50 (partial)');
      }
      older.run.usage.estimatedCostUsd = 0;
      expect(foldLastRun(priced, older).run.usage).not.toHaveProperty('modelCostStatus');
    }
  });

  it('finds the unpriced step of an older run that has a total estimate', () => {
    const model = { provider: 'p', model: 'm', endpoint: 'e', adapterVersion: '1', policyVersion: '1', calls: 1, tokenAccounting: 'provider' as const, peakTokensPerCall: 100, inputTokens: 100, outputTokens: 0 };
    const steps = [reportStep({ kind: 'agent', model: { ...model, estimatedCostUsd: 0.25 } }), reportStep({ kind: 'agent', model })];
    const older = reportDocument({ id: 'older', results: [reportResult({ attempts: [reportAttempt({ steps })] })] });
    Object.assign(older.run.usage, { modelTokens: 200, estimatedCostUsd: 0.25 });
    const current = pass('current');
    Object.assign(current.run.usage, { modelCalls: 1, pricedModelCalls: 1, estimatedCostUsd: 0.5 });
    expect(renderMarkdownReport(foldLastRun(current, older))).toContain('$0.75 (partial)');
  });

  it('claims no call count or cached share when a filter call is missing from the steps', () => {
    const model = { provider: 'p', model: 'm', endpoint: 'e', adapterVersion: '1', policyVersion: '1', calls: 1, tokenAccounting: 'provider' as const, peakTokensPerCall: 100, inputTokens: 100, outputTokens: 0, cacheReadTokens: 100, estimatedCostUsd: 0.5 };
    const rerun = reportDocument({ id: 'rerun', results: [reportResult({ attempts: [reportAttempt({ steps: [reportStep({ kind: 'agent', model })] })] })] });
    Object.assign(rerun.run.usage, { modelTokens: 100, modelCachedTokens: 100, estimatedCostUsd: 0.5 });
    const filtered = pass('filtered');
    Object.assign(filtered.run.usage, { modelCalls: 1, pricedModelCalls: 1, modelTokens: 900, estimatedCostUsd: 0.25 });
    const body = renderMarkdownReport(foldLastRun(rerun, filtered));
    expect(body).toContain('1.0k tokens · $0.75');
    expect(body).not.toContain('1 model call');
  });

  it('does not restore an overflowed cost after folding in an older report and another price', () => {
    const large = pass('large');
    Object.assign(large.run.usage, { modelCalls: 1, pricedModelCalls: 1, estimatedCostUsd: Number.MAX_VALUE });
    const overflow = foldLastRun(large, large);
    const mixed = foldLastRun(pass('older'), overflow);
    const next = foldLastRun(large, mixed);
    expect(next.run.usage).not.toHaveProperty('estimatedCostUsd');
    expect(renderMarkdownReport(next)).toContain('cost unavailable');
  });

  it('counts both runs without extending the model prohibition to a prior live run', () => {
    const first = pass('first');
    const second = pass('second');
    Object.assign(first.run.usage, { modelCalls: 3, pricedModelCalls: 1, estimatedCostUsd: 0.5, noModel: false, strictCache: true });
    Object.assign(second.run.usage, { modelCalls: 0, pricedModelCalls: 0, noModel: true, strictCache: true });
    expect(foldLastRun(second, first).run.usage).toMatchObject({
      modelCalls: 3, pricedModelCalls: 1, estimatedCostUsd: 0.5, noModel: false, strictCache: true,
    });
    const legacy = foldLastRun(second, pass('older')).run.usage;
    expect(legacy.modelCalls).toBeUndefined();
    expect(legacy.noModel).toBeUndefined();
  });
});

describe('foldLastRun system load', () => {
  it("keeps the first pass's warning when the rerun ran quiet", () => {
    const first = warned('first pass ran hot');
    expect(foldLastRun(pass('rerun', quiet), pass('first', first)).run.systemLoad).toEqual(first);
  });

  it("takes the rerun's warning over an earlier one", () => {
    const rerun = warned('rerun ran hot');
    expect(foldLastRun(pass('rerun', rerun), pass('first', warned('first pass ran hot'))).run.systemLoad).toEqual(rerun);
  });

  it("keeps the rerun's quiet load, or the first pass's when the rerun has none", () => {
    expect(foldLastRun(pass('rerun', quiet), pass('first', { ...quiet, samples: 9 })).run.systemLoad).toEqual(quiet);
    expect(foldLastRun(pass('rerun'), pass('first', quiet)).run.systemLoad).toEqual(quiet);
    expect(foldLastRun(pass('rerun'), pass('first')).run).not.toHaveProperty('systemLoad');
  });
});

describe('foldLastRun status', () => {
  const budget = reportError({ code: 'STEP_BUDGET_EXHAUSTED', message: 'no model calls left' });
  const blocked = reportResult({
    id: 'b',
    testId: 'b',
    status: 'failed',
    attempts: [reportAttempt({ status: 'failed', error: budget })],
  });

  it.each([
    { error: reportError({ code: 'ASSERTION_FAILED' }), expected: 'failed' },
    { error: budget, expected: 'blocked' },
  ] as const)('folds a blocked rerun with a carried $error.code as $expected', ({ error, expected }) => {
    const carried = reportResult({
      id: 'a',
      testId: 'a',
      status: 'failed',
      attempts: [reportAttempt({ status: 'failed', error })],
    });
    const retried = reportResult({ id: 'b', testId: 'b', status: 'failed', attempts: [reportAttempt({ status: 'failed', error: reportError() })] });
    const previous = reportDocument({ status: 'failed', exitCode: 1, results: [carried, retried] });
    const rerun = reportDocument({
      id: 'run-2',
      status: 'blocked',
      exitCode: 1,
      results: [
        reportResult({ id: 'a', testId: 'a', selected: false, status: 'skipped', skip: { cause: 'filtered', reason: 'not selected' }, attempts: [] }),
        blocked,
      ],
      carried: { results: [carried], serialGroups: [], errors: [] },
    });
    expect(foldLastRun(rerun, previous).run).toMatchObject({ status: expected, exitCode: 1, summary: { failed: 2 } });
  });

  it('fails a budget-blocked rerun that filters out a test skipped by --max-failures', () => {
    const failed = reportResult({ id: 'b', testId: 'b', status: 'failed', attempts: [reportAttempt({ status: 'failed', error: reportError() })] });
    const skipped = reportResult({
      id: 'a',
      testId: 'a',
      status: 'skipped',
      skip: { cause: 'failure-limit', reason: 'run stopped after 1 failure (--max-failures 1)' },
      attempts: [],
    });
    const previous = reportDocument({ status: 'failed', exitCode: 1, results: [failed, skipped] });
    const rerun = reportDocument({
      id: 'run-2',
      status: 'blocked',
      exitCode: 1,
      results: [blocked, { ...skipped, selected: false, skip: { cause: 'filtered', reason: 'not selected' } }],
      carried: { results: [skipped], serialGroups: [], errors: [] },
    });
    expect(foldLastRun(rerun, previous).run).toMatchObject({ status: 'failed', exitCode: 1, summary: { failed: 1, skipped: 1 } });
  });

  it('fails a blocked rerun with a carried suite hook error', () => {
    const error = reportError({ phase: 'afterAll' });
    const previous = reportDocument({ status: 'failed', exitCode: 1, results: [blocked], errors: [error] });
    const rerun = reportDocument({
      id: 'run-2',
      status: 'blocked',
      exitCode: 1,
      results: [blocked],
      carried: { results: [], serialGroups: [], errors: [error] },
    });
    expect(foldLastRun(rerun, previous).run).toMatchObject({ status: 'failed', exitCode: 1, errors: [error] });
  });

  it('keeps a blocked rerun blocked when only a test it ran itself exhausted its step budget', () => {
    const previous = reportDocument({ id: 'run-1', status: 'blocked', exitCode: 1, results: [blocked] });
    const rerun = reportDocument({ id: 'run-2', status: 'blocked', exitCode: 1, results: [blocked] });
    expect(foldLastRun(rerun, previous).run.status).toBe('blocked');
  });
});

describe('foldLastRun app identities', () => {
  const app = 'https://shop.test/';
  const preview = 'https://preview.shop.test/';

  function run(id: string, status: 'passed' | 'failed', appIdentity: string) {
    return reportDocument({
      id,
      status,
      exitCode: status === 'passed' ? 0 : 1,
      targets: [reportTarget({ appIdentity })],
      results: [reportResult({ status, attempts: [reportAttempt({ status })] })],
    });
  }

  it('folds a rerun of the same app', () => {
    const folded = foldLastRun(run('rerun', 'passed', app), run('first', 'failed', app));
    expect(folded.run.results.map((result) => result.status)).toEqual(['flaky']);
  });

  it('keeps the history and app of a target the rerun left out, until a rerun runs its new app', () => {
    const target = (id: string, appIdentity: string) => reportTarget({ id, appIdentity });
    const row = (targetId: string, status: 'passed' | 'failed') =>
      reportResult({ id: targetId, testId: targetId, targetId, status, attempts: [reportAttempt({ id: `${targetId}-${status}`, status })] });
    const leftOut = (targetId: string) =>
      reportResult({ id: targetId, testId: targetId, targetId, selected: false, status: 'skipped', skip: { cause: 'filtered', reason: 'not selected' }, attempts: [] });
    const first = reportDocument({
      id: 'first',
      status: 'failed',
      exitCode: 1,
      targets: [target('web', app), target('admin', app)],
      results: [row('web', 'failed'), row('admin', 'failed')],
    });
    const targets = [target('web', app), target('admin', preview)];
    const second = foldLastRun(
      reportDocument({
        id: 'second',
        targets,
        results: [row('web', 'passed'), leftOut('admin')],
        carried: { results: [row('admin', 'failed')], serialGroups: [], errors: [] },
      }),
      first,
    );
    expect(second.run.results.map((result) => [result.targetId, result.status])).toEqual([['web', 'flaky'], ['admin', 'failed']]);
    expect(second.run.targets.map((entry) => entry.appIdentity)).toEqual([app, app]);

    const third = reportDocument({ id: 'third', targets, results: [leftOut('web'), row('admin', 'passed')] });
    expect(foldLastRun(third, second)).toEqual(third);
  });

  it('leaves a rerun against another app unfolded', () => {
    const rerun = run('rerun', 'passed', preview);
    expect(foldLastRun(rerun, run('first', 'failed', app))).toEqual(rerun);
  });

  it('never folds the failures another app left into a later rerun of the new app', () => {
    const row = (id: string, status: 'passed' | 'failed') =>
      reportResult({ id, testId: id, titlePath: ['suite', id], status, attempts: [reportAttempt({ id: `${id}-${status}`, status })] });
    const failed = { status: 'failed', exitCode: 1 } as const;
    const first = reportDocument({ id: 'first', ...failed, targets: [reportTarget({ appIdentity: app })], results: [row('x', 'failed'), row('y', 'failed')] });
    const second = foldLastRun(
      reportDocument({
        id: 'second',
        targets: [reportTarget({ appIdentity: preview })],
        results: [row('x', 'passed')],
        carried: { results: [row('y', 'failed')], serialGroups: [], errors: [] },
      }),
      first,
    );
    const third = foldLastRun(
      reportDocument({ id: 'third', targets: [reportTarget({ appIdentity: preview })], results: [row('y', 'passed')] }),
      second,
    );
    const y = third.run.results.find((result) => result.id === 'y');
    expect(second.run).not.toHaveProperty('carried');
    expect(y?.status).toBe('passed');
    expect(y?.attempts.map((attempt) => attempt.id)).toEqual(['y-passed']);
  });
});

describe('foldLastRun serial groups', () => {
  const sample = sampleReport().run.serialGroups[0]!;
  const attempt = (id: string, second: number) => ({ ...sample.attempts[0]!, id, startedAt: `2026-01-01T00:00:0${second}.000Z` });
  const row = (repeat: number) => reportResult({ id: `row-${repeat}`, repeat, serialGroupId: `group-${repeat}`, attempts: [] });

  it.each(['group-0', 'moved', 'reused'])('keeps the original failure when an interrupt skips serial group %s before its first attempt', (id) => {
    const member = sample.attempts[0]!.members[0]!;
    const original = { ...row(0), testId: member.testId };
    const error = reportError({ message: 'original failure' });
    const failed = { ...attempt('failed', 0), status: 'failed' as const, error, members: [{ ...member, status: 'failed' as const, error }] };
    const group = { ...sample, id: 'group-0', status: 'failed' as const, attempts: [failed] };
    const priorGate = reportResult({ id: 'gate', testId: 'gate', status: 'failed', serialGroupId: 'reused', attempts: [] });
    const gateAttempt = { ...failed, id: 'gate-attempt', members: [{ ...failed.members[0]!, id: 'gate-member', testId: 'gate' }] };
    const reused = { ...group, id: 'reused', serialId: 'outer', memberTestIds: ['gate'], attempts: [gateAttempt] };
    const previous = reportDocument({
      results: [{ ...original, status: 'failed' }, ...(id === 'reused' ? [priorGate] : [])],
      serialGroups: id === 'reused' ? [group, reused] : [group],
    });
    const rerun = reportDocument({
      results: [
        { ...original, status: 'skipped', serialGroupId: id, skip: { cause: 'serial-predecessor-failed', reason: 'not reached' } },
        ...(id === 'reused' ? [reportResult({ id: 'gate', testId: 'gate' })] : []),
      ],
      serialGroups: [{ ...sample, id, serialId: id === 'reused' ? 'outer' : sample.serialId, status: 'skipped', skip: { cause: 'infrastructure-unavailable', reason: 'interrupted' }, attempts: [] }],
    });
    const { run } = foldLastRun(rerun, previous);
    expect(run.results[0]).toMatchObject({ status: 'failed', serialGroupId: 'group-0' });
    expect(run.serialGroups).toEqual([group]);
  });

  it('keeps the earlier row of a report without selection flags when the rerun skips its serial group', () => {
    const { selected: _selected, ...older } = { ...row(0), status: 'failed' as const };
    const group = { ...sample, id: 'group-0', status: 'failed' as const };
    const skipped = { ...sample, id: 'group-0', status: 'skipped' as const, attempts: [] };
    const rerun = reportDocument({ results: [{ ...row(0), status: 'skipped' }], serialGroups: [skipped] });
    const { run } = foldLastRun(rerun, reportDocument({ results: [older as ReturnType<typeof row>], serialGroups: [group] }));
    expect(run.results[0]?.status).toBe('failed');
  });

  it.each(['passed', 'skipped'] as const)('shows a later repeat as flaky when its restored attempts recovered and the rerun has it %s', (status) => {
    const member = sample.attempts[0]!.members[0]!;
    const tried = (id: string, second: number, result: typeof status | 'failed') => ({ ...attempt(id, second), members: [{ ...member, status: result }] });
    const group = (repeat: number, ...attempts: typeof sample.attempts) => ({ ...sample, id: `group-${repeat}`, repeat, attempts });
    const selected = (repeat: number) => ({ ...row(repeat), testId: member.testId });
    const previous = reportDocument({
      results: [selected(0), reportResult({ id: 'sibling', testId: 'sibling', serialGroupId: 'group-1', attempts: [] })],
      serialGroups: [group(0, attempt('first', 0)), group(1, tried('failed', 1, 'failed'), tried('recovered', 2, 'passed'))],
    });
    const skip = { cause: 'serial-predecessor-failed', reason: 'not reached' } as const;
    const rerun = reportDocument({
      results: [selected(0), { ...selected(1), status, ...(status === 'skipped' ? { skip } : {}) }],
      serialGroups: [group(0, attempt('third', 3)), group(1, { ...attempt('last', 4), members: [{ ...member, status, ...(status === 'skipped' ? { skip } : {}) }] })],
    });
    expect(foldLastRun(rerun, previous).run.results[1]?.status).toBe('flaky');
  });

  it.each(['passed', 'skipped'] as const)('keeps a failure on the first repeat when an interrupt skips the second one before its first attempt and the first is %s', (status) => {
    const member = sample.attempts[0]!.members[0]!;
    const skip = { cause: 'infrastructure-unavailable', reason: 'interrupted' } as const;
    const tried = (id: string, second: number, result: 'passed' | 'failed') => ({ ...attempt(id, second), status: result, members: [{ ...member, id: `${id}-member`, status: result }] });
    const group = (repeat: number, ...attempts: typeof sample.attempts) => ({ ...sample, id: `group-${repeat}`, repeat, attempts });
    const selected = (repeat: number) => ({ ...row(repeat), testId: member.testId });
    const failed = tried('failed', 1, 'failed');
    const previous = reportDocument({
      results: [{ ...selected(0), status: 'flaky' }, reportResult({ id: 'sibling', testId: 'sibling', serialGroupId: 'group-1', attempts: [] })],
      serialGroups: [group(0, tried('first', 0, 'passed'), failed, tried('again', 2, 'passed')), group(1, failed)],
    });
    const rerun = reportDocument({
      results: [{ ...selected(0), status, ...(status === 'skipped' ? { skip } : {}) }, { ...selected(1), status: 'skipped', skip }],
      serialGroups: [status === 'skipped' ? { ...group(0), status, skip } : group(0, tried('last', 3, 'passed')), { ...group(1), status: 'skipped', skip }],
    });
    const { run } = foldLastRun(rerun, previous);
    const linked = run.results.slice(0, 2).map((result) => [result.status, run.serialGroups.find(({ id }) => id === result.serialGroupId)?.attempts.some(({ id }) => id === 'failed')]);
    expect(linked).toEqual([['flaky', true], ['skipped', undefined]]);
  });

  it('keeps the first repeat flaky for a failure from outside the group when only a pass moves back to the second repeat', () => {
    const member = sample.attempts[0]!.members[0]!;
    const tried = (id: string, second: number) => ({ ...attempt(id, second), members: [{ ...member, id: `${id}-member` }] });
    const group = (repeat: number, ...attempts: typeof sample.attempts) => ({ ...sample, id: `group-${repeat}`, repeat, attempts });
    const selected = (repeat: number) => ({ ...row(repeat), testId: member.testId });
    const second = tried('second', 1);
    const previous = reportDocument({
      results: [{ ...selected(0), status: 'flaky' }, reportResult({ id: 'sibling', testId: 'sibling', serialGroupId: 'group-1', attempts: [] })],
      serialGroups: [group(0, tried('first', 0), second, tried('again', 2)), group(1, second)],
    });
    const rerun = reportDocument({ results: [selected(0), selected(1)], serialGroups: [group(0, tried('third', 3)), group(1, tried('last', 4))] });
    expect(foldLastRun(rerun, previous).run.results.slice(0, 2).map((result) => result.status)).toEqual(['flaky', 'passed']);
  });

  it('keeps an interrupted first attempt from an older report distinct from a cut retry when renumbering repeats', () => {
    const interrupted = { ...attempt('old', 1), index: 0, status: 'interrupted' as const };
    const previous = reportDocument({
      results: [row(0), row(1)],
      serialGroups: [
        { ...sample, id: 'group-0', repeat: 0, attempts: [attempt('initial', 0)] },
        { ...sample, id: 'group-1', repeat: 1, attempts: [interrupted] },
      ],
    });
    const rerun = reportDocument({ results: [row(0)], serialGroups: [{ ...sample, id: 'group-0', attempts: [attempt('rerun', 3)] }] });
    const [folded] = foldLastRun(rerun, previous).run.serialGroups;
    expect(folded?.attempts[1]).toMatchObject({ id: 'old', index: 1, cutRetry: false });
  });

  it.each([
    {
      title: 'keeps the attempts of parallel repeats together',
      repeats: [[attempt('a', 0), attempt('a-retry', 5)], [attempt('b', 1), attempt('b-retry', 6)]],
      expected: ['a', 'a-retry', 'b', 'b-retry', 'rerun'],
    },
    {
      title: 'orders repeats that share an attempt by start time',
      repeats: [[attempt('a', 0), attempt('shared', 1), attempt('late', 7)], [attempt('shared', 1), attempt('early', 5)]],
      expected: ['a', 'shared', 'early', 'late', 'rerun'],
    },
  ])('$title', ({ repeats, expected }) => {
    const group = (attempts: (typeof repeats)[number], repeat: number) => ({ ...sample, id: `group-${repeat}`, repeat, attempts });
    const previous = reportDocument({ results: repeats.map((_, repeat) => row(repeat)), serialGroups: repeats.map(group) });
    const rerun = reportDocument({ id: 'run-2', results: [row(0)], serialGroups: [group([attempt('rerun', 9)], 0)] });
    const [folded] = foldLastRun(rerun, previous).run.serialGroups;
    expect(folded?.attempts.map(({ id }) => id)).toEqual(expected);
  });

  it('keeps a blocked rerun failed when the blockable error in the folded group belongs to another member', () => {
    const [member] = sample.attempts[0]!.members;
    const original = reportError({ code: 'ASSERTION_FAILED', message: 'first failed' });
    const budget = reportError({ code: 'STEP_BUDGET_EXHAUSTED', message: 'no model calls left' });
    const failed = (testId: string, error: typeof original) => ({ ...member!, testId, status: 'failed' as const, error });
    const skipped = (testId: string) => ({ ...member!, testId, status: 'skipped' as const });
    const tried = (id: string, error: typeof original, members: (typeof sample.attempts)[number]['members']) => ({ ...sample.attempts[0]!, id, status: 'failed' as const, error, members });
    const group = (...attempts: typeof sample.attempts) => ({ ...sample, id: 'group', memberTestIds: ['first', 'second'], attempts });
    const memberRow = (testId: string, overrides: Parameters<typeof reportResult>[0] = {}) => reportResult({ id: testId, testId, serialGroupId: 'group', status: 'failed', attempts: [], ...overrides });
    const previous = reportDocument({
      status: 'failed',
      exitCode: 1,
      results: [memberRow('first'), memberRow('second')],
      serialGroups: [group(tried('one', original, [failed('first', original), skipped('second')]), tried('two', budget, [failed('second', budget)]))],
    });
    const rerun = reportDocument({
      id: 'run-2',
      status: 'blocked',
      exitCode: 1,
      results: [memberRow('second'), memberRow('first', { status: 'skipped', skip: { cause: 'serial-predecessor-failed', reason: 'second failed' } })],
      serialGroups: [group(tried('three', budget, [failed('second', budget), skipped('first')]))],
    });
    expect(foldLastRun(rerun, previous).run.status).toBe('failed');
  });
});
