/**
 * A recording of one context: the frames of whichever tab is shown, JPEGs
 * encoded to one VP9 webm by ffmpeg (`ffmpeg.ts`), as `@e2e-dev/electron`
 * records its windows (`packages/electron/src/video.ts`). WebDriver BiDi has
 * no screencast, so the frames come one of two ways:
 *
 * - On Chromium, the DevTools screencast of the tab (`Page.startScreencast`),
 *   reached through the chromium-bidi mapper's `goog:cdp` commands and
 *   events: a frame each time the page paints.
 * - On Firefox, or when the mapper does not answer those, a JPEG screenshot
 *   of the tab (`browsingContext.captureScreenshot`) several times a second.
 *
 * The file outlives a tab: when another tab is shown (a popup the test
 * switched to, a restart, a cleared state) the recording moves to it, and
 * the gap holds the last frame. A video is not masked: as on `@e2e-dev/web`,
 * a recording the user turns on shows what the screen showed.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { EngineError, sleep } from '@e2e-dev/core/engine';
import { answerOr, answerWithin } from './budget.ts';
import type { BidiConnection } from './protocol/connection.ts';
import type { Tab } from './tab.ts';

/** Frames a second of the encoded video. */
const FPS = 25;
/** JPEG quality of each frame, 0 to 100, when `bidi({ screencast })` names none. */
const JPEG_QUALITY = 90;
/** How often a polled tab is captured: at most this often, and never two captures at once. */
const POLL_INTERVAL_MS = 100;
/** How often the recording checks which tab is shown. */
const FOLLOW_INTERVAL_MS = 200;
/** How long one capture may take before the recording moves on without it. */
const CAPTURE_TIMEOUT_MS = 2_000;
/** How long the last frame holds past the end: a viewer needs a moment on the final screen. */
const FRAME_GRACE_MS = 1_000;
/** How long ffmpeg gets to take the queued frames and write the file before it is killed. */
const CLOSE_TIMEOUT_MS = 10_000;
/** How much of ffmpeg's error output a failed encode reports. */
const STDERR_TAIL = 2_000;
/** How long the end of a recording waits for a tab switch in progress. */
const SWITCH_WAIT_MS = 2_000;
/** The mapper's event for a DevTools screencast frame, which `session.subscribe` names. */
const SCREENCAST_FRAME = 'goog:cdp.Page.screencastFrame';

interface Size {
  readonly width: number;
  readonly height: number;
}

/** One finalized video file on disk, ready to hand to core as a `Blob`. */
export interface RecordedVideo {
  readonly file: string;
  readonly startedAt: string;
}

/** What the recording reads of the surface. */
export interface RecordingHost {
  readonly connection: BidiConnection;
  /** The tab `screen` shows now, if any. */
  shown(): Tab | undefined;
  /** Whether to try the DevTools screencast first: Chromium's mapper serves it. */
  readonly screencast: boolean;
}

/** The tab being recorded, and how to stop recording it. */
interface Source {
  readonly tab: Tab;
  stop(): Promise<void>;
}

/** Connections that subscribed to screencast frames already. */
const subscribed = new WeakSet<BidiConnection>();

export class Recorder {
  private encoder: FrameEncoder | undefined;
  private startedAt: string | undefined;
  private source: Source | undefined;
  /** Tab switches run one at a time; a check while one runs waits for the next tick. */
  private switching: Promise<void> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  /** Whether the mapper answered the screencast: once it did not, every tab is polled. */
  private screencast: boolean;
  private readonly absolute: string;
  private readonly size: Size;

  /** `relative` is the file under `dir`; `size` the video's, in pixels, made even; `quality` each frame's JPEG quality, 0 to 100. */
  constructor(
    private readonly ffmpeg: string,
    private readonly host: RecordingHost,
    dir: string,
    private readonly relative: string,
    size: Size,
    private readonly quality: number = JPEG_QUALITY,
  ) {
    this.absolute = path.join(dir, relative);
    this.screencast = host.screencast;
    // Even sides: the encoder's pixel format halves them.
    this.size = { width: Math.max(2, Math.floor(size.width / 2) * 2), height: Math.max(2, Math.floor(size.height / 2) * 2) };
  }

  /** Starts recording the shown tab, and follows the tab shown from then on. */
  start(): void {
    this.follow();
    this.timer = setInterval(() => this.follow(), FOLLOW_INTERVAL_MS);
  }

  private follow(): void {
    if (this.stopped || this.switching !== undefined) return;
    const tab = this.host.shown();
    if (this.source !== undefined && this.source.tab === tab && !tab.closed) return;
    this.switching = this.switchTo(tab === undefined || tab.closed ? undefined : tab)
      .catch(() => undefined)
      .finally(() => {
        this.switching = undefined;
      });
  }

