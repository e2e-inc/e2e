import { spawn, type ChildProcess } from 'node:child_process';
import { rmSync } from 'node:fs';
import type { ViewportSize } from '@e2e-dev/core/engine';

const FPS = 25;
const MIN_FRAME_INTERVAL_MS = 1_000 / FPS;
const MIN_CLIP_MS = MIN_FRAME_INTERVAL_MS * 2;
const HEARTBEAT_MS = 1_000;
const CLOSE_TIMEOUT_MS = 10_000;
const STDERR_TAIL = 2000;

/** Encode a stream of JPEG frames into a VP9 WebM video with an ffmpeg process that a terminal Ctrl+C does not reach. */
export class FrameEncoder {
  private readonly process: ChildProcess;
  private last: Buffer | undefined;
  private firstWrittenAt: number | undefined;
  private lastWrittenAt = Number.NEGATIVE_INFINITY;
  private pending = 0;
  private trailing: ReturnType<typeof setTimeout> | undefined;
  private writing: Promise<void> = Promise.resolve();
  private stderr = '';
  private failure: Error | undefined;
  private readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private readonly ticker: ReturnType<typeof setInterval>;

  constructor(
    ffmpeg: string,
    readonly size: ViewportSize,
    private readonly output: string,
  ) {
    const { width, height } = size;
    const args = [
      '-loglevel', 'error',
      '-threads', '2', '-filter_threads', '1',
      '-use_wallclock_as_timestamps', '1',
      '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0',
      '-y', '-an',
      '-r', String(FPS),
      '-c:v', 'libvpx-vp9', '-threads', '2', '-lag-in-frames', '0', '-qmin', '0', '-qmax', '50', '-crf', '8', '-deadline', 'realtime', '-cpu-used', '8',
      '-b:v', '1M', '-row-mt', '1',
      '-vf', `scale=w='min(iw,${width})':h='min(ih,${height})':force_original_aspect_ratio=decrease,pad=${width}:${height}:0:0:gray,format=yuv420p`,
      output,
    ];
    this.process = spawn(ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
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
    this.ticker = setInterval(() => {
      if (this.pending === 0 && this.last !== undefined && performance.now() - this.lastWrittenAt >= HEARTBEAT_MS) {
        this.write(this.last);
      }
    }, HEARTBEAT_MS);
    this.ticker.unref();
    void this.exited.then(() => this.clearTimers());
  }

  frame(jpeg: Buffer): Promise<void> {
    this.last = jpeg;
    const now = performance.now();
    const elapsed = now - this.lastWrittenAt;
    if (elapsed >= MIN_FRAME_INTERVAL_MS) {
      this.clearTrailing();
      this.write(jpeg, now);
    } else if (this.trailing === undefined) {
      this.trailing = setTimeout(() => {
        this.trailing = undefined;
        if (this.last !== undefined) this.write(this.last);
      }, Math.ceil(MIN_FRAME_INTERVAL_MS - elapsed));
      this.trailing.unref();
    }
    return this.writing;
  }

  async close(): Promise<void> {
    this.clearTimers();
    if (this.last === undefined) {
      await this.abort();
      return;
    }
    const timer = setTimeout(() => this.kill(), CLOSE_TIMEOUT_MS);
    const remaining = this.firstWrittenAt === undefined ? 0 : MIN_CLIP_MS - (performance.now() - this.firstWrittenAt);
    if (remaining > 0) {
      await Promise.race([new Promise<void>((resolve) => setTimeout(resolve, Math.ceil(remaining))), this.exited]);
    }
    this.write(this.last);
    await Promise.race([this.writing, this.exited]);
    this.process.stdin?.end();
    const { code, signal } = await this.exited.finally(() => clearTimeout(timer));
    if (this.failure !== undefined) throw new Error(`ffmpeg failed: ${this.failure.message}`);
    if (code !== 0) throw new Error(`ffmpeg ${signal === null ? `exited with ${String(code)}` : `was killed (${signal})`}${this.stderr === '' ? '' : `: ${this.stderr.trim()}`}`);
  }

  kill(): void {
    this.clearTimers();
    this.process.kill('SIGKILL');
    this.process.stdin?.destroy();
  }

  async abort(): Promise<void> {
    this.clearTimers();
    this.process.kill('SIGKILL');
    this.process.stdin?.destroy();
    await this.exited;
    rmSync(this.output, { force: true });
  }

  private clearTrailing(): void {
    if (this.trailing !== undefined) {
      clearTimeout(this.trailing);
      this.trailing = undefined;
    }
  }

  private clearTimers(): void {
    clearInterval(this.ticker);
    this.clearTrailing();
  }

  private write(jpeg: Buffer, at = performance.now()): void {
    this.clearTrailing();
    this.firstWrittenAt ??= at;
    this.lastWrittenAt = at;
    this.pending += 1;
    this.writing = this.writing.then(() => this.push(jpeg)).finally(() => {
      this.pending -= 1;
    });
  }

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
