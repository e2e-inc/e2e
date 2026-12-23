import type { ChildProcess } from 'node:child_process';
import { createAnnexBParser, EngineError, type EngineVideoStreamOptions } from '@e2e-dev/core/engine';
import { CaptureStream, closed, collect, hostTools, killRemote, readRecorder, settleWithin, spawned, terminate, type FrameTools, type LocalDevice } from './frame-stream.ts';

export interface VideoSource {
  local(): LocalDevice | undefined;
  readonly pixelUnits: boolean;
}

const MIN_RECORD_RUN_MS = 5_000;
const QUERY_MS = 5_000;
const START_TIMEOUT_MS = 10_000;
const STOP_TASKS_MS = 2_000;
const DEFAULT_BITRATE = 1_500_000;
const IDLE_DRAIN_MS = 1_000;
const DRAIN_TIMEOUT_MS = 2_000;
const MIN_ENCODER_SIDE = 16;

export class VideoStream extends CaptureStream<EngineVideoStreamOptions> {
  constructor(source: VideoSource, tools: FrameTools = hostTools) {
    super('starting live video', (options) => {
      const run = new VideoRun(options, tools);
      return { begin: () => run.begin(source), stop: () => run.stop() };
    });
  }
}

interface Recording {
  readonly adb: string;
  readonly serial: string;
  readonly command: string;
  readonly display: Display;
  readonly logicalLongSide: number;
  readonly pixelUnits: boolean;
}

class VideoRun {
  private readonly controller = new AbortController();
  private readonly children = new Set<ChildProcess>();
  private readonly tasks = new Set<Promise<unknown>>();
  private pid: { readonly adb: string; readonly serial: string; readonly id: string } | undefined;
  private killing: Promise<void> = Promise.resolve();
  private started = false;
  private failure: { readonly cause: unknown } | undefined;
  private stopping: Promise<void> | undefined;

  constructor(
    private readonly options: EngineVideoStreamOptions,
    private readonly tools: FrameTools,
  ) {}

  private get stopped(): boolean {
    return this.controller.signal.aborted;
  }

  async begin(source: VideoSource): Promise<void> {
    const local = source.local();
    if (local === undefined) throw new EngineError('UNSUPPORTED_CAPABILITY', 'native live video needs a local Android device', { retryable: false });
    const adb = await this.tools.find('adb');
    if (this.stopped) return;
    if (adb === undefined) {
      throw new EngineError('ENGINE_FAILURE', 'live video needs adb: install the Android SDK platform-tools and set ANDROID_HOME or put adb on PATH', { retryable: false });
    }
    const display = await this.display(adb, local.id);
    if (display === undefined) return;
    await this.record(recording(adb, local.id, display, this.options, source.pixelUnits));
    if (this.failure !== undefined) throw this.failure.cause;
    this.started = true;
  }

  stop(): Promise<void> {
    this.stopping ??= (async () => {
      this.controller.abort();
      await Promise.all([...this.children].map((child) => terminate(child)));
      await settleWithin(Promise.allSettled(this.tasks), STOP_TASKS_MS);
      void this.killRemote();
      let seen: Promise<void>;
      do {
        seen = this.killing;
        await seen;
      } while (seen !== this.killing);
    })();
    return this.stopping;
  }

  private fail(cause: unknown): void {
    if (this.failure !== undefined || this.stopped) return;
    this.failure = { cause };
    if (this.started) this.options.onError?.(cause);
  }

  private spawn(file: string, args: readonly string[]): ChildProcess {
    const child = this.tools.spawn(file, args, 'ignore');
    child.on('error', () => this.children.delete(child));
    this.children.add(child);
    child.once('exit', () => this.children.delete(child));
    if (this.stopped) void terminate(child);
    return child;
  }

  private task(work: Promise<unknown>): void {
    const pending = work.catch(() => undefined);
    this.tasks.add(pending);
    void pending.finally(() => this.tasks.delete(pending));
  }

  private setPid(adb: string, serial: string, id: string | undefined): void {
    this.pid = id === undefined ? undefined : { adb, serial, id };
    if (this.stopped) void this.killRemote();
  }

  private killRemote(): Promise<void> {
    const pid = this.pid;
    this.pid = undefined;
    if (pid !== undefined) {
      const kill = killRemote(this.tools, pid, pid.id).catch(() => undefined);
      this.killing = Promise.all([this.killing, kill]).then(() => undefined);
    }
    return this.killing;
  }

  private async display(adb: string, serial: string): Promise<Display | undefined> {
    const child = this.spawn(adb, ['-s', serial, 'shell', 'wm size; wm density; dumpsys display | grep -m1 mOverrideDisplayInfo']);
    const output = await collect(child, QUERY_MS);
    if (this.stopped) return undefined;
    const size = /Override size:\s*(\d+)x(\d+)/.exec(output) ?? /Physical size:\s*(\d+)x(\d+)/.exec(output);
    const density = /Override density:\s*(\d+)/.exec(output) ?? /Physical density:\s*(\d+)/.exec(output);
    if (size === null || density === null || !(Number(density[1]) > 0)) {
      throw new EngineError('ENGINE_FAILURE', `could not read the display size of Android device ${serial} for live video`, { retryable: false });
    }
    const natural = { width: Number(size[1]), height: Number(size[2]) };
    const current = /real (\d+) x (\d+)/.exec(output);
    const rotated = current !== null && Number(current[1]) === natural.height && Number(current[2]) === natural.width;
    return { width: rotated ? natural.height : natural.width, height: rotated ? natural.width : natural.height, density: Number(density[1]) };
  }

