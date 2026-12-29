import { AgentError } from '@e2e-dev/core/lib/agent/error';
import { unsetKeyVariable } from '@e2e-dev/core/lib/agent/model/missing-credential';
import { failureHint, isAbort, isModelRefusal } from '@e2e-dev/core/lib/agent/model/sdk';
import { sanitizeText, withHint } from '@e2e-dev/core/lib/internal/errors';
import { withAbort } from '@e2e-dev/core/lib/internal/time';
import { redactError } from '@e2e-dev/core/lib/run/secrecy';
import { z } from 'zod';

export const answer = z.object({
  outcome: z.enum(['ok', 'defect', 'uncertain']),
  fromMs: z.number().int().nullable(),
  toMs: z.number().int().nullable(),
  evidence: z.string(),
});

export type VideoVerdict = { readonly evidence: string } & (
  | { readonly outcome: 'defect'; readonly fromMs: number; readonly toMs: number }
  | { readonly outcome: 'ok' | 'uncertain' }
);

export function outputInvalid(message: string): AgentError {
  return new AgentError('MODEL_OUTPUT_INVALID', `Video review: the model ${message}.`);
}

export function refused(): AgentError {
  return new AgentError('MODEL_REFUSED', 'Video review: the model refused the request.');
}

export function httpStatus(cause: unknown): number | undefined {
  const status = cause instanceof Error && 'statusCode' in cause ? cause.statusCode : undefined;
  return typeof status === 'number' ? status : undefined;
}

export function providerFailure(what: string, cause: unknown): AgentError {
  const variable = unsetKeyVariable(cause);
  if (variable !== undefined) return new AgentError('MODEL_UNAVAILABLE', `${what}: ${variable} is not set, so no request was sent.`);
  const status = httpStatus(cause);
  const reason = isAbort(cause) ? ' (timed out)' : '';
  return new AgentError('MODEL_PROVIDER_FAILED', `${withHint(`${what}${status === undefined ? reason : ` (HTTP ${status})`}`, failureHint(cause))}.`);
}

export function reviewFailure(cause: unknown, signal: AbortSignal | undefined): AgentError {
  if (cause instanceof AgentError) return cause;
  if (signal?.aborted) return new AgentError('CANCELLED', 'Video review was cancelled.');
  if (isModelRefusal(cause)) return refused();
  if (cause instanceof Error && cause.name === 'AI_NoObjectGeneratedError') return outputInvalid('returned no complete verdict');
  return providerFailure('Video review failed', cause);
}

const MAX_EVIDENCE = 300;

function shownEvidence(evidence: string, fileId: string | undefined): string {
  const said = sanitizeText(evidence.replaceAll(/\s+/g, ' ')).trim();
  const text = redactError(fileId ? said.replaceAll(fileId, '[file]') : said);
  return text.length > MAX_EVIDENCE ? `${text.slice(0, MAX_EVIDENCE)}...` : text;
}

export function verdict({ evidence: said, fromMs, outcome, toMs }: z.infer<typeof answer>, durationMs: number, fileId?: string): VideoVerdict {
  const evidence = shownEvidence(said, fileId);
  if (!evidence) throw outputInvalid('gave no reason for its verdict');
  if (outcome !== 'defect') {
    if (fromMs !== null || toMs !== null) throw outputInvalid('gave an invalid defect time range');
    return { outcome, evidence };
  }
  if (fromMs === null || toMs === null) throw outputInvalid('gave an invalid defect time range');
  if (fromMs < 0 || fromMs >= durationMs || toMs < fromMs || toMs > durationMs) throw outputInvalid('gave an invalid defect time range');
  return { outcome, fromMs, toMs, evidence };
}

export function defectTime({ fromMs, toMs }: { readonly fromMs: number; readonly toMs: number }): string {
  return fromMs === toMs ? `at ${fromMs} ms` : `from ${fromMs} to ${toMs} ms`;
}

export function within<T>(ms: number, work: (signal: AbortSignal) => PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(ms);
  const limit = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return withAbort(async () => work(limit), limit, () => limit.reason as Error);
}