  private async switchTo(tab: Tab | undefined): Promise<void> {
    const before = this.source;
    this.source = undefined;
    await before?.stop();
    if (this.stopped || tab === undefined) return;
    if (this.encoder === undefined) {
      mkdirSync(path.dirname(this.absolute), { recursive: true });
      this.startedAt = new Date().toISOString();
      this.encoder = new FrameEncoder(this.ffmpeg, this.size, this.absolute);
    }
    const encoder = this.encoder;
    let source = this.screencast ? await screencastSource(this.host.connection, tab, encoder, this.size, this.quality) : undefined;
    const usedScreencast = source !== undefined;
    if (this.screencast && !usedScreencast && !tab.closed) this.screencast = false;
    source ??= pollSource(this.host.connection, tab, encoder, this.quality);
    // The recording ended while the source started: it feeds no encoder that closed.
    if (this.stopped) {
      await source.stop();
      return;
    }
    this.source = source;
    // A screencast sends a frame only when the page paints; `pollSource` already captures immediately.
    if (usedScreencast) await this.snap();
  }

  /** Adds the shown tab as it stands: a screencast sends a frame only when the page paints. */
  private async snap(tab: Tab | undefined = this.source?.tab): Promise<void> {
    const { encoder } = this;
    if (tab === undefined || encoder === undefined || tab.closed) return;
    const shot = await answerWithin(capture(this.host.connection, tab, this.quality), CAPTURE_TIMEOUT_MS).catch(() => undefined);
    if (shot !== undefined) await encoder.frame(shot);
  }

  /** Ends the recording and returns its file, or nothing when no tab was ever shown. */
  async stop(): Promise<readonly RecordedVideo[]> {
    return await this.withinCloseTime(async () => {
      await this.settle();
      const shown = this.host.shown();
      const current = shown !== undefined && !shown.closed ? shown : undefined;
      const { source } = this;
      if (this.encoder === undefined && current !== undefined) {
        mkdirSync(path.dirname(this.absolute), { recursive: true });
        this.startedAt = new Date().toISOString();
        this.encoder = new FrameEncoder(this.ffmpeg, this.size, this.absolute);
      }
      const { encoder, startedAt } = this;
      if (encoder === undefined || startedAt === undefined) return [];
      try {
        if (source !== undefined && source.tab !== current) await source.stop();
        await this.snap(current);
        if (source !== undefined && source.tab === current) await source.stop();
      } finally {
        this.source = undefined;
        await encoder.close().catch((cause: unknown) => {
          // What ffmpeg wrote before it failed still plays; an empty file is no video.
          if ((statSync(this.absolute, { throwIfNoEntry: false })?.size ?? 0) > 0) return;
          rmSync(this.absolute, { force: true });
          throw new EngineError('ENGINE_FAILURE', `the video ${this.relative} could not be finalized: ${cause instanceof Error ? cause.message : String(cause)}`, { retryable: false, cause });
        });
      }
      return existsSync(this.absolute) ? [{ file: this.absolute, startedAt }] : [];
    });
  }

  /** Ends a recording nobody collects: the file it wrote is removed. */
  async abandon(): Promise<void> {
    await this.withinCloseTime(async () => {
      await this.settle();
      await this.source?.stop();
      this.source = undefined;
      await this.encoder?.abort();
    });
  }

  /** Stops following tabs, after the switch in progress, for at most `SWITCH_WAIT_MS`: one that answers later backs out (`stopped`). */
  private async settle(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    if (this.switching !== undefined) await answerWithin(this.switching, SWITCH_WAIT_MS);
    this.stopped = true;
  }

  /** Runs the end of a recording with the encoder killed once it has had `CLOSE_TIMEOUT_MS`: an ffmpeg that stops reading holds every frame's write. */
  private async withinCloseTime<T>(end: () => Promise<T>): Promise<T> {
    const stuck = setTimeout(() => this.encoder?.kill(), CLOSE_TIMEOUT_MS);
    try {
      return await end();
    } finally {
      clearTimeout(stuck);
    }
  }
}

/** A JPEG screenshot of the tab's viewport at `quality` (0 to 100; BiDi takes 0 to 1). */
async function capture(connection: BidiConnection, tab: Tab, quality: number): Promise<Buffer> {
  const { data } = await connection.send('browsingContext.captureScreenshot', { context: tab.context, format: { type: 'image/jpeg', quality: quality / 100 } });
  return Buffer.from(data, 'base64');
}

