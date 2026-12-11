/**
 * A handle's video as its browser provider records it: one recording of the
 * leased browser for the handle, whichever tabs open and close in it, ended
 * by `stopProviderRecording` into one `VideoSegment` (a `Blob` backed by a
 * file kept in the handle's own temp directory until dispose, or a hosted
 * `VideoLink`).
 */

import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  EngineError,
  isTimeoutReason,
  raceAbort,
  stopProviderRecording,
  withTimeout,
  type EngineCall,
  type EngineDisposeOptions,
  type LeaseRecording,
  type VideoSegment,
} from '@e2e-dev/core/engine';

/** How long a recording that started after its call gave up gets to stop. */
const LATE_STOP_MS = 10_000;
/** Cleanup timeout when `dispose` supplies no `timeoutMs`. */
const DEFAULT_DISPOSE_MS = 5_000;

/** One handle's recording at the provider, started and stopped by `artifacts.startVideo`/`stopVideo`. */
export class ProviderVideo {
  private started: LeaseRecording | undefined;
  /** An in-flight start (including any detached late discard after timeout), so concurrent and retried starts never overlap. */
  private starting: Promise<void> | undefined;
  /**
   * A discarded late recording whose provider `stop()` has not yet confirmed termination
   * (either still in flight, or rejected/failed so cleanup must retry it).
   */
  private unconfirmedLate:
    | {
        readonly recording: LeaseRecording;
        error: EngineError;
        inFlight?: Promise<LateStopOutcome>;
        timedOut: boolean;
      }
    | undefined;
  private stopping: Promise<readonly VideoSegment[]> | undefined;
  /** Set by `dispose`: a start that lands after it is stopped at once and never kept. */
  private abandoned = false;
  /** Temp directory holding file-backed recordings until the handle disposes. */
  private dir: string | undefined;

  constructor(
    private readonly record: (signal: AbortSignal) => Promise<LeaseRecording>,
    private readonly lateStopMs = LATE_STOP_MS,
  ) {}

  /** Starts the provider's recording of the browser the handle rides; one that arrives after the call gave up or the handle closed is stopped at once and never kept. */
  async start(call: EngineCall): Promise<void> {
    if (this.abandoned) throw new EngineError('INVALID_STATE', 'the handle closed', { retryable: false });
    await bounded(call, async (signal) => {
      while (this.starting !== undefined) {
        await raceAbort(this.starting, signal, 'video');
        if (this.abandoned) throw new EngineError('INVALID_STATE', 'the handle closed', { retryable: false });
      }
      // Reserve the slot synchronously before the first await so concurrent starts cannot overlap.
      let releaseSlot!: () => void;
      const slot = new Promise<void>((resolve) => {
        releaseSlot = resolve;
      });
      this.starting = slot;
      const release = (): void => {
        if (this.starting === slot) this.starting = undefined;
        releaseSlot();
      };
      let recordCall: Promise<LeaseRecording> | undefined;
      let recording: LeaseRecording;
      try {
        // An unconfirmed late recording must confirm termination before another recording may start.
        await this.clearUnconfirmedLate(signal);
        if (this.abandoned) throw new EngineError('INVALID_STATE', 'the handle closed', { retryable: false });
        // A recording this handle started before is ended first: two never overlap. A stop that fails fails the start
        // and keeps that recording's handle, which a new one would otherwise replace with nothing left to stop it.
        await this.stopWithin(signal);
        if (this.abandoned) throw new EngineError('INVALID_STATE', 'the handle closed', { retryable: false });
        recording = await raceAbort(() => (recordCall = this.record(signal)), signal, 'video');
      } catch (cause) {
        // Keep the slot occupied until the late start settles and any late recording is discarded (or times out).
        if (recordCall !== undefined) {
          void recordCall
            .then(
              (late) => this.discard(late),
              () => undefined,
            )
            .catch(() => undefined)
            .finally(release);
        } else {
          release();
        }
        throw cause;
      }
      try {
        if (signal.aborted || this.abandoned) {
          await this.discard(recording);
          throw signal.aborted ? abortError(signal, call.timeoutMs) : new EngineError('INVALID_STATE', 'the handle closed', { retryable: false });
        }
        this.started = recording;
      } finally {
        release();
      }
    });
  }

