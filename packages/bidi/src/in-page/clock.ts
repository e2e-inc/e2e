/**
 * The page clock of `context.clock`: fake `Date`, `performance.now`, timers,
 * animation frames, and idle callbacks for one realm, with the semantics of
 * Playwright's page clock (which `@e2e-dev/web` drives), written for this
 * engine. `clock.ts` sends `pageClock` as source text (`toString()`), so it
 * stays one self-contained function: no imports beyond types, nothing
 * referenced outside its body.
 *
 * Every clock call of a context is one entry of a log. A document that
 * exists when the call is made runs it (`run`); a document that starts later
 * gets the entries from preload scripts (`log`) and replays them the first
 * time it reads the clock, letting the real time between the entries, and
 * since the last one, pass while the clock was not paused.
 */

/** One clock call: its method, its argument in milliseconds, the runner's wall time when it was made, and its place in the context's log. */
export interface ClockEntry {
  readonly method: 'install' | 'pauseAt' | 'setFixedTime' | 'setSystemTime' | 'fastForward' | 'runFor' | 'resume';
  readonly ms: number;
  readonly at: number;
  readonly seq: number;
}

/** The clock of one realm, kept on `globalThis` under `Symbol.for('e2e.bidi.clock')`. */
export interface PageClock {
  /** The native timers the fakes replaced, bound to the window: what the engine's own page code waits on. */
  readonly natives: { readonly requestAnimationFrame: (callback: FrameRequestCallback) => number; readonly setTimeout: (callback: () => void, ms: number) => number };
  /** The wall time the clock reads now. */
  now(): number;
  /** Queues an entry a preload script carries, replayed on the clock's next read. */
  log(entry: ClockEntry): void;
  /**
   * Phase 1 of `pauseAt`: validates `targetMs` and holds a running realm steady
   * without firing timers, returning `'past'` (leaving the realm running) when
   * `targetMs` is already before the clock's current time.
   */
  holdForPause(targetMs: number): Promise<'ok' | 'past'>;
  /** Reverses a prior `holdForPause` when another realm rejected the pause or the step ended before commit. */
  abortPause(): void;
  /** Runs an entry now: the queued ones first, and none the realm already has. Rejects with the first error a timer it ran threw. */
  run(entry: ClockEntry): Promise<void>;
  /** Runs an entry and classifies past-time validation separately from page timer exceptions. */
  runStructured(entry: ClockEntry): Promise<{ readonly kind: 'ok' } | { readonly kind: 'past' } | { readonly kind: 'error'; readonly text: string }>;
}
/**
 * The realm's clock: the one already installed, or a new one, installed in
 * place of the native time functions and running in real time from the Unix
 * epoch. `browser` picks the text of `AbortSignal.timeout`'s error.
 */
