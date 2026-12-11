import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sleep } from '@e2e-dev/core/engine';
import { ensureFfmpeg } from '../../src/ffmpeg.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { Tab } from '../../src/tab.ts';
import { Recorder } from '../../src/video.ts';

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bidi-video-test-'));
  scratch.push(dir);
  return dir;
}

/** An ffmpeg stand-in that writes what it reads to its last argument, the output file. */
function fakeFfmpeg(): string {
  const file = path.join(tempDir(), 'ffmpeg');
  writeFileSync(file, '#!/bin/sh\nfor last; do :; done\ncat > "$last"\n');
  chmodSync(file, 0o755);
  return file;
}

/** A browser that answers each screenshot with `frame` and refuses the mapper's `goog:cdp` commands, recording the methods it was sent and the screenshots' formats. */
function fakeBrowser(frame: string): { connection: BidiConnection; methods: string[]; formats: unknown[] } {
  let receive: (message: string) => void = () => undefined;
  const methods: string[] = [];
  const formats: unknown[] = [];
  const transport: BidiTransport = {
    send: (message) => {
      const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { format?: unknown } };
      methods.push(method);
      if (method === 'browsingContext.captureScreenshot') formats.push(params.format);
      const answer = method.startsWith('goog:cdp.')
        ? { type: 'error', id, error: 'unknown command', message: method }
        : { type: 'success', id, result: method === 'browsingContext.captureScreenshot' ? { data: Buffer.from(frame).toString('base64') } : {} };
      setTimeout(() => receive(JSON.stringify(answer)), 5);
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return { connection: new BidiConnection(transport), methods, formats };
}

const size = { width: 801, height: 600 };

describe.skipIf(process.platform === 'win32')('Recorder', () => {
  it('captures the shown tab when the mapper serves no screencast, and writes one file', async () => {
    const { connection, methods } = fakeBrowser('<frame>');
    const tab = new Tab(connection, 'tab');
    const dir = tempDir();
    const recorder = new Recorder(fakeFfmpeg(), { connection, shown: () => tab, screencast: true }, dir, 'video/video.webm', size);
    recorder.start();
    await sleep(300);
    const segments = await recorder.stop();
    expect(segments).toEqual([{ file: path.join(dir, 'video/video.webm'), startedAt: expect.any(String) }]);
    expect(methods).toContain('goog:cdp.getSession');
    expect(methods.filter((method) => method === 'browsingContext.captureScreenshot').length).toBeGreaterThan(1);
    const written = readFileSync(path.join(dir, 'video/video.webm'), 'utf8');
    // The timeline repeats the last frame for every tick, up to a second past the end.
    expect(written.split('<frame>').length - 1).toBeGreaterThanOrEqual(25);
  });

  it('sends no second screenshot while the browser has not answered the first', async () => {
    let receive: (message: string) => void = () => undefined;
    const methods: string[] = [];
    const transport: BidiTransport = {
      send: (message) => {
        const { id, method } = JSON.parse(message) as { id: number; method: string };
        methods.push(method);
        // Screenshots go unanswered, as in a browser whose renderer hung.
        if (method === 'browsingContext.captureScreenshot') return;
        const answer = method.startsWith('goog:cdp.') ? { type: 'error', id, error: 'unknown command', message: method } : { type: 'success', id, result: {} };
        setTimeout(() => receive(JSON.stringify(answer)), 5);
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const connection = new BidiConnection(transport);
    const tab = new Tab(connection, 'tab');
    const recorder = new Recorder(fakeFfmpeg(), { connection, shown: () => tab, screencast: true }, tempDir(), 'video/video.webm', size);
    const screenshots = (): number => methods.filter((method) => method === 'browsingContext.captureScreenshot').length;
    recorder.start();
    await sleep(500);
    expect(screenshots()).toBe(1);
    // Past two capture timeouts, each of which used to send another screenshot beside the unanswered one.
    await sleep(4_000);
    expect(screenshots()).toBe(1);
    await recorder.abandon();
  }, 15_000);

  it('falls back to polling when Page.startScreencast hangs past the capture timeout', async () => {
    let receive: (message: string) => void = () => undefined;
    const methods: string[] = [];
    const transport: BidiTransport = {
      send: (message) => {
        const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { method?: string } };
        methods.push(method);
        if (method === 'goog:cdp.sendCommand' && params.method === 'Page.startScreencast') return;
        const result = method === 'goog:cdp.getSession' ? { session: 'cdp-1' } : method === 'browsingContext.captureScreenshot' ? { data: Buffer.from('<frame>').toString('base64') } : {};
        setTimeout(() => receive(JSON.stringify({ type: 'success', id, result })), 5);
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const connection = new BidiConnection(transport);
    const tab = new Tab(connection, 'tab');
    const dir = tempDir();
    const recorder = new Recorder(fakeFfmpeg(), { connection, shown: () => tab, screencast: true }, dir, 'video/video.webm', size);
    recorder.start();
    await sleep(2_500);
    const segments = await recorder.stop();
    expect(segments).toHaveLength(1);
    expect(methods).toContain('browsingContext.captureScreenshot');
  }, 15_000);

  it('captures each frame at the quality given, 90 by default', async () => {
    for (const [quality, expected] of [[undefined, 0.9], [40, 0.4]] as const) {
      const { connection, formats } = fakeBrowser('<frame>');
      const tab = new Tab(connection, 'tab');
      const recorder = new Recorder(fakeFfmpeg(), { connection, shown: () => tab, screencast: false }, tempDir(), 'video/video.webm', size, quality);
      recorder.start();
      await sleep(150);
      await recorder.stop();
      expect(formats.length).toBeGreaterThan(0);
      expect(new Set(formats.map((format) => JSON.stringify(format)))).toEqual(new Set([JSON.stringify({ type: 'image/jpeg', quality: expected })]));
    }
  });

  it('asks the DevTools screencast for frames of the size and quality given, encodes them, and acknowledges each frame', async () => {
    let receive: (message: string) => void = () => undefined;
    const started: unknown[] = [];
    const acked: unknown[] = [];
    const transport: BidiTransport = {
      send: (message) => {
        const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { method?: string; params?: unknown; session?: string } };
        if (method === 'goog:cdp.sendCommand' && params.method === 'Page.startScreencast') {
          started.push(params.params);
          setTimeout(() => {
            receive(JSON.stringify({ type: 'success', id, result: {} }));
            // Frame for another session must be ignored; matching session frame must be encoded and acked.
            receive(
              JSON.stringify({
                type: 'event',
                method: 'goog:cdp.Page.screencastFrame',
                params: { session: 'cdp-other', params: { data: Buffer.from('<wrong-session>').toString('base64'), sessionId: 99 } },
              }),
            );
            receive(
              JSON.stringify({
                type: 'event',
                method: 'goog:cdp.Page.screencastFrame',
                params: { session: 'cdp-1', params: { data: Buffer.from('<cdp-frame>').toString('base64'), sessionId: 7 } },
              }),
            );
          }, 5);
          return;
        }
        if (method === 'goog:cdp.sendCommand' && params.method === 'Page.screencastFrameAck') {
          acked.push({ session: params.session, params: params.params });
        }
        const result = method === 'goog:cdp.getSession' ? { session: 'cdp-1' } : method === 'browsingContext.captureScreenshot' ? { data: Buffer.from('<snap>').toString('base64') } : {};
        setTimeout(() => receive(JSON.stringify({ type: 'success', id, result })), 5);
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const connection = new BidiConnection(transport);
    const tab = new Tab(connection, 'tab');
    const dir = tempDir();
    const recorder = new Recorder(fakeFfmpeg(), { connection, shown: () => tab, screencast: true }, dir, 'video/video.webm', { width: 641, height: 360 }, 55);
    recorder.start();
    await sleep(150);
    const segments = await recorder.stop();
    expect(started).toEqual([{ format: 'jpeg', quality: 55, maxWidth: 640, maxHeight: 360 }]);
    expect(acked).toEqual([{ session: 'cdp-1', params: { sessionId: 7 } }]);
    expect(segments).toHaveLength(1);
    const written = readFileSync(segments[0]!.file, 'utf8');
    expect(written).toContain('<cdp-frame>');
    expect(written).not.toContain('<wrong-session>');
  });

  it('writes nothing when no tab was shown', async () => {
    const { connection } = fakeBrowser('<frame>');
    const dir = tempDir();
    const recorder = new Recorder(fakeFfmpeg(), { connection, shown: () => undefined, screencast: false }, dir, 'video/video.webm', size);
    recorder.start();
    expect(await recorder.stop()).toEqual([]);
    expect(existsSync(path.join(dir, 'video/video.webm'))).toBe(false);
  });

  it('removes the file of a recording nobody collected', async () => {
    const { connection } = fakeBrowser('<frame>');
    const tab = new Tab(connection, 'tab');
    const dir = tempDir();
    const recorder = new Recorder(fakeFfmpeg(), { connection, shown: () => tab, screencast: false }, dir, 'video/video.webm', size);
    recorder.start();
    await sleep(150);
    await recorder.abandon();
    expect(existsSync(path.join(dir, 'video/video.webm'))).toBe(false);
  });

  it('captures the newly shown tab on immediate stop before the follow tick', async () => {
    let receive: (message: string) => void = () => undefined;
    const capturedContexts: string[] = [];
    const transport: BidiTransport = {
      send: (message) => {
        const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { context?: string } };
        if (method === 'browsingContext.captureScreenshot' && params.context !== undefined) {
          capturedContexts.push(params.context);
          const payload = params.context === 'tab-1' ? '<tab-1>' : '<tab-2>';
          setTimeout(() => receive(JSON.stringify({ type: 'success', id, result: { data: Buffer.from(payload).toString('base64') } })), 5);
          return;
        }
        setTimeout(() => receive(JSON.stringify({ type: 'success', id, result: {} })), 5);
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const connection = new BidiConnection(transport);
    const tab1 = new Tab(connection, 'tab-1');
    const tab2 = new Tab(connection, 'tab-2');
    let active: Tab = tab1;
    const dir = tempDir();
    const recorder = new Recorder(fakeFfmpeg(), { connection, shown: () => active, screencast: false }, dir, 'video/video.webm', size);
    recorder.start();
    await sleep(60);
    active = tab2;
    const segments = await recorder.stop();
    expect(segments).toHaveLength(1);
    expect(capturedContexts.at(-1)).toBe('tab-2');
    expect(readFileSync(segments[0]!.file, 'utf8')).toContain('<tab-2>');
  });

  it('fails and deletes a partial file when ffmpeg exits non-zero', async () => {
    const { connection } = fakeBrowser('<frame>');
    const tab = new Tab(connection, 'tab');
    const dir = tempDir();
    const broken = path.join(tempDir(), 'ffmpeg-fail');
    writeFileSync(broken, '#!/bin/sh\nfor last; do :; done\nprintf "partial" > "$last"\necho "boom" >&2\nexit 1\n');
    chmodSync(broken, 0o755);
    const recorder = new Recorder(broken, { connection, shown: () => tab, screencast: false }, dir, 'video/video.webm', size);
    recorder.start();
    await sleep(100);
    await expect(recorder.stop()).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(existsSync(path.join(dir, 'video/video.webm'))).toBe(false);
  });
});

describe('ensureFfmpeg', () => {
  it('takes E2E_FFMPEG_PATH first', async () => {
    expect(await ensureFfmpeg({ E2E_FFMPEG_PATH: '/opt/ffmpeg' }, new AbortController().signal)).toBe('/opt/ffmpeg');
  });
});