  /** Stops the recording as the handle's one segment; nothing when none was started. A stop that failed keeps the recording, so a second stop tries again. */
  stop(call: EngineCall): Promise<readonly VideoSegment[]> {
    return bounded(call, async (signal) => {
      if (this.started === undefined && this.unconfirmedLate !== undefined) {
        await this.clearUnconfirmedLate(signal);
        return [];
      }
      return this.stopWithin(signal);
    });
  }

  /**
   * Stops a recording the handle never collected, best effort, then forgets
   * it and deletes any temp files written for this handle.
   */
  async dispose(options: EngineDisposeOptions): Promise<void> {
    this.abandoned = true;
    const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_DISPOSE_MS);
    try {
      const deadline = Date.now() + timeoutMs;
      const signal = AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]);
      if (this.started !== undefined) {
        const stopping = this.stopWithin(signal);
        stopping.catch(() => undefined);
        await raceAbort(
          withTimeout(stopping, timeoutMs, () => new Error('the recording did not stop in time')),
          options.signal,
          'stopping the recording',
        ).catch(() => undefined);
      } else if (this.unconfirmedLate !== undefined) {
        await this.disposeUnconfirmedLate(signal, options.signal, deadline);
      }
    } finally {
      this.started = undefined;
      const dir = this.dir;
      this.dir = undefined;
      if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Stops the recording, or joins the stop already in flight. */
  private stopWithin(signal: AbortSignal): Promise<readonly VideoSegment[]> {
    const started = this.started;
    if (started === undefined) return Promise.resolve([]);
    this.stopping ??= this.end(started, this.recordingDir(), signal)
      .then((segment) => {
        if (this.started === started) this.started = undefined;
        return [segment];
      })
      .finally(() => {
        this.stopping = undefined;
      });
    return this.stopping;
  }

  /** Joins an in-flight late stop within the disposal budget, retrying once if it rejects and time remains. */
  private async disposeUnconfirmedLate(signal: AbortSignal, cancel: AbortSignal, deadline: number): Promise<void> {
    const waitWithin = async (inFlight: Promise<LateStopOutcome>): Promise<LateStopOutcome | undefined> => {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || cancel.aborted) return undefined;
      return await raceAbort(
        withTimeout(inFlight, remaining, () => new Error('the late recording did not stop in time')),
        cancel,
        'stopping the late recording',
      ).catch(() => undefined);
    };
    const current = this.unconfirmedLate;
    if (current === undefined) return;
    if (current.inFlight !== undefined) {
      const outcome = await waitWithin(current.inFlight);
      if (outcome === undefined || outcome.ok) return;
    }
    const retryable = this.unconfirmedLate;
    if (retryable === undefined || retryable.inFlight !== undefined || cancel.aborted || Date.now() >= deadline) return;
    const started = this.beginLateStop(retryable.recording, signal);
    if (started !== undefined) await waitWithin(started);
  }

  /** Ensures any unconfirmed late recording has confirmed termination before proceeding. */
  private async clearUnconfirmedLate(signal: AbortSignal): Promise<void> {
    const pending = this.unconfirmedLate;
    if (pending === undefined) return;
    if (pending.inFlight !== undefined) {
      if (pending.timedOut) throw pending.error;
      const outcome = await raceAbort(pending.inFlight, signal, 'video');
      if (!outcome.ok) throw outcome.error;
      return;
    }
    const started = this.beginLateStop(pending.recording, signal);
    if (started === undefined) throw this.unconfirmedLate?.error ?? pending.error;
    const outcome = await raceAbort(started, signal, 'video');
    if (!outcome.ok) throw outcome.error;
  }

  /**
   * Starts one provider `stop()` for `late` and publishes it on `unconfirmedLate.inFlight`
   * before invoking the provider. Confirmation, error retention, and temp-directory removal
   * attach to settlement of the provider promise, never to a caller's abort.
   */
  private beginLateStop(late: LeaseRecording, signal: AbortSignal): Promise<LateStopOutcome> | undefined {
    const existing = this.unconfirmedLate;
    if (existing?.recording === late && existing.inFlight !== undefined) return existing.inFlight;
    let dir: string;
    try {
      dir = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-late-video-'));
    } catch (cause) {
      const error = this.lateStopError(late, cause);
      this.unconfirmedLate = { recording: late, error, timedOut: false };
      return undefined;
    }
    const entry: NonNullable<ProviderVideo['unconfirmedLate']> = {
      recording: late,
      error: new EngineError(
        'INVALID_STATE',
        `${late.provider} is still stopping a timed-out recording of browser ${late.leaseId}`,
        { retryable: false },
      ),
      timedOut: false,
    };
    let settled!: Promise<LateStopOutcome>;
    // Publish `inFlight` synchronously before invoking `late.recording.stop` so concurrent
    // callers and disposal share this attempt instead of starting a second stop.
    const invocation = Promise.resolve().then(() => late.recording.stop({ dir, signal }));
    settled = invocation
      .then<LateStopOutcome, LateStopOutcome>(
        () => {
          if (this.unconfirmedLate === entry) this.unconfirmedLate = undefined;
          return { ok: true };
        },
        (cause: unknown) => {
          const error = this.lateStopError(late, cause);
          if (this.unconfirmedLate === entry) {
            this.unconfirmedLate = { recording: late, error, timedOut: false };
          }
          return { ok: false, error };
        },
      )
      .finally(() => {
        void rm(dir, { recursive: true, force: true }).catch(() => undefined);
      });
    entry.inFlight = settled;
    this.unconfirmedLate = entry;
    return settled;
  }

  private lateStopError(late: LeaseRecording, cause: unknown): EngineError {
    return new EngineError(
      'INVALID_STATE',
      `${late.provider} did not confirm stopping a timed-out recording of browser ${late.leaseId}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { retryable: false, cause },
    );
  }

  /**
   * Stops a late recording nobody collects and removes whatever its stop wrote.
   * Confirmation depends only on `recording.stop()` fulfilling, independent of
   * artifact validation; the stop is published on `unconfirmedLate.inFlight`
   * immediately so disposal joins it if the handle closes while it runs.
   */
  private async discard(late: LeaseRecording): Promise<void> {
    const inFlight = this.beginLateStop(late, AbortSignal.timeout(this.lateStopMs));
    if (inFlight === undefined) return;
    const entry = this.unconfirmedLate;
    await withTimeout(inFlight, this.lateStopMs, () => {
      const error = new EngineError(
        'INVALID_STATE',
        `${late.provider} did not confirm stopping a timed-out recording of browser ${late.leaseId} within ${String(this.lateStopMs)}ms; cannot start another recording`,
        { retryable: false },
      );
      if (this.unconfirmedLate === entry && entry !== undefined) {
        entry.timedOut = true;
        entry.error = error;
      }
      return error;
    }).catch(() => undefined);
  }

  private end(started: LeaseRecording, dir: string, signal: AbortSignal): Promise<VideoSegment> {
    return stopProviderRecording(started.recording, { dir, provider: started.provider, leaseId: started.leaseId, signal });
  }

  private recordingDir(): string {
    this.dir ??= mkdtempSync(path.join(tmpdir(), 'e2e-bidi-video-'));
    return path.join(this.dir, randomUUID().slice(0, 8));
  }
}

type LateStopOutcome = { readonly ok: true } | { readonly ok: false; readonly error: EngineError };

function abortError(signal: AbortSignal, timeoutMs: number): EngineError {
  if (isTimeoutReason(signal.reason)) {
    return signal.reason instanceof EngineError ? signal.reason : new EngineError('OPERATION_TIMEOUT', `video timed out after ${String(timeoutMs)}ms`, { retryable: false });
  }
  return new EngineError('CANCELLED', 'video cancelled', { retryable: false });
}

/**
 * Runs `work` within the call's budget: the call's signal does not end at
 * `timeoutMs`, so the signal `work` gets aborts then too, and the call fails
 * as a timeout instead of waiting on a provider that does not answer.
 */
async function bounded<T>(call: EngineCall, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (call.signal.aborted) throw abortError(call.signal, call.timeoutMs);
  const over = new AbortController();
  const signal = AbortSignal.any([call.signal, over.signal]);
  const timedOut = (): EngineError => {
    const error = new EngineError('OPERATION_TIMEOUT', `video timed out after ${String(call.timeoutMs)}ms`, { retryable: false });
    over.abort(error);
    return error;
  };
  return await raceAbort(() => withTimeout(work(signal), Math.max(1, call.timeoutMs), timedOut), call.signal, 'video');
}