/** Records a tab by capturing it every `POLL_INTERVAL_MS`, one capture at a time, and none beside one the browser has not answered. */
function pollSource(connection: BidiConnection, tab: Tab, encoder: FrameEncoder, quality: number): Source {
  const stopped = new AbortController();
  // The capture in flight: one the browser has not answered is waited on again, never sent a second time beside it.
  let inFlight: Promise<Buffer | undefined> | undefined;
  const loop = (async () => {
    while (!stopped.signal.aborted && !tab.closed) {
      const began = Date.now();
      inFlight ??= capture(connection, tab, quality)
        .catch(() => undefined)
        .finally(() => {
          inFlight = undefined;
        });
      const shot = await answerWithin(inFlight, CAPTURE_TIMEOUT_MS);
      if (stopped.signal.aborted) return;
      if (shot !== undefined) await encoder.frame(shot);
      await sleep(Math.max(1, POLL_INTERVAL_MS - (Date.now() - began)));
    }
  })().catch(() => undefined);
  return {
    tab,
    stop: async () => {
      stopped.abort();
      await answerWithin(loop, CAPTURE_TIMEOUT_MS);
    },
  };
}

/**
 * Records a tab through the DevTools screencast the chromium-bidi mapper
 * passes through, or undefined when the mapper or the tab does not take it.
 * Each frame is acknowledged once the encoder took it, so the tab sends no
 * faster than ffmpeg encodes.
 */
async function screencastSource(connection: BidiConnection, tab: Tab, encoder: FrameEncoder, size: Size, quality: number): Promise<Source | undefined> {
  const cdp = (method: string, params: object, session: string): Promise<unknown> => connection.sendExtension('goog:cdp.sendCommand', { method, params, session });
  const bounded = async <T>(work: Promise<T>): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false }> => {
    const sentinel = Symbol('timeout');
    const result = await answerOr<T | typeof sentinel>(work, CAPTURE_TIMEOUT_MS, sentinel);
    return result === sentinel ? { ok: false } : { ok: true, value: result };
  };
  let session: string | undefined;
  try {
    if (!subscribed.has(connection)) {
      const sub = await bounded(connection.send('session.subscribe', { events: [SCREENCAST_FRAME] }));
      if (!sub.ok) return undefined;
      subscribed.add(connection);
    }
    const got = await bounded(connection.sendExtension('goog:cdp.getSession', { context: tab.context }));
    if (!got.ok) return undefined;
    const answer = got.value;
    session = typeof answer === 'object' && answer !== null && 'session' in answer && typeof answer.session === 'string' ? answer.session : undefined;
  } catch {
    return undefined;
  }
  if (session === undefined) return undefined;
  const cdpSession = session;
  const off = connection.onExtension(SCREENCAST_FRAME, (event) => {
    const frame = screencastFrame(event);
    if (frame === undefined || frame.session !== cdpSession) return;
    const ack = (): Promise<unknown> => cdp('Page.screencastFrameAck', { sessionId: frame.ack }, cdpSession);
    void encoder.frame(Buffer.from(frame.data, 'base64')).then(ack).catch(() => undefined);
  });
  try {
    const starting = cdp('Page.startScreencast', { format: 'jpeg', quality, maxWidth: size.width, maxHeight: size.height }, cdpSession);
    const started = await bounded(starting);
    if (!started.ok) {
      off();
      // A start the mapper answers after the timeout still runs in Chromium, so stop it.
      void starting.then(() => cdp('Page.stopScreencast', {}, cdpSession)).catch(() => undefined);
      return undefined;
    }
  } catch {
    off();
    return undefined;
  }
  return {
    tab,
    stop: async () => {
      off();
      await answerWithin(cdp('Page.stopScreencast', {}, cdpSession), CAPTURE_TIMEOUT_MS);
    },
  };
}

/** A `goog:cdp.Page.screencastFrame` event's frame: the DevTools session it came from, its base64 JPEG, and the number its acknowledgement names. */
function screencastFrame(event: unknown): { readonly session: string; readonly data: string; readonly ack: number } | undefined {
  if (typeof event !== 'object' || event === null || !('session' in event) || !('params' in event)) return undefined;
  const { session, params } = event;
  if (typeof session !== 'string' || typeof params !== 'object' || params === null || !('data' in params) || !('sessionId' in params)) return undefined;
  const { data, sessionId } = params;
  return typeof data === 'string' && typeof sessionId === 'number' ? { session, data, ack: sessionId } : undefined;
}

