import { MessageChannel as NodeMessageChannel } from 'node:worker_threads';
import vm from 'node:vm';
import type { EngineCall } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import { AttemptClock, clockFailure, clockInstallLabel, clockTicks, clockTicksLabel, clockTime, clockTimeLabel } from '../../src/clock.ts';
import { pageClock, type ClockEntry, type PageClock } from '../../src/in-page/clock.ts';
import { nextFrame } from '../../src/in-page/node-ops.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { deferred } from './support/fake-browser.ts';

const T = Date.parse('2024-01-01T00:00:00Z');

/** A channel whose ports never keep the test process alive. */
class UnrefChannel extends NodeMessageChannel {
  constructor() {
    super();
    this.port1.unref();
    this.port2.unref();
  }
}

/** One realm with the page clock installed: native timers that never fire, and a real time the test sets. */
function realm(): { readonly clock: PageClock; run(source: string): unknown; setRealNow(ms: number): void; nativeClears: number[] } {
  const nativeClears: number[] = [];
  let perfNow = 0;
  const context = vm.createContext({
    performance: { now: () => perfNow },
    setTimeout: () => 1,
    clearTimeout: (id: number) => nativeClears.push(id),
    setInterval: () => 1,
    clearInterval: (id: number) => nativeClears.push(id),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: (id: number) => nativeClears.push(id),
    requestIdleCallback: () => 1,
    cancelIdleCallback: (id: number) => nativeClears.push(id),
    MessageChannel: UnrefChannel,
    Event: class Event {
      readonly type = 'event';
    },
    AbortController,
    AbortSignal,
    DOMException,
    console,
  });
  const clock = vm.runInContext(`(${pageClock.toString()})('chromium')`, context) as PageClock;
  return { clock, run: (source) => vm.runInContext(source, context), setRealNow: (ms) => { perfNow = ms; }, nativeClears };
}

let seq = 0;
function entry(method: ClockEntry['method'], ms = 0, at = Date.now()): ClockEntry {
  seq += 1;
  return { method, ms, at, seq };
}

