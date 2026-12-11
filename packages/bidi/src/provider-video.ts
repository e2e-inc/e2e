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
   * (either still in flight past `lateStopMs`, or rejected/failed so cleanup must retry it).
   */
  private unconfirmedLate: { readonly recording: LeaseRecording; readonly error: EngineError; inFlight?: Promise<void> } | undefined;
  /** The stop in flight, shared: a stop or dispose that retries while a timed-out one still runs waits for it instead of stopping twice. */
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
        const pending = this.unconfirmedLate.inFlight ?? this.retryUnconfirmedLate(this.unconfirmedLate.recording, signal);
        pending.catch(() => undefined);
        await raceAbort(
          withTimeout(pending, timeoutMs, () => new Error('the late recording did not stop in time')),
          options.signal,
          'stopping the late recording',
        ).catch(() => undefined);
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

  /** Ensures any unconfirmed late recording has confirmed termination before proceeding. */
  private async clearUnconfirmedLate(signal: AbortSignal): Promise<void> {
    const pending = this.unconfirmedLate;
    if (pending === undefined) return;
    if (pending.inFlight !== undefined) throw pending.error;
    await this.retryUnconfirmedLate(pending.recording, signal);
  }

  /** Retries stopping a late recording whose previous stop failed; clears `unconfirmedLate` only once the provider confirms termination. */
  private async retryUnconfirmedLate(late: LeaseRecording, signal: AbortSignal): Promise<void> {
    let dir: string | undefined;
    try {
      dir = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-late-video-'));
      await raceAbort(() => late.recording.stop({ dir: dir!, signal }), signal, 'video');
      if (this.unconfirmedLate?.recording === late) this.unconfirmedLate = undefined;
    } catch (cause) {
      if (signal.aborted) throw cause;
      const error = new EngineError(
        'INVALID_STATE',
        `${late.provider} did not confirm stopping a timed-out recording of browser ${late.leaseId}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { retryable: false, cause },
      );
      if (this.unconfirmedLate?.recording === late) this.unconfirmedLate = { recording: late, error };
      throw error;
    } finally {
      if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Stops a late recording nobody collects and removes whatever its stop wrote.
   * Confirmation depends only on `recording.stop()` fulfilling, independent of
   * artifact validation; an unconfirmed stop (timeout, rejection, or temp-dir
   * error) keeps the recording retained in `unconfirmedLate` until confirmed.
   */
  private async discard(late: LeaseRecording): Promise<void> {
    let dir: string | undefined;
    let timedOut = false;
    try {
      dir = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-late-video-'));
      const cleanupDir = dir;
      const stopping = Promise.resolve().then(() => late.recording.stop({ dir: cleanupDir, signal: AbortSignal.timeout(this.lateStopMs) }));
      const settled = stopping
        .then(
          () => {
            if (this.unconfirmedLate?.recording === late) this.unconfirmedLate = undefined;
          },
          (cause: unknown) => {
            const error = new EngineError(
              'INVALID_STATE',
              `${late.provider} did not confirm stopping a timed-out recording of browser ${late.leaseId}: ${cause instanceof Error ? cause.message : String(cause)}`,
              { retryable: false, cause },
            );
            if (this.unconfirmedLate?.recording === late) this.unconfirmedLate = { recording: late, error };
          },
        )
        .finally(() => {
          if (timedOut) void rm(cleanupDir, { recursive: true, force: true }).catch(() => undefined);
        });
      await withTimeout(stopping, this.lateStopMs, () => {
        timedOut = true;
        return new EngineError(
          'INVALID_STATE',
          `${late.provider} did not confirm stopping a timed-out recording of browser ${late.leaseId} within ${String(this.lateStopMs)}ms; cannot start another recording`,
          { retryable: false },
        );
      }).catch((cause: unknown) => {
        const error =
          cause instanceof EngineError
            ? cause
            : new EngineError(
                'INVALID_STATE',
                `${late.provider} did not confirm stopping a timed-out recording of browser ${late.leaseId}: ${cause instanceof Error ? cause.message : String(cause)}`,
                { retryable: false, cause },
              );
        this.unconfirmedLate = timedOut ? { recording: late, error, inFlight: settled } : { recording: late, error };
      });
    } catch (cause) {
      // Best-effort late cleanup: do not surface an unhandled rejection when the temp directory is unavailable,
      // but keep the recording retained so a later retry or dispose can still confirm termination.
      const error = new EngineError(
        'INVALID_STATE',
        `${late.provider} did not confirm stopping a timed-out recording of browser ${late.leaseId}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { retryable: false, cause },
      );
      this.unconfirmedLate = { recording: late, error };
    } finally {
      if (dir !== undefined && !timedOut) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private end(started: LeaseRecording, dir: string, signal: AbortSignal): Promise<VideoSegment> {
    return stopProviderRecording(started.recording, { dir, provider: started.provider, leaseId: started.leaseId, signal });
  }

  private recordingDir(): string {
    this.dir ??= mkdtempSync(path.join(tmpdir(), 'e2e-bidi-video-'));
    return path.join(this.dir, randomUUID().slice(0, 8));
  }
}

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