/**
 * Encodes JPEG frames to a constant-rate VP9 webm with ffmpeg, as
 * `@e2e-dev/electron`'s encoder does. The output is a timeline of `FPS`
 * ticks from the encoder's start: a frame takes the tick it arrives in, a
 * tick a frame already took leaves the newer one for the next, and a tick
 * with no new frame repeats the last. A frame of another size (a tab of
 * another viewport, a dense display) is scaled down to fit and padded.
 * Writes are serialized through ffmpeg's drain cycle.
 */
class FrameEncoder {
  private readonly process: ChildProcess;
  private last: Buffer | undefined;
  private written = 0;
  private readonly startedAt = performance.now();
  private writing: Promise<void> = Promise.resolve();
  private stderr = '';
  private failure: Error | undefined;
  private readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(
    ffmpeg: string,
    readonly size: Size,
    private readonly output: string,
  ) {
    const { width, height } = size;
    const args = [
      '-loglevel', 'error',
      '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', 'pipe:0',
      '-y', '-an',
      '-c:v', 'libvpx-vp9', '-qmin', '0', '-qmax', '50', '-crf', '8', '-deadline', 'realtime', '-cpu-used', '8',
      '-b:v', '1M', '-row-mt', '1',
      '-vf', `scale=w='min(iw,${width})':h='min(ih,${height})':force_original_aspect_ratio=decrease,pad=${width}:${height}:0:0:gray,format=yuv420p`,
      output,
    ];
    this.process = spawn(ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    this.process.stderr?.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-STDERR_TAIL);
    });
    this.process.on('error', (cause) => {
      this.failure ??= cause;
    });
    this.process.stdin?.on('error', (cause) => {
      this.failure ??= cause;
    });
    this.exited = new Promise((resolve) => {
      this.process.once('error', () => resolve({ code: null, signal: null }));
      this.process.once('close', (code, signal) => resolve({ code, signal }));
    });
  }

  /** Takes the next frame; resolves once the encoder took every frame up to it. */
  frame(jpeg: Buffer): Promise<void> {
    const due = this.due(0);
    this.fill(due);
    if (this.written === due) this.write(jpeg);
    this.last = jpeg;
    return this.writing;
  }

  /**
   * Holds the last frame until now and a moment past it, then closes the
   * input and resolves once ffmpeg wrote the file. A recording that never
   * got a frame writes none.
   */
  async close(): Promise<void> {
    if (this.last === undefined) {
      await this.abort();
      return;
    }
    const timer = setTimeout(() => this.process.kill('SIGKILL'), CLOSE_TIMEOUT_MS);
    this.fill(this.due(FRAME_GRACE_MS));
    await Promise.race([this.writing, this.exited]);
    this.process.stdin?.end();
    const { code, signal } = await this.exited.finally(() => clearTimeout(timer));
    if (this.failure !== undefined) throw new Error(`ffmpeg failed: ${this.failure.message}`);
    if (code !== 0) throw new Error(`ffmpeg ${signal === null ? `exited with ${String(code)}` : `was killed (${signal})`}${this.stderr === '' ? '' : `: ${this.stderr.trim()}`}`);
  }

  /** Kills the encoder: the frames it holds are dropped, and a write waiting on it returns. */
  kill(): void {
    this.process.kill('SIGKILL');
    // Its input closes on this side too, so a write waiting for room in it returns whatever still holds the pipe.
    this.process.stdin?.destroy();
  }

  /** Kills the encoder and removes what it wrote. */
  async abort(): Promise<void> {
    this.process.kill('SIGKILL');
    await this.exited;
    rmSync(this.output, { force: true });
  }

  /** The tick the timeline is at, `aheadMs` from now. */
  private due(aheadMs: number): number {
    return Math.floor(((performance.now() + aheadMs - this.startedAt) / 1000) * FPS);
  }

  /** Repeats the last frame for every tick before `due` with none. */
  private fill(due: number): void {
    if (this.last === undefined) return;
    while (this.written < due) this.write(this.last);
  }

  private write(jpeg: Buffer): void {
    this.written += 1;
    this.writing = this.writing.then(() => this.push(jpeg));
  }

  /** Hands one frame to ffmpeg, waiting for its input to drain when full. */
  private push(jpeg: Buffer): Promise<void> | undefined {
    const stdin = this.process.stdin;
    if (stdin === null || !stdin.writable || this.failure !== undefined) return undefined;
    if (stdin.write(jpeg)) return undefined;
    return new Promise((resolve) => {
      const done = (): void => {
        stdin.off('drain', done);
        stdin.off('close', done);
        resolve();
      };
      stdin.once('drain', done);
      stdin.once('close', done);
    });
  }
}
