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
  it('keeps a recording whose stop failed when the next start cannot stop it either, so a later stop still ends it', async () => {
    const state = recordingSurface(['fail', 'fail', 'ok']);
    const video = providerVideo(state.surface);
    await video.startVideo!(operation());
    await expect(video.stopVideo!(operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(video.startVideo!(operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(state.started).toBe(1);
    await expect(video.stopVideo!(operation())).resolves.toEqual([expect.objectContaining({ url: 'https://videos.example/lease-1' })]);
    expect(state.stopped).toEqual(['lease-1', 'lease-1', 'lease-1']);
  });
});