export function pageClock(browser: string): PageClock {
  type TimerType = 'Timeout' | 'Interval' | 'AnimationFrame' | 'IdleCallback';
  interface Timer {
    readonly type: TimerType;
    readonly func: unknown;
    readonly args: readonly unknown[];
    readonly delay: number;
    readonly createdAt: number;
    readonly id: number;
    readonly didTimeout?: boolean;
    callAt: number;
  }
  interface RealTimeTimer {
    readonly callAt: number;
    cancel: () => void;
    running?: Promise<void>;
  }
  type Mutable = Record<PropertyKey, unknown>;

  const key = Symbol.for('e2e.bidi.clock');
  const existing = Reflect.get(globalThis, key) as PageClock | undefined;
  if (existing !== undefined) return existing;

  const g = globalThis;
  const NativeDate = g.Date;
  const nativePerformance = g.performance;
  const nativePerformanceNow = nativePerformance.now.bind(nativePerformance);
  const nativeSetTimeout = g.setTimeout.bind(g);
  const nativeClearTimeout = g.clearTimeout.bind(g);
  const nativeClears: Record<TimerType, ((id: number) => void) | undefined> = {
    Timeout: nativeClearTimeout,
    Interval: g.clearInterval.bind(g),
    AnimationFrame: g.cancelAnimationFrame?.bind(g),
    IdleCallback: g.cancelIdleCallback?.bind(g),
  };
  const nativeRequestAnimationFrame = g.requestAnimationFrame.bind(g);
  const MAX_DELAY = 2 ** 31 - 1;
  // Ids above any native timer's, so a clear names the timer it meant.
  const ID_START = 1e12;

  let time = 0;
  let ticks = 0;
  let fixed = false;
  let origin: number | undefined;
  let started = false;
  let real: { last: number } | undefined;
  let driver: RealTimeTimer | undefined;
  let pendingPause: { readonly wasRunning: boolean } | undefined;
  let duringTick = false;
  let nextId = ID_START;
  let lastSeq = -1;
  const timers = new Map<number, Timer>();
  const queued: ClockEntry[] = [];
  const tasks: Array<() => void> = [];
  let channel: MessageChannel | undefined;

  const realNow = (): number => Math.ceil(nativePerformanceNow());

  const advanceTo = (to: number): void => {
    if (ticks > to) return;
    if (!fixed) time += to - ticks;
    ticks = to;
  };

  const syncRealTime = (): void => {
    if (real === undefined) return;
    const now = realNow();
    if (now > real.last) {
      advanceTo(ticks + now - real.last);
      real.last = now;
    }
  };

  const setTime = (to: number): void => {
    time = to;
    fixed = false;
    if (origin === undefined) origin = to;
  };

  // A task after the current one, as a timer's callback would leave the page: its microtasks run first.
  const nextTask = (): Promise<void> =>
    new Promise((resolve) => {
      if (channel === undefined) {
        channel = new MessageChannel();
        channel.port1.addEventListener('message', () => tasks.shift()?.());
        // A port listened to through addEventListener delivers nothing until it is started.
        channel.port1.start();
      }
      tasks.push(resolve);
      channel.port2.postMessage(undefined);
    });

  const firstTimer = (before?: number): Timer | undefined => {
    let first: Timer | undefined;
    for (const timer of timers.values()) {
      if (before !== undefined && timer.callAt > before) continue;
      if (
        first === undefined ||
        timer.callAt < first.callAt ||
        (timer.callAt === first.callAt && (timer.createdAt < first.createdAt || (timer.createdAt === first.createdAt && timer.id < first.id)))
      ) {
        first = timer;
      }
    }
    return first;
  };

  const callFirstTimer = async (before: number): Promise<{ readonly found: boolean; readonly threw?: boolean; readonly error?: unknown }> => {
    const timer = firstTimer(before);
    if (timer === undefined) return { found: false };
    advanceTo(timer.callAt);
    if (timer.type === 'Interval') timer.callAt += Math.max(1, timer.delay);
    else timers.delete(timer.id);
    duringTick = true;
    try {
      const args =
        timer.type === 'AnimationFrame'
          ? [ticks]
          : timer.type === 'IdleCallback'
            ? [{ didTimeout: timer.didTimeout === true, timeRemaining: () => 0 }]
            : timer.args;
      let threw = false;
      let error: unknown;
      try {
        if (typeof timer.func === 'function') Reflect.apply(timer.func, g, args);
        // A string timer is the page's own code, which it asked the timer to run.
        // oxlint-disable-next-line no-eval -- what a native timer does with a string
        else (0, eval)(String(timer.func));
      } catch (cause) {
        threw = true;
        error = cause;
      }
      await nextTask();
      return { found: true, threw, error };
    } finally {
      duringTick = false;
    }
  };

  const runTo = async (target: number, exact = false): Promise<void> => {
    const to = exact ? target : Math.ceil(target);
    if (ticks > to) return;
    let failure: { readonly error: unknown } | undefined;
    for (;;) {
      const result = await callFirstTimer(to);
      if (!result.found) break;
      if (failure === undefined && result.threw === true) failure = { error: result.error };
    }
    advanceTo(to);
    if (failure !== undefined) throw failure.error;
  };

  const armRealTime = (): void => {
    if (driver?.running !== undefined) return;
    const first = firstTimer();
    const next = Math.min(first === undefined ? ticks + MAX_DELAY : first.callAt, ticks + 100);
    const callAt = driver === undefined ? next : Math.min(driver.callAt, next);
    driver?.cancel();
    const own: RealTimeTimer = { callAt, cancel: () => undefined };
    const id = nativeSetTimeout(() => {
      replay();
      if (driver !== own) return;
      syncRealTime();
      // As Playwright's clock does: a timer that throws while the clock runs in real time is logged, not raised.
      own.running = runTo(ticks).catch((cause: unknown) => console.error(cause));
      void own.running.then(() => {
        if (driver !== own) return;
        driver = undefined;
        if (real !== undefined) armRealTime();
      });
    }, Math.max(0, callAt - ticks));
    own.cancel = () => nativeClearTimeout(id);
    driver = own;
  };

  const resume = (): void => {
    syncRealTime();
    real = { last: realNow() };
    armRealTime();
  };

  const pause = async (): Promise<void> => {
    syncRealTime();
    real = undefined;
    const stopped = driver;
    driver = undefined;
    stopped?.cancel();
    await stopped?.running;
  };

  const withRealTimePaused = async (work: () => Promise<void>): Promise<void> => {
    if (real === undefined) {
      await work();
      return;
    }
    await pause();
    try {
      await work();
    } finally {
      resume();
    }
  };

  const fastForwardTo = async (to: number, exact = false): Promise<void> => {
    if (to < ticks) throw new Error('Cannot fast-forward to the past');
    for (const timer of timers.values()) {
      if (to > timer.callAt) timer.callAt = to;
    }
    await runTo(to, exact);
  };

  const install = (to: number): void => {
    if (!started) ticks = 0;
    setTime(to);
  };

  function replay(): void {
    if (queued.length === 0) return;
    let lastAt = -1;
    let paused = real === undefined;
    for (const entry of queued.splice(0)) {
      if (entry.seq <= lastSeq) continue;
      lastSeq = entry.seq;
      if (!paused && lastAt !== -1) advanceTo(ticks + entry.at - lastAt);
      lastAt = entry.at;
      if (entry.method === 'install') install(entry.ms);
      else if (entry.method === 'runFor') advanceTo(Math.ceil(ticks + entry.ms));
      else if (entry.method === 'fastForward') advanceTo(Math.ceil(ticks + Math.trunc(entry.ms)));
      else if (entry.method === 'pauseAt') {
        paused = true;
        if (started) {
          const jump = entry.ms - time;
          if (jump > 0) ticks += jump;
        }
        setTime(entry.ms);
      } else if (entry.method === 'resume') paused = false;
      else if (entry.method === 'setFixedTime') {
        setTime(entry.ms);
        fixed = true;
      } else setTime(entry.ms);
      started = true;
    }
    if (lastAt === -1) return;
    if (paused) {
      real = undefined;
      if (driver?.running === undefined) {
        driver?.cancel();
        driver = undefined;
      }
      return;
    }
    advanceTo(ticks + Math.max(0, NativeDate.now() - lastAt));
    real = { last: realNow() };
    armRealTime();
  }

  const now = (): number => {
    replay();
    syncRealTime();
    return time;
  };

  const monotonicNow = (): number => {
    replay();
    syncRealTime();
    return ticks;
  };

  const addTimer = (type: TimerType, func: unknown, args: readonly unknown[], requested: unknown, didTimeout?: boolean): number => {
    replay();
    syncRealTime();
    if ((type === 'AnimationFrame' || type === 'IdleCallback') && typeof func !== 'function') {
      throw new TypeError(`Callback must be provided to request${type} calls`);
    }
    let delay = requested ? Number(requested) : 0;
    if (!Number.isFinite(delay)) delay = 0;
    delay = Math.max(0, delay > MAX_DELAY ? 1 : delay);
    const id = nextId++;
    // A timer of no delay set from a timer's callback waits a millisecond, so a timer that sets itself again cannot run forever within one tick.
    timers.set(id, { type, func, args, delay, createdAt: ticks, id, ...(didTimeout === true ? { didTimeout: true } : {}), callAt: ticks + (delay || (duringTick ? 1 : 0)) });
    if (real !== undefined) armRealTime();
    return id;
  };

  const clearTimer = (handle: unknown, type: TimerType): void => {
    replay();
    if (!handle) return;
    const id = Number(handle);
    const timer = timers.get(id);
    if (timer === undefined) {
      // A timer the page set before the clock was installed is still a native one.
      if (Number.isFinite(id) && id < ID_START) nativeClears[type]?.(id);
      return;
    }
    const compatible = timer.type === type || (timer.type !== 'AnimationFrame' && timer.type !== 'IdleCallback' && (type === 'Timeout' || type === 'Interval'));
    if (!compatible) {
      const schedule = timer.type === 'AnimationFrame' || timer.type === 'IdleCallback' ? `request${timer.type}` : `set${timer.type}`;
      const clear = type === 'AnimationFrame' || type === 'IdleCallback' ? `cancel${type}` : `clear${type}`;
      throw new Error(`Cannot clear timer: timer created with ${schedule}() but cleared with ${clear}()`);
    }
    timers.delete(id);
  };

  const define = (target: object, name: PropertyKey, value: unknown): void => {
    Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false });
  };

  // Date: a constructor that reads the clock when given no arguments, sharing the native prototype so `instanceof Date` holds.
  function ClockDate(this: unknown, ...args: unknown[]): unknown {
    if (new.target === undefined) return new NativeDate(now()).toString();
    return Reflect.construct(NativeDate, args.length === 0 ? [now()] : args, new.target);
  }
  for (const name of Object.getOwnPropertyNames(NativeDate)) {
    if (name === 'prototype' || name === 'length' || name === 'name') continue;
    const descriptor = Object.getOwnPropertyDescriptor(NativeDate, name);
    if (descriptor !== undefined) Object.defineProperty(ClockDate, name, descriptor);
  }
  Object.defineProperty(ClockDate, 'length', { value: 7 });
  Object.defineProperty(ClockDate, 'name', { value: 'Date' });
  Object.defineProperty(ClockDate, 'prototype', { value: NativeDate.prototype, writable: false });
  define(ClockDate, 'now', () => now());
  define(ClockDate, 'toString', () => NativeDate.toString());
  define(g, 'Date', ClockDate);

  // Intl formats the clock's time when it is given no date.
  const formatPrototype = g.Intl?.DateTimeFormat?.prototype;
  const nativeFormat = formatPrototype === undefined ? undefined : Object.getOwnPropertyDescriptor(formatPrototype, 'format')?.get;
  if (formatPrototype !== undefined && nativeFormat !== undefined) {
    const nativeFormatToParts = formatPrototype.formatToParts;
    Object.defineProperty(formatPrototype, 'format', {
      configurable: true,
      get(this: Intl.DateTimeFormat) {
        const format = nativeFormat.call(this) as (date?: Date | number) => string;
        return (date?: Date | number) => format(date === undefined ? now() : date);
      },
    });
    define(formatPrototype, 'formatToParts', function formatToParts(this: Intl.DateTimeFormat, date?: Date | number) {
      return nativeFormatToParts.call(this, date === undefined ? now() : date);
    });
  }

  // Temporal, where the browser has it, reads the clock too.
  const temporalNow = Reflect.get(g, 'Temporal') as { Now?: Mutable; Instant?: { fromEpochMilliseconds(ms: number): Mutable } } | undefined;
  if (temporalNow?.Now !== undefined && temporalNow.Instant !== undefined) {
    const Now = temporalNow.Now;
    const Instant = temporalNow.Instant;
    const nativeTimeZone = Now.timeZoneId as () => string;
    const instant = (): Mutable => Instant.fromEpochMilliseconds(Math.trunc(now()));
    const zoned = (zone?: string): Mutable => (instant().toZonedDateTimeISO as (zone: string) => Mutable)(zone ?? nativeTimeZone.call(Now));
    define(Now, 'instant', instant);
    define(Now, 'zonedDateTimeISO', zoned);
    define(Now, 'plainDateTimeISO', (zone?: string) => (zoned(zone).toPlainDateTime as () => unknown)());
    define(Now, 'plainDateISO', (zone?: string) => (zoned(zone).toPlainDate as () => unknown)());
    define(Now, 'plainTimeISO', (zone?: string) => (zoned(zone).toPlainTime as () => unknown)());
  }

  // performance.now and timeOrigin, and the time stamp an event reads, which counts on the same clock.
  define(nativePerformance, 'now', () => monotonicNow());
  Object.defineProperty(nativePerformance, 'timeOrigin', {
    configurable: true,
    get: () => {
      replay();
      return origin ?? 0;
    },
  });
  const stamps = new WeakMap<Event, number>();
  Object.defineProperty(Event.prototype, 'timeStamp', {
    configurable: true,
    get(this: Event) {
      let stamp = stamps.get(this);
      if (stamp === undefined) {
        stamp = monotonicNow();
        stamps.set(this, stamp);
      }
      return stamp;
    },
  });

  define(g, 'setTimeout', (func: unknown, delay?: unknown, ...args: unknown[]) => addTimer('Timeout', func, args, delay));
  define(g, 'clearTimeout', (id: unknown) => clearTimer(id, 'Timeout'));
  define(g, 'setInterval', (func: unknown, delay?: unknown, ...args: unknown[]) => addTimer('Interval', func, args, delay));
  define(g, 'clearInterval', (id: unknown) => clearTimer(id, 'Interval'));
  define(g, 'requestAnimationFrame', (callback: unknown) => addTimer('AnimationFrame', callback, [], 16 - (monotonicNow() % 16)));
  define(g, 'cancelAnimationFrame', (id: unknown) => clearTimer(id, 'AnimationFrame'));
  if (typeof g.requestIdleCallback === 'function') {
    define(g, 'requestIdleCallback', (callback: unknown, options?: { timeout?: number }) => {
      // The page is idle once no timer is due; with timers waiting, the next idle period starts 50ms out.
      const idle = timers.size > 0 ? 50 : 0;
      const timeout = options?.timeout;
      const didTimeout = typeof timeout === 'number' && timeout > 0 && timeout <= idle;
      return addTimer('IdleCallback', callback, [], didTimeout ? timeout : idle, didTimeout);
    });
    define(g, 'cancelIdleCallback', (id: unknown) => clearTimer(id, 'IdleCallback'));
  }
  if (typeof g.AbortSignal?.timeout === 'function') {
    define(g.AbortSignal, 'timeout', (ms: number) => {
      const controller = new AbortController();
      const text = browser === 'chromium' ? 'signal timed out' : 'The operation timed out.';
      addTimer('Timeout', () => controller.abort(new DOMException(text, 'TimeoutError')), [], ms);
      return controller.signal;
    });
  }

  const execute = async (entry: ClockEntry): Promise<'ok' | 'past'> => {
    replay();
    if (entry.seq <= lastSeq) return 'ok';
    if (entry.method === 'pauseAt') {
      pendingPause = undefined;
      if (!started) {
        lastSeq = entry.seq;
        await pause();
        install(entry.ms);
        started = true;
        return 'ok';
      }
      syncRealTime();
      if (entry.ms < time) return 'past';
      const wasRunning = real !== undefined;
      await pause();
      if (entry.ms < time) {
        if (wasRunning) resume();
        return 'past';
      }
      lastSeq = entry.seq;
      started = true;
      fixed = false;
      await fastForwardTo(ticks + (entry.ms - time), true);
      setTime(entry.ms);
      return 'ok';
    }
    lastSeq = entry.seq;
    started = true;
    switch (entry.method) {
      case 'install':
        install(entry.ms);
        return 'ok';
      case 'setSystemTime':
        syncRealTime();
        setTime(entry.ms);
        return 'ok';
      case 'setFixedTime':
        syncRealTime();
        setTime(entry.ms);
        fixed = true;
        return 'ok';
      case 'resume':
        resume();
        return 'ok';
      case 'runFor':
        await withRealTimePaused(() => runTo(ticks + entry.ms));
        return 'ok';
      case 'fastForward':
        await withRealTimePaused(() => fastForwardTo(ticks + Math.trunc(entry.ms)));
        return 'ok';
    }
  };
  const clock: PageClock = {
    natives: { requestAnimationFrame: nativeRequestAnimationFrame, setTimeout: (callback, ms) => Number(nativeSetTimeout(callback, ms)) },
    now,
    log(entry) {
      queued.push(entry);
    },
    async holdForPause(targetMs) {
      replay();
      const wasRunning = real !== undefined;
      if (!started) {
        await pause();
        pendingPause = { wasRunning };
        return 'ok';
      }
      syncRealTime();
      if (targetMs < time) return 'past';
      await pause();
      if (targetMs < time) {
        if (wasRunning) resume();
        return 'past';
      }
      pendingPause = { wasRunning };
      return 'ok';
    },
    abortPause() {
      const held = pendingPause;
      pendingPause = undefined;
      if (held?.wasRunning === true) resume();
    },
    async run(entry) {
      if ((await execute(entry)) === 'past') throw new Error('Cannot fast-forward to the past');
    },
    async runStructured(entry) {
      try {
        return { kind: await execute(entry) };
      } catch (error) {
        try {
          return { kind: 'error', text: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
        } catch {
          return { kind: 'error', text: 'a value that has no text' };
        }
      }
    },
  };
  Object.defineProperty(globalThis, key, { value: clock, enumerable: false, configurable: false, writable: false });
  resume();
  return clock;
}
