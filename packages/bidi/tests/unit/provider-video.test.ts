import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EngineCall, LeaseRecording } from '@e2e-dev/core/engine';
import { ProviderVideo } from '../../src/provider-video.ts';

function call(timeoutMs = 5_000, signal = new AbortController().signal): EngineCall {
  return { signal, timeoutMs, origin: 'test' };
}

function deferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A recorder whose stops answer with `stops` in turn: a link, a file, or a failure. */
function scriptedRecorder(stops: ('ok' | 'file' | 'fail')[]) {
  const stopped: string[] = [];
  let started = 0;
  const record = (): Promise<LeaseRecording> => {
    started += 1;
    const leaseId = `lease-${String(started)}`;
    return Promise.resolve({
      provider: 'browser provider "test"',
      leaseId,
      recording: {
        startedAt: new Date().toISOString(),
        stop: ({ dir }) => {
          stopped.push(leaseId);
          const next = stops.shift();
          if (next === 'fail') return Promise.reject(new Error('the service did not answer'));
          if (next === 'file') {
            writeFileSync(path.join(dir, 'clip.mp4'), 'mp4-bytes');
            return Promise.resolve({ file: 'clip.mp4' });
          }
          return Promise.resolve({ url: `https://videos.example/${leaseId}`, mediaType: 'video/mp4' });
        },
      },
    });
  };
  return { record, stopped, get started() { return started; } };
}

