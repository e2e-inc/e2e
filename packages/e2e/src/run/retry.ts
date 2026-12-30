import type { AttemptRecord, ResultStatus, SerialAttemptRecord } from './records.ts';

export function isCutSerialRetry(status: SerialAttemptRecord['status'], index: number, reachedMembers: boolean): boolean {
  return index > 0 && (status === 'interrupted' || !reachedMembers);
}

export type RetryAttempt = Readonly<Pick<AttemptRecord, 'status' | 'error'> & Partial<Pick<SerialAttemptRecord, 'secondaryErrors' | 'members'>>>;

export function isModelRefusal(error: AttemptRecord['error']): boolean {
  return error?.category === 'configuration' && (error.code === 'MODEL_DISALLOWED' || error.code === 'REPLAY_MISSING' || error.code === 'REPLAY_STALE');
}

export function hasModelRefusal(attempt: RetryAttempt): boolean {
  return [attempt, ...(attempt.members ?? [])].some(({ error, secondaryErrors }) => isModelRefusal(error) || secondaryErrors?.some(isModelRefusal));
}

export function isRetryEligible(attempt: RetryAttempt, noModel = false): boolean {
  if (noModel && hasModelRefusal(attempt)) return false;
  if (attempt.status === 'timed-out') return true;
  const category = attempt.error?.category;
  return category === 'test' || category === 'infrastructure';
}

export async function runWithRetries<T extends RetryAttempt>(
  maxAttempts: number,
  interruptSignal: AbortSignal,
  runOnce: (attemptIndex: number) => Promise<T | undefined>,
  canRetry: (attempt: T) => boolean = () => true,
  noModel = false,
): Promise<ResultStatus> {
  const attempts: RetryAttempt[] = [];
  for (let attemptIndex = 0; attemptIndex < maxAttempts; attemptIndex += 1) {
    if (interruptSignal.aborted) break;
    const attempt = await runOnce(attemptIndex);
    if (attempt === undefined) break;
    attempts.push(attempt);
    if (attempt.status === 'passed' || attempt.status === 'interrupted' || attempt.status === 'skipped') break;
    if (!isRetryEligible(attempt, noModel) || !canRetry(attempt)) break;
  }
  return retryVerdict(attempts);
}

export function retryVerdict(attempts: readonly RetryAttempt[]): ResultStatus {
  let verdict: ResultStatus = 'failed';
  for (const [index, attempt] of attempts.entries()) {
    switch (attempt.status) {
      case 'passed':
        return index > 0 ? 'flaky' : 'passed';
      case 'interrupted':
        return index > 0 ? verdict : 'interrupted';
      case 'skipped':
        return 'skipped';
      default:
        verdict = attempt.status;
    }
  }
  return verdict;
}