  private async restart(target: Recording, drainMode: 'active' | 'settle' | 'settled'): Promise<void> {
    const display = await this.display(target.adb, target.serial);
    if (display === undefined) return;
    const next = recording(target.adb, target.serial, display, this.options, target.pixelUnits);
    const changed = next.display.width !== target.display.width || next.display.height !== target.display.height || next.logicalLongSide !== target.logicalLongSide;
    if (changed) this.options.onClear?.();
    await this.record(next, changed ? 'active' : drainMode);
  }

  private async record(target: Recording, drainMode: 'active' | 'settle' | 'settled' = 'active'): Promise<void> {
    if (this.stopped) return;
    const startedAt = Date.now();
    const child = this.spawn(target.adb, ['-s', target.serial, 'exec-out', target.command]);
    let pushed = 0;
    let hadMotion = false;
    let broken = false;
    let draining = false;
    let ended = false;
    const parser = createAnnexBParser({
      onChunk: (chunk) => {
        if (this.stopped || this.failure !== undefined) return;
        pushed += 1;
        if (!ended) hadMotion = true;
        const { config } = chunk;
        this.options.onChunk(config === undefined ? chunk : { ...chunk, config: { ...config, scale: Math.max(config.width, config.height) / target.logicalLongSide } });
      },
    });
    let idle: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const guarded = (work: () => void): void => {
      if (broken) return;
      try {
        work();
      } catch (cause) {
        broken = true;
        this.fail(cause);
        void terminate(child);
      }
    };
    const armIdle = (): void => {
      if (this.stopped || broken || ended || draining) return;
      if (drainMode === 'settled' && pushed === 0) return;
      clearTimeout(idle);
      idle = setTimeout(() => {
        idle = undefined;
        const pid = this.pid;
        if (this.stopped || broken || ended || pid === undefined) return;
        draining = true;
        drainTimer = setTimeout(() => {
          drainTimer = undefined;
          if (!this.stopped && !ended) void terminate(child);
        }, DRAIN_TIMEOUT_MS);
        guarded(() => {
          const interrupt = this.spawn(pid.adb, ['-s', pid.serial, 'shell', `kill -INT ${pid.id} 2>/dev/null`]);
          this.task(
            closed(interrupt).then(({ code }) => {
              if (this.stopped || ended || code === 0) return;
              clearTimeout(drainTimer);
              drainTimer = undefined;
              draining = false;
              armIdle();
            }),
          );
        });
      }, IDLE_DRAIN_MS);
    };
    const ready = readRecorder(child, (id) => this.setPid(target.adb, target.serial, id), (bytes) => {
      if (this.stopped || broken) return;
      guarded(() => parser.push(bytes, Date.now()));
      armIdle();
    });
    this.task(
      closed(child).then(async ({ code }) => {
        ended = true;
        clearTimeout(idle);
        clearTimeout(drainTimer);
        if (code === 0 && !this.stopped) guarded(() => parser.flush());
        if (draining && code === 0) this.pid = undefined;
        else void this.killRemote();
        if (!(await ready) || this.stopped || this.failure !== undefined) return;
        if (code === 0 && pushed > 0 && (draining || Date.now() - startedAt >= MIN_RECORD_RUN_MS)) {
          let nextMode: 'active' | 'settle' | 'settled' = 'active';
          if (draining) nextMode = drainMode === 'settle' && !hadMotion ? 'settled' : 'settle';
          void this.restart(target, nextMode).catch((cause: unknown) => this.fail(cause));
          return;
        }
        this.fail(new EngineError('ENGINE_FAILURE', `screenrecord on ${target.serial} ended (exit ${String(code)}) after ${String(pushed)} video chunks`, { retryable: false }));
      }),
    );
    if (!(await spawned(child))) throw new EngineError('ENGINE_FAILURE', `adb at ${target.adb} did not start`, { retryable: false });
    let startTimer: ReturnType<typeof setTimeout> | undefined;
    const started = await Promise.race([
      ready.then((ok) => (ok ? 'ready' : 'exited')),
      new Promise<'timeout'>((resolve) => {
        startTimer = setTimeout(() => resolve('timeout'), START_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(startTimer);
    if (started === 'timeout') {
      void terminate(child);
      throw new EngineError('ENGINE_FAILURE', `adb exec-out screenrecord on ${target.serial} did not start within ${String(START_TIMEOUT_MS)} ms`, { retryable: false });
    }
    if (started === 'exited') throw new EngineError('ENGINE_FAILURE', `adb exec-out screenrecord on ${target.serial} exited before it started`, { retryable: false });
  }
}

interface Display {
  readonly width: number;
  readonly height: number;
  readonly density: number;
}

function recording(adb: string, serial: string, display: Display, { bitrate, maxLongSide }: EngineVideoStreamOptions, pixelUnits: boolean): Recording {
  const long = Math.max(display.width, display.height);
  let size: { readonly width: number; readonly height: number } | undefined;
  if (maxLongSide !== undefined && maxLongSide > 0 && maxLongSide < long) {
    const limit = Math.floor(maxLongSide / 2) * 2;
    const factor = Math.max(limit / long, MIN_ENCODER_SIDE / Math.min(display.width, display.height));
    size = { width: even(display.width * factor), height: even(display.height * factor) };
  }
  const logicalLongSide = pixelUnits ? long : long / (display.density / 160);
  const args = ['--output-format=h264', `--bit-rate=${String(Math.max(1, Math.round(bitrate ?? DEFAULT_BITRATE)))}`];
  if (size !== undefined) args.push(`--size=${String(size.width)}x${String(size.height)}`);
  return { adb, serial, display, command: `echo $$; exec screenrecord ${args.join(' ')} -`, logicalLongSide, pixelUnits };
}

function even(value: number): number {
  return Math.max(MIN_ENCODER_SIDE, Math.round(value / 2) * 2);
}