describe('ProviderVideo', () => {
  it('tries a recording whose stop failed once more on dispose, then forgets it', async () => {
    const state = scriptedRecorder(['fail', 'fail']);
    const video = new ProviderVideo(state.record);
    await video.start(call());
    await expect(video.stop(call())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await video.dispose({ signal: new AbortController().signal, timeoutMs: 5_000 });
    expect(state.stopped).toEqual(['lease-1', 'lease-1']);
    await expect(video.stop(call())).resolves.toEqual([]);
  });

  it('returns a Blob VideoFile when the provider writes a file into dir', async () => {
    const state = scriptedRecorder(['file']);
    const video = new ProviderVideo(state.record);
    await video.start(call());
    const segments = await video.stop(call());
    expect(segments).toHaveLength(1);
    const segment = segments[0]!;
    expect('data' in segment).toBe(true);
    if ('data' in segment) {
      expect(segment.data.type).toBe('video/mp4');
      expect(await segment.data.text()).toBe('mp4-bytes');
    }
    await video.dispose({ signal: new AbortController().signal, timeoutMs: 5_000 });
  });

  it('waits for a stop that timed out but still runs, on dispose, instead of stopping the recording twice', async () => {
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
    const video = new ProviderVideo(record);
    await video.start(call());
    await expect(video.stop(call(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    const ended = video.dispose({ signal: new AbortController().signal, timeoutMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stops).toBe(1);
    answer();
    await ended;
    expect(stops).toBe(1);
  });

  it('keeps a recording whose stop failed within its handle, so a later stop still ends it', async () => {
    const state = scriptedRecorder(['fail', 'ok']);
    const video = new ProviderVideo(state.record);
    await video.start(call());
    await expect(video.stop(call())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(video.stop(call())).resolves.toEqual([expect.objectContaining({ url: 'https://videos.example/lease-1' })]);
    expect(state.stopped).toEqual(['lease-1', 'lease-1']);
  });

  it('ends a start the provider does not answer at the call timeout, and stops the recording that arrives late', async () => {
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
    const video = new ProviderVideo(record);
    const begun = Date.now();
    await expect(video.start(call(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(Date.now() - begun).toBeLessThan(2_000);
    expect(recordSignal?.aborted).toBe(true);
    arrive();
    await expect.poll(() => stopped).toEqual(['late']);
    await expect(video.stop(call())).resolves.toEqual([]);
  });

  it('stops a late start that lands after dispose and refuses starts after dispose', async () => {
    let arrive: () => void = () => undefined;
    let markStarted: () => void = () => undefined;
    const recordStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const stopped: string[] = [];
    const late: LeaseRecording = {
      provider: 'browser provider "test"',
      leaseId: 'after-dispose',
      recording: {
        startedAt: new Date().toISOString(),
        stop: () => {
          stopped.push('after-dispose');
          return Promise.resolve({ url: 'https://videos.example/after-dispose', mediaType: 'video/mp4' });
        },
      },
    };
    const video = new ProviderVideo(
      () =>
        new Promise((resolve) => {
          arrive = () => resolve(late);
          markStarted();
        }),
    );
    const controller = new AbortController();
    const starting = video.start(call(5_000, controller.signal));
    await recordStarted;
    await video.dispose({ signal: new AbortController().signal, timeoutMs: 5_000 });
    arrive();
    await expect(starting).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(stopped).toEqual(['after-dispose']);
    await expect(video.start(call())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('does not dispatch a new provider recording when dispose runs while awaiting a prior stop', async () => {
    let finishStop!: () => void;
    let starts = 0;
    const video = new ProviderVideo(() => {
      starts += 1;
      return Promise.resolve({
        provider: 'browser provider "test"',
        leaseId: `lease-${starts}`,
        recording: {
          startedAt: new Date().toISOString(),
          stop: async () => {
            await new Promise<void>((resolve) => {
              finishStop = resolve;
            });
            return { url: 'https://videos.example/first', mediaType: 'video/mp4' };
          },
        },
      });
    });
    await video.start(call());
    const restarting = expect(video.start(call())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect.poll(() => finishStop).toBeTypeOf('function');
    const disposing = video.dispose({ signal: new AbortController().signal, timeoutMs: 5_000 });
    finishStop();
    await disposing;
    await restarting;
    expect(starts).toBe(1);
  });

  it('observes the dispose signal immediately while waiting on a cached stop that ignores cancellation', async () => {
    let stopCalls = 0;
    const video = new ProviderVideo(() =>
      Promise.resolve({
        provider: 'browser provider "test"',
        leaseId: 'stuck-stop',
        recording: {
          startedAt: new Date().toISOString(),
          stop: () => {
            stopCalls += 1;
            return new Promise<never>(() => undefined);
          },
        },
      }),
    );
    await video.start(call());
    await expect(video.stop(call(30))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(stopCalls).toBe(1);
    const controller = new AbortController();
    controller.abort();
    const begun = Date.now();
    await video.dispose({ signal: controller.signal, timeoutMs: 5_000 });
    expect(Date.now() - begun).toBeLessThan(1_000);
    expect(stopCalls).toBe(1);
  });

  it('ends a stop the provider does not answer at the call timeout, and keeps the recording for the next stop', async () => {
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
            return hang
              ? new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
              : Promise.resolve({ url: 'https://videos.example/slow', mediaType: 'video/mp4' });
          },
        },
      });
    const video = new ProviderVideo(record);
    await video.start(call());
    await expect(video.stop(call(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(stopSignal?.aborted).toBe(true);
    hang = false;
    await expect(video.stop(call())).resolves.toEqual([expect.objectContaining({ url: 'https://videos.example/slow' })]);
  });

  it('keeps the start slot occupied after timeout so a sequential retry waits for the in-flight start and its discard', async () => {
    let starts = 0;
    let resolveFirst!: (recording: LeaseRecording) => void;
    const events: string[] = [];
    const video = new ProviderVideo(() => {
      starts += 1;
      const num = starts;
      events.push(`start-${num}`);
      if (num === 1) {
        return new Promise<LeaseRecording>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve({
        provider: 'browser provider "test"',
        leaseId: 'second',
        recording: {
          startedAt: new Date().toISOString(),
          stop: () => {
            events.push('stop-2');
            return Promise.resolve({ url: 'https://videos.example/2', mediaType: 'video/mp4' });
          },
        },
      });
    });
    await expect(video.start(call(30))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    // Retry while start-1 is still pending: it waits within its budget and never overlaps a second record() call.
    await expect(video.start(call(30))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(starts).toBe(1);
    const retry = video.start(call(2_000));
    resolveFirst({
      provider: 'browser provider "test"',
      leaseId: 'first-late',
      recording: {
        startedAt: new Date().toISOString(),
        stop: () => {
          events.push('discard-1');
          return Promise.resolve({ url: 'https://videos.example/1', mediaType: 'video/mp4' });
        },
      },
    });
    await retry;
    expect(events).toEqual(['start-1', 'discard-1', 'start-2']);
    await expect(video.stop(call())).resolves.toEqual([expect.objectContaining({ url: 'https://videos.example/2' })]);
  });

  it('absorbs temp-dir failures during detached late cleanup without unhandled rejections and retries stop once temp dir recovers', async () => {
    let arrive!: () => void;
    let lateStops = 0;
    const late: LeaseRecording = {
      provider: 'browser provider "test"',
      leaseId: 'late-enoent',
      recording: {
        startedAt: new Date().toISOString(),
        stop: () => {
          lateStops += 1;
          return Promise.resolve({ url: 'https://videos.example/late', mediaType: 'video/mp4' });
        },
      },
    };
    let starts = 0;
    const video = new ProviderVideo(() => {
      starts += 1;
      if (starts === 1) {
        return new Promise((resolve) => {
          arrive = () => resolve(late);
        });
      }
      return Promise.resolve({
        provider: 'browser provider "test"',
        leaseId: 'after-enoent',
        recording: {
          startedAt: new Date().toISOString(),
          stop: () => Promise.resolve({ url: 'https://videos.example/after', mediaType: 'video/mp4' }),
        },
      });
    });
    await expect(video.start(call(30))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = '/nonexistent-e2e-bidi-tmpdir-for-test';
    try {
      arrive();
      // While TMPDIR is unavailable, late stop cannot run so a new start fails instead of overlapping.
      await expect(video.start(call(2_000))).rejects.toMatchObject({ code: 'INVALID_STATE' });
      expect(starts).toBe(1);
    } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
    }
    // Once TMPDIR is restored, the next start confirms late termination and proceeds.
    await video.start(call(2_000));
    expect(lateStops).toBe(1);
    expect(starts).toBe(2);
    await expect(video.stop(call())).resolves.toEqual([expect.objectContaining({ url: 'https://videos.example/after' })]);
  });

  it('reserves the start slot synchronously before stopWithin so concurrent starts never overlap', async () => {
    let starts = 0;
    let active = 0;
    let maxActive = 0;
    let releaseFirstStart!: () => void;
    const video = new ProviderVideo(async () => {
      starts += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      const id = `lease-${starts}`;
      if (starts === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstStart = resolve;
        });
      }
      return {
        provider: 'browser provider "test"',
        leaseId: id,
        recording: {
          startedAt: new Date().toISOString(),
          stop: async () => {
            active -= 1;
            return { url: `https://videos.example/${id}`, mediaType: 'video/mp4' };
          },
        },
      };
    });
    const first = video.start(call());
    const second = video.start(call());
    await expect.poll(() => releaseFirstStart).toBeTypeOf('function');
    expect(starts).toBe(1);
    releaseFirstStart();
    await Promise.all([first, second]);
    expect(starts).toBe(2);
    expect(maxActive).toBe(1);
    await expect(video.stop(call())).resolves.toEqual([expect.objectContaining({ url: 'https://videos.example/lease-2' })]);
  });

  it('bounds late-stop cleanup and reports INVALID_STATE to subsequent starts until the hanging stop confirms', async () => {
    let arrive!: () => void;
    let finishLateStop!: () => void;
    let starts = 0;
    const video = new ProviderVideo(() => {
      starts += 1;
      if (starts === 1) {
        return new Promise((resolve) => {
          arrive = () =>
            resolve({
              provider: 'browser provider "test"',
              leaseId: 'stuck-late',
              recording: {
                startedAt: new Date().toISOString(),
                stop: async () => {
                  await new Promise<void>((resolveStop) => {
                    finishLateStop = resolveStop;
                  });
                  return { url: 'https://videos.example/stuck', mediaType: 'video/mp4' };
                },
              },
            });
        });
      }
      return Promise.resolve({
        provider: 'browser provider "test"',
        leaseId: 'recovered',
        recording: {
          startedAt: new Date().toISOString(),
          stop: () => Promise.resolve({ url: 'https://videos.example/recovered', mediaType: 'video/mp4' }),
        },
      });
    }, 40);
    await expect(video.start(call(20))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    arrive();
    // Next start waits only through the 40ms lateStopMs deadline, then fails fast with INVALID_STATE without calling record() again.
    const begun = Date.now();
    await expect(video.start(call(5_000))).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining('did not confirm stopping') });
    expect(Date.now() - begun).toBeLessThan(1_000);
    expect(starts).toBe(1);
    // Once the hanging stop eventually confirms, subsequent starts recover cleanly.
    finishLateStop();
    await expect.poll(async () => {
      try {
        await video.start(call(2_000));
        return true;
      } catch {
        return false;
      }
    }).toBe(true);
    await expect(video.stop(call())).resolves.toEqual([expect.objectContaining({ url: 'https://videos.example/recovered' })]);
  });

  it('unblocks subsequent starts when a late stop() fulfills after the deadline even if the discarded file is missing', async () => {
    let arrive!: () => void;
    let finishLateStop!: () => void;
    let starts = 0;
    const video = new ProviderVideo(() => {
      starts += 1;
      if (starts === 1) {
        return new Promise((resolve) => {
          arrive = () =>
            resolve({
              provider: 'browser provider "test"',
              leaseId: 'missing-file',
              recording: {
                startedAt: new Date().toISOString(),
                stop: async () => {
                  await new Promise<void>((resolveStop) => {
                    finishLateStop = resolveStop;
                  });
                  // Missing file: artifact validation would fail, but provider stop() itself fulfilled.
                  return { file: 'nonexistent.mp4' };
                },
              },
            });
        });
      }
      return Promise.resolve({
        provider: 'browser provider "test"',
        leaseId: 'next-ok',
        recording: {
          startedAt: new Date().toISOString(),
          stop: () => Promise.resolve({ url: 'https://videos.example/next-ok', mediaType: 'video/mp4' }),
        },
      });
    }, 40);
    await expect(video.start(call(20))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    arrive();
    await expect(video.start(call(5_000))).rejects.toMatchObject({ code: 'INVALID_STATE' });
    finishLateStop();
    await expect
      .poll(async () => {
        try {
          await video.start(call(2_000));
          return true;
        } catch {
          return false;
        }
      })
      .toBe(true);
    await expect(video.stop(call())).resolves.toEqual([expect.objectContaining({ url: 'https://videos.example/next-ok' })]);
  });

  it('keeps a late recording reserved when its stop() rejects and retries until termination is confirmed', async () => {
    let arrive!: () => void;
    let failStop = true;
    let lateStopAttempts = 0;
    let starts = 0;
    const video = new ProviderVideo(() => {
      starts += 1;
      if (starts === 1) {
        return new Promise((resolve) => {
          arrive = () =>
            resolve({
              provider: 'browser provider "test"',
              leaseId: 'flaky-late',
              recording: {
                startedAt: new Date().toISOString(),
                stop: async () => {
                  lateStopAttempts += 1;
                  if (failStop) throw new Error('provider busy');
                  return { url: 'https://videos.example/flaky-late', mediaType: 'video/mp4' };
                },
              },
            });
        });
      }
      return Promise.resolve({
        provider: 'browser provider "test"',
        leaseId: 'after-flaky',
        recording: {
          startedAt: new Date().toISOString(),
          stop: () => Promise.resolve({ url: 'https://videos.example/after-flaky', mediaType: 'video/mp4' }),
        },
      });
    });
    await expect(video.start(call(20))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    arrive();
    await expect.poll(() => lateStopAttempts).toBe(1);
    // While stop() continues rejecting, startVideo does not overlap a second record() call.
    await expect(video.start(call(2_000))).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining('provider busy') });
    expect(starts).toBe(1);
    expect(lateStopAttempts).toBe(2);
    // Once stop() succeeds, stopVideo confirms termination and unblocks a subsequent startVideo.
    failStop = false;
    await expect(video.stop(call(2_000))).resolves.toEqual([]);
    expect(lateStopAttempts).toBe(3);
    await video.start(call(2_000));
    expect(starts).toBe(2);
    await expect(video.stop(call())).resolves.toEqual([expect.objectContaining({ url: 'https://videos.example/after-flaky' })]);
  });

  it('shares an in-flight late-stop retry across callers and keeps its output directory until the provider settles', async () => {
    const firstRecord = deferred<LeaseRecording>();
    const retryStop = deferred();
    let retryDir: string | undefined;
    let stopCalls = 0;
    let starts = 0;
    const video = new ProviderVideo(() => {
      starts += 1;
      if (starts === 1) return firstRecord.promise;
      return Promise.resolve({
        provider: 'browser provider "test"',
        leaseId: 'after-shared',
        recording: {
          startedAt: new Date().toISOString(),
          stop: () => Promise.resolve({ url: 'https://videos.example/after-shared', mediaType: 'video/mp4' }),
        },
      });
    });
    await expect(video.start(call(20))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    firstRecord.resolve({
      provider: 'browser provider "test"',
      leaseId: 'retry-shared',
      recording: {
        startedAt: new Date().toISOString(),
        stop: async ({ dir }: { readonly dir: string }) => {
          stopCalls += 1;
          if (stopCalls === 1) throw new Error('transient');
          retryDir = dir;
          await retryStop.promise;
          // Output directory must still exist while the provider writes its file.
          expect(existsSync(dir)).toBe(true);
          return { url: 'https://videos.example/retry-shared', mediaType: 'video/mp4' };
        },
      },
    });
    await expect.poll(() => stopCalls).toBe(1);
    // First retry caller times out while the provider ignores abort; stop() must remain inFlight and dir intact.
    await expect(video.stop(call(30))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(stopCalls).toBe(2);
    expect(retryDir).toBeDefined();
    expect(existsSync(retryDir!)).toBe(true);
    // A concurrent dispose joins the same in-flight retry rather than calling stop() a third time.
    const disposing = video.dispose({ signal: new AbortController().signal, timeoutMs: 2_000 });
    await Promise.resolve();
    expect(stopCalls).toBe(2);
    retryStop.resolve();
    await disposing;
    expect(stopCalls).toBe(2);
    await expect.poll(() => existsSync(retryDir!)).toBe(false);
  });

  it('makes an ongoing initial late discard visible to disposal and retries once if it rejects', async () => {
    const firstRecord = deferred<LeaseRecording>();
    const initialStop = deferred();
    let stopCalls = 0;
    const video = new ProviderVideo(() => firstRecord.promise, 5_000);
    await expect(video.start(call(20))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    firstRecord.resolve({
      provider: 'browser provider "test"',
      leaseId: 'discard-visible',
      recording: {
        startedAt: new Date().toISOString(),
        stop: async () => {
          stopCalls += 1;
          if (stopCalls === 1) await initialStop.promise;
          return { url: 'https://videos.example/discard-visible', mediaType: 'video/mp4' };
        },
      },
    });
    await expect.poll(() => stopCalls).toBe(1);
    // Dispose starts while the initial discard is still pending: it must join it, not issue a duplicate stop.
    const disposing = video.dispose({ signal: new AbortController().signal, timeoutMs: 2_000 });
    await Promise.resolve();
    expect(stopCalls).toBe(1);
    // When the initial discard rejects, disposal retries once within its budget.
    initialStop.reject(new Error('first stop failed'));
    await disposing;
    expect(stopCalls).toBe(2);
  });
});
