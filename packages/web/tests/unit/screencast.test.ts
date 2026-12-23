
import type { Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import type { EngineFrame } from '@e2e-dev/core/engine';
import type { Session } from '../../src/chromium/cdp/connection.ts';
import { chromiumLiveFrames, sessionScreencast } from '../../src/chromium/screencast.ts';
import { screencastOf, withLiveFrames } from '../../src/screencast.ts';
import type { AttemptVideo } from '../../src/video.ts';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x20, 0x03, 0x01, 0x22, 0x00]);

function playwrightPage(initial = { width: 1000, height: 500 }, browserName = 'chromium') {
  let viewport = initial;
  const starts: { path?: string; size?: { width: number; height: number }; fps?: number }[] = [];
  const fail = { record: false, stream: false };
  let running = false;
  let lateAcks = false;
  let deliver: ((frame: { data: Buffer; viewportWidth: number; timestamp: number }) => void) | undefined;
  const page = {
    context: () => ({
      browser: () => ({ browserType: () => ({ name: () => browserName }) }),
      cookies: async () => {
        lateAcks = false;
        return [];
      },
    }),
    viewportSize: () => viewport,
    isClosed: () => false,
    screencast: {
      start: async (options: {
        path?: string;
        size?: { width: number; height: number };
        fps?: number;
        onFrame?: (frame: { data: Buffer; viewportWidth: number; timestamp: number }) => void;
      }) => {
        if (running) throw new Error('screencast already running');
        if (options.fps !== undefined && !Number.isInteger(options.fps)) throw new Error(`expected integer, got float ${options.fps}`);
        if (options.path === undefined ? fail.stream : fail.record) throw new Error('start failed');
        if (lateAcks) throw new Error('a late ack of the stopped screencast stalls this one');
        const { path, size, fps, onFrame } = options;
        starts.push({ ...(path === undefined ? {} : { path }), ...(size === undefined ? {} : { size }), ...(fps === undefined ? {} : { fps }) });
        deliver = onFrame;
        running = true;
      },
      stop: async () => {
        running = false;
        deliver = undefined;
        lateAcks = browserName === 'firefox';
      },
    },
  } as unknown as Page;
  const resize = (size: { width: number; height: number }): void => {
    viewport = size;
  };
  const paint = (): void => {
    deliver?.({ data: JPEG, viewportWidth: viewport.width, timestamp: Date.now() });
  };
  return { page, starts, fail, resize, paint, isRunning: () => running };
}

const noVideo: AttemptVideo = {
  arm: async () => undefined,
  pageOpened: async () => undefined,
  pageClosing: async () => undefined,
  pageClosed: async () => undefined,
  stop: async () => [],
  abandon: async () => undefined,
};

const recording = { path: '/tmp/video.webm', size: { width: 640, height: 480 }, frame: () => undefined };

