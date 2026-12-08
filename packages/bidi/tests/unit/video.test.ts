import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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

/** A browser that answers each screenshot with `frame` and refuses the mapper's `goog:cdp` commands, recording the methods it was sent. */
function fakeBrowser(frame: string): { connection: BidiConnection; methods: string[] } {
  let receive: (message: string) => void = () => undefined;
  const methods: string[] = [];
  const transport: BidiTransport = {
    send: (message) => {
      const { id, method } = JSON.parse(message) as { id: number; method: string };
      methods.push(method);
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
  return { connection: new BidiConnection(transport), methods };
}

const size = { width: 801, height: 600 };

describe.skipIf(process.platform === 'win32')('Recorder', () => {
  it('captures the shown tab when the mapper serves no screencast, and writes one file', async () => {
    const { connection, methods } = fakeBrowser('<frame>');
    const tab = new Tab(connection, 'tab');
    const artifacts = tempDir();
    const recorder = new Recorder(fakeFfmpeg(), { connection, shown: () => tab, screencast: true }, artifacts, 'video/video.webm', size);
    recorder.start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const segments = await recorder.stop();
    expect(segments).toEqual([{ path: 'video/video.webm', startedAt: expect.any(String) }]);
    expect(methods).toContain('goog:cdp.getSession');
    expect(methods.filter((method) => method === 'browsingContext.captureScreenshot').length).toBeGreaterThan(1);
    const written = readFileSync(path.join(artifacts, 'video/video.webm'), 'utf8');
    // The timeline repeats the last frame for every tick, up to a second past the end.
    expect(written.split('<frame>').length - 1).toBeGreaterThanOrEqual(25);
  });

  it('writes nothing when no tab was shown', async () => {
    const { connection } = fakeBrowser('<frame>');
    const artifacts = tempDir();
    const recorder = new Recorder(fakeFfmpeg(), { connection, shown: () => undefined, screencast: false }, artifacts, 'video/video.webm', size);
    recorder.start();
    expect(await recorder.stop()).toEqual([]);
    expect(existsSync(path.join(artifacts, 'video/video.webm'))).toBe(false);
  });

  it('removes the file of a recording nobody collected', async () => {
    const { connection } = fakeBrowser('<frame>');
    const tab = new Tab(connection, 'tab');
    const artifacts = tempDir();
    const recorder = new Recorder(fakeFfmpeg(), { connection, shown: () => tab, screencast: false }, artifacts, 'video/video.webm', size);
    recorder.start();
    await new Promise((resolve) => setTimeout(resolve, 150));
    await recorder.abandon();
    expect(existsSync(path.join(artifacts, 'video/video.webm'))).toBe(false);
  });
});

describe('ensureFfmpeg', () => {
  it('takes E2E_FFMPEG_PATH first', async () => {
    expect(await ensureFfmpeg({ E2E_FFMPEG_PATH: '/opt/ffmpeg' }, new AbortController().signal)).toBe('/opt/ffmpeg');
  });
});
