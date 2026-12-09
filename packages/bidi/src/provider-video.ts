/**
 * The attempt's video as its browser provider records it, in place of the
 * engine's own capture: one recording of the leased browser for the whole
 * attempt, whichever tabs open and close in it, ended by
 * `stopProviderRecording` into the attempt's one segment, a file in its
 * `video` directory or a link to the recording the service keeps.
 */

import { EngineError, raceAbort, stopProviderRecording, withTimeout, type EngineArtifacts, type EngineCleanupContext, type LeaseRecording, type OperationContext, type VideoSegment } from '@e2e-dev/core/engine';
import type { BidiSurface } from './surface.ts';

/** How long a recording that started after its step gave up gets to stop. */
const LATE_STOP_MS = 10_000;

/** One attempt's recording at the provider, started and stopped by the harness's video calls. */
class ProviderVideo {
  private started: { readonly recording: LeaseRecording; readonly artifactsDir: string } | undefined;
  /** The stop in flight, shared, as `@e2e-dev/web` shares it: a stop that retries while a timed-out one still runs waits for it instead of stopping twice. */
  private stopping: Promise<readonly VideoSegment[]> | undefined;

  constructor(private readonly surface: BidiSurface) {}

  /** Starts the provider's recording of the browser the attempt rides; one that arrives after the step gave up is stopped at once and never kept. */
  async start(operation: OperationContext): Promise<void> {
    const attempt = this.surface.attemptContext();
    const record = attempt === undefined ? undefined : this.surface.remote?.recorder(attempt.attemptId);
    if (attempt === undefined || record === undefined) throw new EngineError('INVALID_STATE', 'video starts inside an attempt on a browser its provider records', { retryable: false });
    const stopLate = (late: LeaseRecording): Promise<unknown> => this.end(late, attempt.artifactsDir, AbortSignal.timeout(LATE_STOP_MS)).catch(() => undefined);
    await bounded(operation, async (signal) => {
      // A recording this attempt started before is ended first: two never overlap. A stop that fails fails the start
      // and keeps that recording's handle, which a new one would otherwise replace with nothing left to stop it.
      await this.stopWithin(signal);
      let starting: Promise<LeaseRecording> | undefined;
      let recording: LeaseRecording;
      try {
        recording = await raceAbort(() => (starting = record(signal)), signal, 'video');
      } catch (cause) {
        // The abort won the race: a recording whose start completes afterwards is stopped once it arrives, never left running.
        void starting?.then(stopLate, () => undefined);
        throw cause;
      }
      if (signal.aborted) {
        await stopLate(recording);
        throw new EngineError('CANCELLED', 'video cancelled', { retryable: false });
      }
      this.started = { recording, artifactsDir: attempt.artifactsDir };
    });
  }

  /** Stops the recording as the attempt's one segment; nothing when none was started. A stop that failed keeps the recording, so a second stop tries again. */
  stop(operation: OperationContext): Promise<readonly VideoSegment[]> {
    return bounded(operation, (signal) => this.stopWithin(signal));
  }

  /**
   * Ends the attempt's part, as `@e2e-dev/web` drops its recording with the
   * attempt: a recording the attempt never collected gets one more stop
   * within the cleanup budget, and is forgotten whether it stopped or not, so
   * the next attempt neither stops it on a lease that may be gone nor writes
   * it into this attempt's directory.
   */
  async endAttempt(context: EngineCleanupContext): Promise<void> {
    if (this.started === undefined) return;
    const timeoutMs = Math.max(1, context.timeoutMs);
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]);
    await withTimeout(this.stopWithin(signal), timeoutMs, () => new Error('the recording did not stop in time')).catch(() => undefined);
    this.started = undefined;
  }

  /** Stops the recording, or joins the stop already in flight. */
  private stopWithin(signal: AbortSignal): Promise<readonly VideoSegment[]> {
    const started = this.started;
    if (started === undefined) return Promise.resolve([]);
    this.stopping ??= this.end(started.recording, started.artifactsDir, signal)
      .then((segment) => {
        if (this.started === started) this.started = undefined;
        return [segment];
      })
      .finally(() => {
        this.stopping = undefined;
      });
    return this.stopping;
  }

  private end(started: LeaseRecording, artifactsDir: string, signal: AbortSignal): Promise<VideoSegment> {
    return stopProviderRecording(started.recording, { artifactsDir, provider: started.provider, leaseId: started.leaseId, signal });
  }
}

/**
 * Runs `work` within the operation's budget: the operation's signal does not
 * end at `timeoutMs`, so the signal `work` gets aborts then too, and the call
 * fails as a timeout instead of waiting on a provider that does not answer.
 */
async function bounded<T>(operation: OperationContext, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const over = new AbortController();
  const signal = AbortSignal.any([operation.signal, over.signal]);
  const timedOut = (): EngineError => {
    over.abort();
    return new EngineError('OPERATION_TIMEOUT', `video timed out after ${String(operation.timeoutMs)}ms`, { retryable: false });
  };
  return await raceAbort(() => withTimeout(work(signal), Math.max(1, operation.timeoutMs), timedOut), operation.signal, 'video');
}

/**
 * The video calls of an engine whose browser provider records its browsers
 * (`BrowserProvider.record`), and the end of an attempt's recording, which
 * the engine's `endAttempt` runs before the surface's; none otherwise, so the
 * engine records the way it does without a provider.
 */
export function providerVideo(surface: BidiSurface): Pick<EngineArtifacts, 'startVideo' | 'stopVideo'> & { readonly endAttempt?: (context: EngineCleanupContext) => Promise<void> } {
  if (surface.remote?.records !== true) return {};
  const video = new ProviderVideo(surface);
  return {
    startVideo: (operation) => video.start(operation),
    stopVideo: (operation) => video.stop(operation),
    endAttempt: (context) => video.endAttempt(context),
  };
}