describe('Playwright page screencast', () => {
  it('starts a stream at a whole frame rate and an even size, whatever the reader asked', async () => {
    const { page, starts } = playwrightPage();
    const framed = withLiveFrames(noVideo);
    await framed.pageOpened(page);
    await framed.startFrames({ maxFps: 7.5, maxLongSide: 333, onFrame: () => undefined });
    expect(starts).toEqual([{ size: { width: 332, height: 166 }, fps: 8 }]);
  });

  it('keeps a running stream when a recording fails to start', async () => {
    const { page, starts, fail, isRunning } = playwrightPage();
    const framed = withLiveFrames(noVideo);
    await framed.pageOpened(page);
    await framed.startFrames({ onFrame: () => undefined });
    fail.record = true;
    await expect(screencastOf(page).record(recording)).rejects.toThrow('start failed');
    expect(isRunning()).toBe(true);
    expect(starts.map((start) => start.path)).toEqual([undefined, undefined]);
  });

  it('ends a recording when the stream cannot restart after it, and errors the stream', async () => {
    const { page, starts, fail, isRunning } = playwrightPage();
    const framed = withLiveFrames(noVideo);
    await framed.pageOpened(page);
    const errors: unknown[] = [];
    await framed.startFrames({ onFrame: () => undefined, onError: (cause) => errors.push(cause) });
    await screencastOf(page).record(recording);
    fail.stream = true;
    await expect(screencastOf(page).unrecord()).resolves.toBeUndefined();
    expect(errors).toEqual([new Error('start failed')]);
    expect(isRunning()).toBe(false);
    expect(starts.map((start) => start.path)).toEqual([undefined, '/tmp/video.webm']);
  });

  it('asks for at least 10 pixels a side, the least Firefox accepts', async () => {
    const { page, starts } = playwrightPage();
    const framed = withLiveFrames(noVideo);
    await framed.pageOpened(page);
    await framed.startFrames({ maxLongSide: 1, onFrame: () => undefined });
    await framed.startFrames({ maxLongSide: 16, onFrame: () => undefined });
    expect(starts).toEqual([{ size: { width: 10, height: 10 } }, { size: { width: 16, height: 10 } }]);
  });

  it('starts again on Firefox only after the browser took the stopped screencast\'s last ack', async () => {
    const { page, starts, resize } = playwrightPage(undefined, 'firefox');
    const framed = withLiveFrames(noVideo);
    await framed.pageOpened(page);
    const errors: unknown[] = [];
    const options = { onFrame: () => undefined, onError: (cause: unknown) => errors.push(cause) };
    await framed.startFrames(options);
    resize({ width: 600, height: 800 });
    await framed.viewportChanged(page);
    await framed.stopFrames();
    await framed.startFrames(options);
    expect(errors).toEqual([]);
    expect(starts).toHaveLength(3);
  });

  it('restarts a stream at the new viewport, clears cached frames, and leaves a recording running until it ends', async () => {
    const { page, starts, fail, resize, paint, isRunning } = playwrightPage();
    const framed = withLiveFrames(noVideo);
    await framed.pageOpened(page);
    const errors: unknown[] = [];
    let clears = 0;
    await framed.startFrames({
      onFrame: () => undefined,
      onClear: () => {
        clears += 1;
      },
      onError: (cause) => errors.push(cause),
    });
    resize({ width: 600, height: 800 });
    await framed.viewportChanged(page);
    expect(clears).toBe(1);
    expect(starts).toEqual([{ size: { width: 1000, height: 500 } }, { size: { width: 600, height: 800 } }]);

    starts.length = 0;
    await screencastOf(page).record(recording);
    paint();
    await framed.stopFrames();
    resize({ width: 1200, height: 900 });
    await framed.viewportChanged(page);
    expect(starts).toEqual([{ path: recording.path, size: recording.size }]);
    const reattached: EngineFrame[] = [];
    await framed.startFrames({ onFrame: (frame) => reattached.push(frame), onError: (cause) => errors.push(cause) });
    expect(reattached).toEqual([]);
    paint();
    expect(reattached).toHaveLength(1);
    await screencastOf(page).unrecord();
    expect(starts.at(-1)).toEqual({ size: { width: 1200, height: 900 } });

    expect(errors).toEqual([]);
    fail.stream = true;
    await framed.viewportChanged(page);
    expect(errors).toEqual([new Error('start failed')]);
    expect(isRunning()).toBe(false);
  });
});

function chromiumSession() {
  const listeners = new Set<(event: unknown) => void>();
  const session = {
    send: async () => ({}),
    on: (_event: string, handler: (event: unknown) => void) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  } as unknown as Session;
  const paint = (): void => {
    const event = { data: JPEG.toString('base64'), metadata: { deviceWidth: 32, timestamp: Date.now() / 1000 }, sessionId: 1 };
    for (const listener of listeners) listener(event);
  };
  return { session, paint };
}

describe('Chromium page screencast', () => {
  it('hands a video only frames of the screencast started at its settings', async () => {
    const { session, paint } = chromiumSession();
    const frames = chromiumLiveFrames();
    const streamed: EngineFrame[] = [];
    await frames.follow(session, async () => undefined);
    await frames.start({ onFrame: (frame) => streamed.push(frame) });
    const encoded: Buffer[] = [];
    const recorded = sessionScreencast(session).record({
      params: { format: 'jpeg', quality: 90, maxWidth: 640, maxHeight: 480 },
      frame: async (jpeg) => {
        encoded.push(jpeg);
      },
    });
    paint();
    await recorded;
    expect(encoded).toHaveLength(0);
    paint();
    expect(encoded).toHaveLength(1);
    expect(streamed).toHaveLength(2);
  });

  it('pushes a seeded still to an already-attached stream on a quiet tab', async () => {
    const { session } = chromiumSession();
    const frames = chromiumLiveFrames();
    const streamed: EngineFrame[] = [];
    await frames.follow(session, async () => undefined);
    await frames.start({ onFrame: (frame) => streamed.push(frame) });
    sessionScreencast(session).seed(JPEG, 32);
    expect(streamed).toHaveLength(1);
    sessionScreencast(session).seed(JPEG, 32);
    expect(streamed).toHaveLength(1);
  });

  it('clears cached frames and reports an error to active streams when the browser disconnects', async () => {
    const { session, paint } = chromiumSession();
    const frames = chromiumLiveFrames();
    const streamed: EngineFrame[] = [];
    const errors: unknown[] = [];
    let cleared = 0;
    await frames.follow(session, async () => undefined);
    await frames.start({
      onFrame: (frame) => streamed.push(frame),
      onClear: () => {
        cleared += 1;
      },
      onError: (cause) => errors.push(cause),
    });
    paint();
    expect(streamed).toHaveLength(1);

    const failure = new Error('browser disconnected while streaming live frames');
    frames.disconnect(failure);
    expect(cleared).toBe(1);
    expect(errors).toEqual([failure]);
    paint();
    expect(streamed).toHaveLength(1);
  });
});
