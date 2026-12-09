import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { LeaseRecording, OperationContext } from '@e2e-dev/core/engine';
import { providerVideo } from '../../src/provider-video.ts';
import type { BidiSurface } from '../../src/surface.ts';

const artifactsDir = mkdtempSync(path.join(tmpdir(), 'bidi-provider-video-'));
afterAll(() => {
  rmSync(artifactsDir, { recursive: true, force: true });
});

function operation(timeoutMs = 5_000): OperationContext {
  return { signal: new AbortController().signal, timeoutMs, runId: 'run', attemptId: 'a', origin: 'test' };
}

/** A surface whose provider records, each recording's stop answering with `stops` in turn: a link, or a failure. */
function recordingSurface(stops: ('ok' | 'fail')[]): { readonly surface: BidiSurface; readonly stopped: string[]; started: number } {
  const stopped: string[] = [];
  const state = { surface: undefined as unknown as BidiSurface, stopped, started: 0 };
  const record = (): Promise<LeaseRecording> => {
    state.started += 1;
    const leaseId = `lease-${String(state.started)}`;
    return Promise.resolve({
      provider: 'browser provider "test"',
      leaseId,
      recording: {
        startedAt: new Date().toISOString(),
        stop: () => {
          stopped.push(leaseId);
          return stops.shift() === 'fail' ? Promise.reject(new Error('the service did not answer')) : Promise.resolve({ url: `https://videos.example/${leaseId}`, mediaType: 'video/mp4' });
        },
      },
    });
  };
  state.surface = { remote: { records: true, recorder: () => record }, attemptContext: () => ({ attemptId: 'a', artifactsDir }) } as unknown as BidiSurface;
  return state;
}

describe('providerVideo', () => {
  it('tries a recording whose stop failed once more when its attempt ends, then forgets it, so the next attempt starts its own', async () => {
    const state = recordingSurface(['fail', 'fail', 'ok']);
    const video = providerVideo(state.surface);
    await video.startVideo!(operation());
    await expect(video.stopVideo!(operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await video.endAttempt!({ signal: new AbortController().signal, timeoutMs: 5_000 });
    await video.startVideo!(operation());
    expect(state.started).toBe(2);
    await expect(video.stopVideo!(operation())).resolves.toEqual([expect.objectContaining({ url: 'https://videos.example/lease-2' })]);
    expect(state.stopped).toEqual(['lease-1', 'lease-1', 'lease-2']);
  });

  it('waits for a stop that timed out but still runs, at the attempt\'s end, instead of stopping the recording twice', async () => {
    let answer: () => void = () => undefined;
    let stops = 0;
    const record = (): Promise<LeaseRecording> =>
      Promise.resolve({
        provider: 'browser provider "test"',
        leaseId: 'slow',
        recording: {
          startedAt: new Date().toISOString(),
          stop: () => {
            stops += 1;
            return new Promise((resolve) => {
              answer = () => resolve({ url: 'https://videos.example/slow', mediaType: 'video/mp4' });
            });
          },
        },
      });
    const surface = { remote: { records: true, recorder: () => record }, attemptContext: () => ({ attemptId: 'a', artifactsDir }) } as unknown as BidiSurface;
    const video = providerVideo(surface);
    await video.startVideo!(operation());
    await expect(video.stopVideo!(operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    const ended = video.endAttempt!({ signal: new AbortController().signal, timeoutMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stops).toBe(1);
    answer();
    await ended;
    expect(stops).toBe(1);
  });

  it('keeps a recording whose stop failed within its attempt, so a later stop still ends it', async () => {
    const state = recordingSurface(['fail', 'ok']);
    const video = providerVideo(state.surface);
    await video.startVideo!(operation());
    await expect(video.stopVideo!(operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(video.stopVideo!(operation())).resolves.toEqual([expect.objectContaining({ url: 'https://videos.example/lease-1' })]);
    expect(state.stopped).toEqual(['lease-1', 'lease-1']);
  });

  it('ends a start the provider does not answer at the operation timeout, and stops the recording that arrives late', async () => {
    let arrive: () => void = () => undefined;
    let recordSignal: AbortSignal | undefined;
    const stopped: string[] = [];
    const late: LeaseRecording = {
      provider: 'browser provider "test"',
      leaseId: 'late',
      recording: {
        startedAt: new Date().toISOString(),
        stop: () => {
          stopped.push('late');
          return Promise.resolve({ url: 'https://videos.example/late', mediaType: 'video/mp4' });
        },
      },
    };
    const record = (signal: AbortSignal): Promise<LeaseRecording> => {
      recordSignal = signal;
      return new Promise((resolve) => {
        arrive = () => resolve(late);
      });
    };
    const surface = { remote: { records: true, recorder: () => record }, attemptContext: () => ({ attemptId: 'a', artifactsDir }) } as unknown as BidiSurface;
    const video = providerVideo(surface);
    const begun = Date.now();
    await expect(video.startVideo!(operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(Date.now() - begun).toBeLessThan(2_000);
    expect(recordSignal?.aborted).toBe(true);
    arrive();
    await expect.poll(() => stopped).toEqual(['late']);
    await expect(video.stopVideo!(operation())).resolves.toEqual([]);
  });

  it('ends a stop the provider does not answer at the operation timeout, and keeps the recording for the next stop', async () => {
    let hang = true;
    let stopSignal: AbortSignal | undefined;
    const record = (): Promise<LeaseRecording> =>
      Promise.resolve({
        provider: 'browser provider "test"',
        leaseId: 'slow',
        recording: {
          startedAt: new Date().toISOString(),
          stop: ({ signal }: { readonly signal: AbortSignal }) => {
            stopSignal = signal;
            // A provider that honors the abort: its stop ends when the budget does, and the next stop starts its own.
            return hang
              ? new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
              : Promise.resolve({ url: 'https://videos.example/slow', mediaType: 'video/mp4' });
          },
        },
      });
    const surface = { remote: { records: true, recorder: () => record }, attemptContext: () => ({ attemptId: 'a', artifactsDir }) } as unknown as BidiSurface;
    const video = providerVideo(surface);
    await video.startVideo!(operation());
    await expect(video.stopVideo!(operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(stopSignal?.aborted).toBe(true);
    hang = false;
    await expect(video.stopVideo!(operation())).resolves.toEqual([expect.objectContaining({ url: 'https://videos.example/slow' })]);
  });
});
