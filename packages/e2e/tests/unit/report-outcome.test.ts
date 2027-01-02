import { describe, expect, it } from 'vitest';
import type { ReportResult, ReportSerialAttempt, ReportSerialGroup } from '../../src/report/build.ts';
import { attemptsLine } from '../../src/report/failure-text.ts';
import { outcome } from '../../src/report/outcome.ts';
import { REPORT_AT, reportAttempt, reportError, reportResult } from '../helpers/report.ts';

function serialAttempt(index: number, status: 'passed' | 'failed' | 'interrupted', durationMs: number): ReportSerialAttempt {
  return {
    ...reportAttempt({ index, status }),
    status,
    members: [{ id: `member-${index}`, index: 0, testId: 'test-1', status: 'passed', startedAt: REPORT_AT, durationMs, steps: [], secondaryErrors: [] }],
  };
}

function serialOutcome(attempts: ReportSerialGroup['attempts'], status: ReportResult['status'] = 'passed') {
  const group: ReportSerialGroup = {
    id: 'group-1',
    serialId: 'checkout',
    declarationIndex: 0,
    file: 'tests/checkout.e2e.ts',
    source: { file: 'tests/checkout.e2e.ts', line: 1, column: 1 },
    titlePath: ['checkout'],
    targetId: 'web',
    platform: 'web',
    agent: 'default',
    repeat: 0,
    memberTestIds: ['test-1'],
    status: 'failed',
    attempts,
  };
  return outcome(reportResult({ status, serialGroupId: group.id, attempts: [] }), new Map([[group.id, group]]));
}

describe('serial verdict attempt', () => {
  it('retains the earlier passed member when an older report has an interrupted retry', () => {
    const result = serialOutcome([serialAttempt(0, 'failed', 1200), serialAttempt(1, 'interrupted', 300)]);
    expect(result.durationMs).toBe(1200);
    expect(result.verdict.durationMs).toBe(1200);
    expect(result.final.durationMs).toBe(300);
    expect(result.attempts.map((attempt) => attempt.durationMs)).toEqual([1200, 300]);
  });

  it('recognizes an interrupted retry in an older report even when the first attempt lacks this member', () => {
    const other = serialAttempt(0, 'failed', 1200);
    other.members = [{ ...other.members[0]!, testId: 'sibling' }];
    const result = serialOutcome([other, serialAttempt(1, 'interrupted', 300)]);
    expect(result.attempts.map((attempt) => attempt.cut)).toEqual([true]);
  });

  it.each([true, false])('reads the runner decision when a failed retry cutRetry is %s', (cutRetry) => {
    const error = reportError({ message: 'member assertion failed' });
    const launchError = reportError({ message: 'retry launch failed' });
    const original = serialAttempt(0, 'failed', 1250);
    original.members = [{ ...original.members[0]!, status: 'failed', error }];
    const retry = serialAttempt(1, 'failed', 0);
    retry.cutRetry = cutRetry;
    retry.members = [{ ...retry.members[0]!, status: 'failed', error: launchError }];
    const result = serialOutcome([original, retry], 'failed');
    expect(result.durationMs).toBe(cutRetry ? 1250 : 0);
    expect(result.verdict.error).toBe(cutRetry ? error : launchError);
    expect(result.final.error).toBe(launchError);
    expect(result.attempts).toHaveLength(2);
  });

  it('keeps a failed retry launch in the group history without counting it as a member failure', () => {
    const failed = serialAttempt(0, 'failed', 1250);
    const error = reportError({ message: 'cart failed' });
    failed.members = [{ ...failed.members[0]!, status: 'failed', error }];
    const retry = serialAttempt(1, 'failed', 0);
    retry.cutRetry = true;
    const launch = reportError({ phase: 'launch', message: 'launch failed' });
    retry.members = [{ ...retry.members[0]!, status: 'failed', error: launch }];
    const result = serialOutcome([failed, retry, serialAttempt(2, 'passed', 40)], 'flaky');
    expect(result.attempts[1]?.error).toBe(launch);
    expect(result.failedAttempts).toBe(1);
    expect(result.lastFailed?.error).toBe(error);
    expect(attemptsLine(reportResult({ status: 'flaky' }), result)).toBeUndefined();
  });

  it('does not attribute a sibling failure to a passing member', () => {
    const error = reportError({ message: 'sibling failed' });
    const failed = serialAttempt(0, 'failed', 1250);
    failed.error = error;
    failed.members = [
      { ...failed.members[0]!, status: 'passed' },
      { ...failed.members[0]!, id: 'sibling-member', testId: 'sibling', status: 'failed', error },
    ];
    const result = serialOutcome([failed, serialAttempt(1, 'passed', 40)]);
    expect(result.attempts[0]).toMatchObject({ ran: true, status: 'passed', error: undefined });
    expect(result.failedAttempts).toBe(0);
    expect(result.lastFailed).toBeUndefined();
  });

  it('takes the passing attempt of a flaky member, not a later cut retry', () => {
    const failed = serialAttempt(0, 'failed', 1250);
    failed.members = [{ ...failed.members[0]!, status: 'failed', error: reportError({ message: 'member failed' }) }];
    const passed = serialAttempt(1, 'passed', 40);
    const cut = serialAttempt(2, 'failed', 0);
    cut.cutRetry = true;
    cut.members = [{ ...cut.members[0]!, status: 'failed', error: reportError({ phase: 'launch', message: 'launch failed' }) }];
    const result = serialOutcome([failed, passed, cut], 'flaky');
    expect(result.verdict.status).toBe('passed');
    expect(result.verdict.durationMs).toBe(40);
    expect(result.final.durationMs).toBe(0);
  });

  it('keeps the hook error on a serial member a failed beforeAll skipped', () => {
    const error = reportError({ code: 'HOOK_FAILED', phase: 'beforeAll', message: 'beforeAll failed: database is down' });
    const hookFailed = serialAttempt(0, 'failed', 0);
    hookFailed.error = error;
    hookFailed.members = [{ ...hookFailed.members[0]!, status: 'skipped', skip: { cause: 'hook-failed', reason: 'beforeAll failed: database is down' } }];
    const result = serialOutcome([hookFailed], 'skipped');
    expect(result.verdict.error).toBe(error);
    expect(result.attempts[0]).toMatchObject({ status: 'skipped', error });
  });

  it.each([
    { cause: 'serial-predecessor-failed', reason: '"signs in" failed in this group attempt' },
    { cause: 'explicit', reason: 'first attempt only' },
  ] as const)('does not count a skip ($cause) as a failure when a sibling triggers a retry', (skip) => {
    const skipped = serialAttempt(0, 'failed', 0);
    skipped.error = reportError({ message: 'login failed' });
    skipped.members = [{ ...skipped.members[0]!, status: 'skipped', skip }];
    const result = serialOutcome([skipped, serialAttempt(1, 'passed', 40)], 'flaky');
    expect(result.failedAttempts).toBe(0);
    expect(result.lastFailed).toBeUndefined();
    expect(result.attempts[0]?.error).toBeUndefined();
  });
});
