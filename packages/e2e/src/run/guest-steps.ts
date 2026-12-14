/** Combine one context's steps with the test report without mixing the two agents' histories. */

import path from 'node:path';
import { redactSerializedError } from '@e2e-dev/core/lib/internal/errors';
import { projectRelativePath, type SourceLocation } from '@e2e-dev/core/lib/internal/source';
import { obj } from '@e2e-dev/core/lib/internal/objects';
import type { StepProgress, StepRecord, StepRecorder, StepResult } from '@e2e-dev/core/lib/run/steps';

type GuestRecord = ReturnType<StepRecorder['beginExternalStep']>;

export interface GuestMirror {
  progress(progress: StepProgress, record: StepRecord): void;
  /** A passing check confirms earlier actions across every context in the test. */
  verified(index: number): void;
  /** Translate a session-local index to the position used by replay verification. */
  placed(index: number): number | undefined;
  /** The mirrored step for the session's own step id, if any: one that ended too, so a late artifact (a download) still attaches to it. */
  step(sessionStepId: string | undefined): GuestRecord | undefined;
  /** Ends the mirror: a step still running is told as cancelled, and what the session reports next is dropped. */
  cut(): void;
}

/**
 * Mirrors the steps of a session whose sources are relative to `root` into
 * `steps`, under `actor`. The prose the session reports (a label, an event,
 * an explanation, a model turn, a replay's detail, an error) is redacted
 * again by the test's recorder on the way in: the session redacts with its
 * own ledger, which need not hold every value the test's does.
 */
export function mirrorGuestSteps(steps: StepRecorder, actor: string, root: string): GuestMirror {
  /** The session's running steps, by the id its own recorder gave them, each with when it started here. */
  const running = new Map<string, { readonly filed: GuestRecord; readonly startedMs: number }>();
  /** The session's steps told here, by their index in its own record. */
  const filedAt = new Map<number, GuestRecord>();
  /** Every mirrored step by its session step id, kept past end so late async artifacts (downloads) still attach. */
  const filedById = new Map<string, GuestRecord>();
  const redact = (text: string): string => steps.redactText(text);
  /** A line of the session's, read against the test's project root; nothing when it lies outside it. */
  const relocated = (source: SourceLocation | undefined): SourceLocation | undefined => {
    if (source === undefined || steps.projectRoot === undefined) return undefined;
    const file = projectRelativePath(steps.projectRoot, path.resolve(root, source.file));
    return file === undefined ? undefined : { ...source, file };
  };
  const resultOf = (step: StepRecord): StepResult => {
    // Events were streamed already. Screen diffs and artifact ids only make sense in the original recorder.
    const result = structuredClone(obj({
      status: step.status,
      durationMs: step.durationMs,
      observationRevision: step.observationRevision,
      observationTruncated: step.observationTruncated,
      explanation: step.explanation,
      visionInput: step.visionInput,
      visionDegraded: step.visionDegraded,
      visionOnly: step.visionOnly,
      viewport: step.viewport,
      metrics: step.metrics,
      cache: step.cache,
      turns: step.turns,
      model: step.model,
      agent: step.agent,
      error: step.error,
    }));
    if (result.explanation !== undefined) result.explanation = redact(result.explanation);
    if (result.turns !== undefined) result.turns = result.turns.map((turn) => ({ ...turn, calls: turn.calls.map(redact), outcome: redact(turn.outcome) }));
    if (result.cache?.detail !== undefined) result.cache = { ...result.cache, detail: redact(result.cache.detail) };
    if (result.error !== undefined) {
      const { source: theirSource, ...error } = redactSerializedError(result.error, redact);
      const source = relocated(theirSource);
      result.error = source === undefined ? error : { ...error, source };
    }
    return result;
  };
  let cut = false;
  return {
    progress: (progress, record) => {
      if (progress.phase === 'start') {
        if (cut) return;
        const filed = steps.beginExternalStep({ kind: progress.kind, api: progress.api, label: progress.label, actor, source: relocated(record.source) });
        running.set(record.id, { filed, startedMs: Date.now() });
        filedAt.set(record.index, filed);
        filedById.set(record.id, filed);
        return;
      }
      const step = running.get(record.id);
      if (step === undefined) return;
      if (progress.phase === 'event') {
        // The recorder redacts an event's detail as it keeps it; its reasoning is the other prose it carries.
        const { reasoning } = progress.event;
        step.filed.tell({ phase: 'event', api: progress.api, event: reasoning === undefined ? progress.event : { ...progress.event, reasoning: redact(reasoning) } });
        return;
      }
      if (progress.phase !== 'end') {
        const { identity: _theirs, ...told } = progress;
        step.filed.tell(told);
        return;
      }
      running.delete(record.id);
      step.filed.end(resultOf(record));
    },
    verified: (index) => {
      if (!cut) filedAt.get(index)?.verified();
    },
    placed: (index) => filedAt.get(index)?.index,
    step: (sessionStepId) => (sessionStepId === undefined ? undefined : filedById.get(sessionStepId)),
    cut: () => {
      cut = true;
      for (const { filed, startedMs } of running.values()) filed.end({ status: 'cancelled', durationMs: Date.now() - startedMs });
      running.clear();
    },
  };
}