describe('the page clock', () => {
  it('runs every timer due on the way, in order, while paused', async () => {
    const page = realm();
    await page.clock.run(entry('pauseAt', T));
    page.run(`globalThis.calls = []; setInterval(() => calls.push('i' + (Date.now() - ${T})), 1000); setTimeout(() => calls.push('t' + (Date.now() - ${T})), 1500);`);
    await page.clock.run(entry('runFor', 2500));
    expect(page.run('calls')).toEqual(['i1000', 't1500', 'i2000']);
    expect(page.clock.now()).toBe(T + 2500);
  });

  it('fires each due timer at most once on fastForward', async () => {
    const page = realm();
    await page.clock.run(entry('pauseAt', T));
    page.run(`globalThis.calls = 0; setInterval(() => { calls += 1; }, 1000);`);
    await page.clock.run(entry('fastForward', 5000));
    expect(page.run('calls')).toBe(1);
    expect(page.clock.now()).toBe(T + 5000);
  });

  it('rejects with the first error a timer threw, after the rest ran', async () => {
    const page = realm();
    await page.clock.run(entry('pauseAt', T));
    page.run(`globalThis.after = false; setTimeout(() => { throw new Error('boom'); }, 10); setTimeout(() => { throw new Error('second'); }, 15); setTimeout(() => { after = true; }, 20);`);
    await expect(page.clock.run(entry('runFor', 100))).rejects.toThrow('boom');
    expect(page.run('after')).toBe(true);
  });

  it('refuses to pause at a time before now', async () => {
    const page = realm();
    await page.clock.run(entry('pauseAt', T));
    await expect(page.clock.run(entry('pauseAt', T - 1))).rejects.toThrow('Cannot fast-forward to the past');
  });

  it('holds a fixed time while the timers run', async () => {
    const page = realm();
    await page.clock.run(entry('pauseAt', 0));
    await page.clock.run(entry('setFixedTime', T));
    page.run(`globalThis.fired = 0; setTimeout(() => { fired = Date.now(); }, 1000);`);
    await page.clock.run(entry('runFor', 2000));
    expect(page.run('fired')).toBe(T);
    await page.clock.run(entry('setSystemTime', T + 5));
    await page.clock.run(entry('runFor', 10));
    expect(page.clock.now()).toBe(T + 15);
  });

  it('replays the entries a preload logged, once', async () => {
    const page = realm();
    const logged = [entry('install', T, 1000), entry('pauseAt', T + 10_000, 1500), entry('runFor', 3000, 2000)];
    for (const one of logged) page.clock.log(one);
    expect(page.clock.now()).toBe(T + 13_000);
    // A live call the realm already replayed changes nothing.
    await page.clock.run(logged[2]!);
    expect(page.clock.now()).toBe(T + 13_000);
  });

  it('lets the real time since the last entry pass on a running clock', () => {
    const page = realm();
    page.clock.log(entry('install', T, Date.now() - 5000));
    expect(page.clock.now() - T).toBeGreaterThanOrEqual(5000);
    expect(page.clock.now() - T).toBeLessThan(6000);
  });

  it('keeps Date a constructor with the native prototype', async () => {
    const page = realm();
    await page.clock.run(entry('pauseAt', T));
    expect(page.run('new Date().getTime()')).toBe(T);
    expect(page.run('new Date(5).getTime()')).toBe(5);
    expect(page.run('new Date() instanceof Date && typeof Date() === "string" && Date.UTC(1970, 0, 1) === 0')).toBe(true);
  });

  it('passes animation frames the monotonic time, on the next 16ms boundary', async () => {
    const page = realm();
    // The first install starts the monotonic time at zero.
    await page.clock.run(entry('install', T));
    await page.clock.run(entry('pauseAt', T));
    await page.clock.run(entry('runFor', 5));
    page.run(`globalThis.frame = -1; requestAnimationFrame((now) => { frame = now; });`);
    await page.clock.run(entry('runFor', 20));
    expect(page.run('frame')).toBe(16);
  });

  it('refuses a clear of the wrong kind and passes a native id to the native clear', async () => {
    const page = realm();
    await page.clock.run(entry('pauseAt', T));
    expect(() => page.run(`clearTimeout(requestAnimationFrame(() => {}))`)).toThrow('timer created with requestAnimationFrame() but cleared with clearTimeout()');
    page.run('clearTimeout(42)');
    expect(page.nativeClears.at(-1)).toBe(42);
  });

  it('keeps the native timers for the engine, so nextFrame resolves while the clock is paused', async () => {
    const nativeCalls: string[] = [];
    const context = vm.createContext({
      document: { visibilityState: 'visible' },
      performance: { now: () => 0 },
      setTimeout: (cb: () => void) => {
        nativeCalls.push('setTimeout');
        cb();
        return 1;
      },
      clearTimeout: () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        nativeCalls.push('rAF');
        cb(0);
        return 1;
      },
      cancelAnimationFrame: () => undefined,
      MessageChannel: UnrefChannel,
      Event: class Event {
        readonly type = 'event';
      },
      AbortController,
      AbortSignal,
      DOMException,
      console,
    });
    const clock = vm.runInContext(`(${pageClock.toString()})('chromium')`, context) as PageClock;
    await clock.run(entry('pauseAt', T));
    nativeCalls.length = 0;
    await (vm.runInContext(`(${nextFrame.toString()})()`, context) as Promise<void>);
    expect(nativeCalls).toEqual(['rAF', 'setTimeout']);
  });

  it('advances zero-delay intervals by at least 1ms, passes global this, and reports idle didTimeout', async () => {
    const { clock, run } = realm();
    await clock.run(entry('install', T));
    await clock.run(entry('pauseAt', T));
    run(`
      globalThis.ticks = 0;
      globalThis.receivers = [];
      globalThis.idleTimeouts = [];
      setInterval(function () { 'use strict'; globalThis.ticks += 1; globalThis.receivers.push(this === globalThis); }, 0);
      requestIdleCallback((deadline) => { globalThis.idleTimeouts.push(deadline.didTimeout); }, { timeout: 10 });
    `);
    await clock.run(entry('runFor', 15));
    expect(run('globalThis.ticks')).toBe(16);
    expect(run('globalThis.receivers.every(Boolean)')).toBe(true);
    expect(run('globalThis.idleTimeouts')).toEqual([true]);
  });

  it('synchronizes running clock on timer scheduling, setSystemTime, pauseAt rejection, fixed-time pauseAt, and replay', async () => {
    const { clock, run, setRealNow } = realm();
    await clock.run(entry('install', T));
    run('globalThis.order = []; setTimeout(() => globalThis.order.push("first"), 100);');
    setRealNow(90);
    run('setTimeout(() => globalThis.order.push("second"), 50);');
    await clock.run(entry('pauseAt', T + 90));
    await clock.run(entry('runFor', 60));
    expect(run('globalThis.order')).toEqual(['first', 'second']);

    // setSystemTime accounts for elapsed real time without double-adding it
    await clock.run(entry('resume'));
    setRealNow(140);
    await clock.run(entry('setSystemTime', T + 5000));
    expect(clock.now()).toBe(T + 5000);

    // rejected pauseAt leaves a running clock running
    setRealNow(200);
    await expect(clock.run(entry('pauseAt', T + 5010))).rejects.toThrow('Cannot fast-forward to the past');
    setRealNow(250);
    expect(clock.now()).toBe(T + 5110);

    // pauseAt after setFixedTime reaches the requested wall time, matching replay
    await clock.run(entry('setFixedTime', T + 6000));
    await clock.run(entry('pauseAt', T + 7000));
    expect(clock.now()).toBe(T + 7000);

    // timeOrigin replays queued entries even when read before any other clock API
    const originReplay = realm();
    originReplay.clock.log({ method: 'install', ms: T, at: Date.now(), seq: 0 });
    expect(originReplay.run('performance.timeOrigin')).toBe(T);

    // replayed pauseAt includes the monotonic jump and fractional runFor matches live rounding
    const replayed = realm();
    replayed.clock.log({ method: 'install', ms: T, at: 1000, seq: 0 });
    replayed.clock.log({ method: 'pauseAt', ms: T + 1200, at: 1000, seq: 1 });
    replayed.clock.log({ method: 'runFor', ms: 0.5, at: 1000, seq: 2 });
    expect(replayed.clock.now()).toBe(T + 1201);
    expect(replayed.run('performance.now()')).toBe(1201);

    const negativeOrigin = realm();
    await negativeOrigin.clock.run(entry('install', -5000));
    expect(negativeOrigin.run('performance.timeOrigin')).toBe(-5000);

    // runFor as the first operation still drains due timers on a subsequent pauseAt
    const runFirst = realm();
    await runFirst.clock.run(entry('runFor', 1000));
    runFirst.run('globalThis.fired = false; setTimeout(() => { globalThis.fired = true; }, 500);');
    await runFirst.clock.run(entry('pauseAt', 5000));
    expect(runFirst.run('globalThis.fired')).toBe(true);

    // fractional pauseAt stops at the exact target and zero-duration advances do not round the starting tick
    const frac = realm();
    await frac.clock.run(entry('pauseAt', 0));
    frac.run('globalThis.lateFired = false; setTimeout(() => { globalThis.lateFired = true; }, 1);');
    await frac.clock.run(entry('pauseAt', 0.5));
    expect(frac.run('globalThis.lateFired')).toBe(false);
    expect(frac.run('performance.now()')).toBe(0.5);
    await frac.clock.run(entry('fastForward', 0));
    expect(frac.run('globalThis.lateFired')).toBe(false);
    expect(frac.run('performance.now()')).toBe(0.5);
    await frac.clock.run(entry('runFor', 0));
    expect(frac.run('globalThis.lateFired')).toBe(false);
    expect(frac.run('performance.now()')).toBe(0.5);
    await frac.clock.run(entry('pauseAt', 1));
    expect(frac.run('globalThis.lateFired')).toBe(true);

    const fracReplay = realm();
    fracReplay.clock.log({ method: 'pauseAt', ms: 0, at: 1000, seq: 0 });
    fracReplay.clock.log({ method: 'pauseAt', ms: 0.5, at: 1000, seq: 1 });
    fracReplay.clock.log({ method: 'fastForward', ms: 0, at: 1000, seq: 2 });
    fracReplay.clock.log({ method: 'runFor', ms: 0, at: 1000, seq: 3 });
    expect(fracReplay.run('performance.now()')).toBe(0.5);
    expect(fracReplay.clock.now()).toBe(0.5);
  });
});
describe('clock arguments', () => {
  it("reads times and ticks with the web engine's grammar", () => {
    expect(clockTime('api', T)).toBe(T);
    expect(clockTime('api', '2024-01-01T00:00:00Z')).toBe(T);
    expect(clockTime('api', new Date(T))).toBe(T);
    expect(() => clockTime('api', '')).toThrow('api takes epoch milliseconds, a date string, or a valid Date, got ""');
    expect(() => clockTime('api', Number.NaN)).toThrow(/INVALID_ARGUMENT|takes epoch/);
    expect(clockTicks('api', 0)).toBe(0);
    expect(clockTicks('api', '07')).toBe(7000);
    expect(clockTicks('api', '30:00')).toBe(1_800_000);
    expect(clockTicks('api', '01:00:00')).toBe(3_600_000);
    expect(() => clockTicks('api', -1)).toThrow("api takes milliseconds of zero or more, or 'ss', 'mm:ss', or 'hh:mm:ss', got -1");
    expect(() => clockTicks('api', '60')).toThrow(/got "60"/);
  });

  it('labels the steps', () => {
    expect(clockTimeLabel(T)).toBe('2024-01-01T00:00:00.000Z');
    expect(clockTimeLabel('nope')).toBe('');
    expect(clockTicksLabel(3000)).toBe('3000ms');
    expect(clockTicksLabel('00:07')).toBe('00:07');
    expect(clockInstallLabel({ time: T })).toBe('2024-01-01T00:00:00.000Z');
    expect(clockInstallLabel(undefined)).toBe('');
  });

  it('classifies what a page call threw', () => {
    expect(clockFailure('context.clock.pauseAt', 'pauseAt', 'Error: Cannot fast-forward to the past', true)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(clockFailure('context.clock.pauseAt', 'pauseAt', 'Error: Cannot fast-forward to the past', false)).toMatchObject({ code: 'EVALUATE_FAILED' });
    expect(clockFailure('context.clock.runFor', 'runFor', 'Error: boom\n    at x')).toMatchObject({ code: 'EVALUATE_FAILED', message: 'context.clock.runFor: a page timer threw: Error: boom' });
    expect(clockFailure('context.clock.install', 'install', 'TypeError: x')).not.toHaveProperty('code');
  });
});

describe('AttemptClock', () => {
  /** A connection that records each command and answers getTree with a tab, its frame, and another user context's tab. */
  function browser(): { readonly connection: BidiConnection; readonly sent: { method: string; params: Record<string, unknown> }[] } {
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    let receive: (message: string) => void = () => undefined;
    const transport: BidiTransport = {
      send: (message) => {
        const parsed = JSON.parse(message) as { id: number; method: string; params: Record<string, unknown> };
        sent.push({ method: parsed.method, params: parsed.params });
        const result =
          parsed.method === 'browsingContext.getTree'
            ? {
                contexts: [
                  { context: 'tab', userContext: 'mine', url: 'about:blank', children: [{ context: 'frame', url: 'about:blank', children: [] }] },
                  { context: 'other', userContext: 'theirs', url: 'about:blank', children: [] },
                ],
              }
            : parsed.method === 'script.callFunction'
              ? { type: 'success', realm: 'r', result: { type: 'null' } }
              : {};
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id: parsed.id, result })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    return { connection: new BidiConnection(transport), sent };
  }

  const call: EngineCall = { signal: new AbortController().signal, timeoutMs: 5000, origin: 'test' };

  it('adds the clock once, then one preload per call, and runs each call in every document of the handle', async () => {
    const { connection, sent } = browser();
    const preloads: string[] = [];
    const clock = new AttemptClock('firefox', {
      connection: () => connection,
      userContext: () => 'mine',
      addPreload: async (declaration) => {
        preloads.push(declaration);
      },
    });
    await clock.call({ method: 'install', ms: T }, call);
    await clock.call({ method: 'runFor', ms: 1000 }, call);
    expect(preloads).toHaveLength(3);
    expect(preloads[0]).toContain('"firefox"');
    expect(preloads[1]).toContain('"method":"install"');
    expect(preloads[2]).toContain('"method":"runFor"');
    const runs = sent.filter((command) => command.method === 'script.callFunction').map((command) => (command.params.target as { context: string }).context);
    expect(runs).toEqual(['tab', 'frame', 'tab', 'frame']);
  });

  it('gives calls made together their own sequence numbers, in call order', async () => {
    const { connection } = browser();
    const preloads: string[] = [];
    const clock = new AttemptClock('chromium', {
      connection: () => connection,
      userContext: () => 'mine',
      addPreload: async (declaration) => {
        preloads.push(declaration);
      },
    });
    await Promise.all([clock.call({ method: 'install', ms: T }, call), clock.call({ method: 'runFor', ms: 1000 }, call)]);
    expect(preloads.slice(1).map((declaration) => /"method":"(\w+)".*"seq":(\d+)/.exec(declaration)?.slice(1))).toEqual([
      ['install', '0'],
      ['runFor', '1'],
    ]);
  });

  it('adds no entry to the log once its step ended', async () => {
    const { connection } = browser();
    const preloads: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const clock = new AttemptClock('chromium', {
      connection: () => connection,
      userContext: () => 'mine',
      addPreload: async (declaration) => {
        preloads.push(declaration);
        if (preloads.length === 1) await held;
      },
    });
    await expect(clock.call({ method: 'install', ms: T }, { ...call, timeoutMs: 20 })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(preloads).toHaveLength(1);
    expect(await clock.now()).toBeUndefined();
  });

  it('aborts held realms without committing preloads when any realm rejects pauseAt, and keeps callback errors as EVALUATE_FAILED', async () => {
    const { connection } = browser();
    const preloads: string[] = [];
    const aborted: string[] = [];
    const clock = new AttemptClock('chromium', {
      connection: () => connection,
      userContext: () => 'mine',
      addPreload: async (declaration) => {
        preloads.push(declaration);
      },
    });
    await clock.call({ method: 'install', ms: T }, call);
    const preloadsAfterInstall = preloads.length;
    const origSend = connection.send.bind(connection);
    connection.send = ((method: string, params: Record<string, unknown>) => {
      if (method === 'script.callFunction') {
        const fn = String(params['functionDeclaration']);
        const ctx = (params['target'] as { context: string }).context;
        if (fn.includes('clock.holdForPause(')) return Promise.resolve({ type: 'success', result: { type: 'string', value: ctx === 'tab' ? 'ok' : 'past' } });
        if (fn.includes('clock.abortPause()')) {
          aborted.push(ctx);
          return Promise.resolve({ type: 'success', result: { type: 'undefined' } });
        }
      }
      return origSend(method as never, params as never);
    }) as typeof connection.send;
    await expect(clock.call({ method: 'pauseAt', ms: T + 100 }, call)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(aborted).toEqual(['tab']);
    expect(preloads).toHaveLength(preloadsAfterInstall);

    // A valid pauseAt whose callback throws the same error text still reports EVALUATE_FAILED and keeps the preload.
    connection.send = ((method: string, params: Record<string, unknown>) => {
      if (method === 'script.callFunction') {
        const fn = String(params['functionDeclaration']);
        if (fn.includes('clock.holdForPause(')) return Promise.resolve({ type: 'success', result: { type: 'string', value: 'ok' } });
        if (fn.includes('clock.runStructured(')) {
          return Promise.resolve({ type: 'success', result: { type: 'string', value: JSON.stringify({ kind: 'error', text: 'Error: Cannot fast-forward to the past' }) } });
        }
      }
      return origSend(method as never, params as never);
    }) as typeof connection.send;
    await expect(clock.call({ method: 'pauseAt', ms: T + 200 }, call)).rejects.toMatchObject({
      code: 'EVALUATE_FAILED',
      message: expect.stringContaining('Error: Cannot fast-forward to the past'),
    });
    expect(preloads).toHaveLength(preloadsAfterInstall + 1);
  });

  it('releases acknowledged realms immediately when pauseAt times out or is cancelled while another frame hangs', async () => {
    const { connection } = browser();
    const aborted: string[] = [];
    const clock = new AttemptClock('chromium', {
      connection: () => connection,
      userContext: () => 'mine',
      addPreload: async () => undefined,
    });
    await clock.call({ method: 'install', ms: T }, call);
    const origSend = connection.send.bind(connection);
    const hanging = deferred<{ type: 'success'; result: { type: 'string'; value: string } }>();
    connection.send = ((method: string, params: Record<string, unknown>) => {
      if (method === 'script.callFunction') {
        const fn = String(params['functionDeclaration']);
        const ctx = (params['target'] as { context: string }).context;
        if (fn.includes('clock.holdForPause(')) {
          return ctx === 'tab' ? Promise.resolve({ type: 'success', result: { type: 'string', value: 'ok' } }) : hanging.promise;
        }
        if (fn.includes('clock.abortPause()')) {
          aborted.push(ctx);
          return Promise.resolve({ type: 'success', result: { type: 'undefined' } });
        }
      }
      return origSend(method as never, params as never);
    }) as typeof connection.send;
    await expect(clock.call({ method: 'pauseAt', ms: T + 100 }, { ...call, timeoutMs: 20 })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    // Acknowledged frame is unfrozen immediately even though the hanging frame has not settled.
    expect(aborted).toEqual(['tab']);
    // When the hanging frame eventually answers ok, it is also released right away.
    hanging.resolve({ type: 'success', result: { type: 'string', value: 'ok' } });
    await vi.waitFor(() => expect(aborted).toEqual(['tab', 'frame']));
  });

  it('sends no live clock calls when the step expires while getTree is pending', async () => {
    const { connection, sent } = browser();
    let releaseTree!: () => void;
    const holdTree = new Promise<void>((resolve) => {
      releaseTree = resolve;
    });
    const origSend = connection.send.bind(connection);
    let holdNextTree = false;
    connection.send = ((method: string, params: Record<string, unknown>) => {
      if (method === 'browsingContext.getTree' && holdNextTree) {
        holdNextTree = false;
        return holdTree.then(() => origSend(method as never, params as never));
      }
      return origSend(method as never, params as never);
    }) as typeof connection.send;
    const clock = new AttemptClock('chromium', {
      connection: () => connection,
      userContext: () => 'mine',
      addPreload: async () => undefined,
    });
    await clock.call({ method: 'install', ms: T }, call);
    const callsBefore = sent.filter((item) => item.method === 'script.callFunction').length;
    holdNextTree = true;
    await expect(clock.call({ method: 'runFor', ms: 100 }, { ...call, timeoutMs: 20 })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    releaseTree();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(sent.filter((item) => item.method === 'script.callFunction')).toHaveLength(callsBefore);
  });
});
