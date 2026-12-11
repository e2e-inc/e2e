/**
 * `context.clock`: the page clock of `@e2e-dev/web`, with Playwright's
 * grammar and semantics, on WebDriver BiDi. The fake time functions are this
 * engine's own (`in-page/clock.ts`). Each call is one entry of the context's
 * log: a preload script hands it to every document that starts later (the
 * documents of a user context that replaces the handle's included), and
 * `script.callFunction` runs it in every document of the handle now, each
 * tab's and each frame's.
 */

import { types } from 'node:util';
import { TestError, type EngineCall } from '@e2e-dev/core/engine';
import { answerOr, withBudget } from './budget.ts';
import { frameGone } from './errors.ts';
import { pageClock, type ClockEntry } from './in-page/clock.ts';
import type { BrowserName } from './install/index.ts';
import type { BidiConnection } from './protocol/connection.ts';

/** A point in time: epoch milliseconds, a string `Date` parses, or a `Date`. */
export type ClockTime = number | string | Date;

/** A span of time: milliseconds, or a `'ss'`, `'mm:ss'`, or `'hh:mm:ss'` string. */
export type ClockTicks = number | string;

/**
 * Controls time in the pages of the context, as `@e2e-dev/web`'s
 * `context.clock` does: `Date`, `performance`, timers,
 * `requestAnimationFrame`, and `requestIdleCallback` in every tab and frame,
 * the ones the app opens included, from the call on. A navigation,
 * `app.restart()`, and `app.clearState()` keep the clock; nothing outside
 * the page (the test's own timeouts, the harness's waits, workers) follows it.
 */
export interface BrowserClock {
  /**
   * Replaces the page's time functions with fake ones that start at `time`
   * (default: now) and run on in real time until `pauseAt` or
   * `setFixedTime`. Every other method installs the clock first if needed,
   * starting at the Unix epoch.
   */
  install(options?: { time?: ClockTime }): Promise<void>;
  /** Jumps the clock ahead by `ticks`, firing each due timer at most once, as when a laptop wakes. */
  fastForward(ticks: ClockTicks): Promise<void>;
  /** Advances the clock by `ticks`, firing every timer due on the way. */
  runFor(ticks: ClockTicks): Promise<void>;
  /** Fast-forwards to `time` and pauses there: timers fire only through `runFor` and `fastForward`. */
  pauseAt(time: ClockTime): Promise<void>;
  /** Lets a paused clock run on in real time. */
  resume(): Promise<void>;
  /** Makes `Date.now()` and `new Date()` return `time` from now on, while timers keep running. */
  setFixedTime(time: ClockTime): Promise<void>;
  /** Sets the wall time to `time` without firing a timer, as when the system clock changes. */
  setSystemTime(time: ClockTime): Promise<void>;
}

/** One clock call with its argument resolved to milliseconds. */
export type ClockCall =
  | { readonly method: 'install' | 'pauseAt' | 'setFixedTime' | 'setSystemTime' | 'fastForward' | 'runFor'; readonly ms: number }
  | { readonly method: 'resume' };

/** What the clock asks of the surface: the browser, the handle's user context, and a preload script added for the rest of the handle. */
export interface ClockHost {
  connection(): BidiConnection;
  userContext(): string | undefined;
  addPreload(declaration: string): Promise<(() => Promise<void>) | void>;
}

/** The calls that run the page's timers while they move the clock. */
const RUNS_TIMERS: ReadonlySet<ClockCall['method']> = new Set(['runFor', 'fastForward', 'pauseAt']);

/** The handle's clock: its log, and the calls that run an entry in every document of the handle. */
export class AttemptClock {
  private readonly entries: ClockEntry[] = [];
  /** Whether the base `pageClock` preload script has been registered on the handle. */
  private installed = false;
  /** Monotonic sequence counter so rolling back a failed entry never reuses a sequence number. */
  private nextSeq = 0;
  /** The call running now, if any: calls run one at a time, so each takes the next sequence number and every document runs them in call order. */
  private running: Promise<void> = Promise.resolve();

  constructor(
    private readonly browser: BrowserName,
    private readonly host: ClockHost,
  ) {}

  /**
   * Runs one checked clock call as the step's call, after any call of the
   * handle still running. `pauseAt` is compared with the page clock first,
   * so a time before it is refused before anything moves.
   */
  async call(call: ClockCall, engineCall: EngineCall): Promise<void> {
    const turn = this.running.then(() => this.callNow(call, engineCall));
    this.running = turn.catch(() => undefined);
    await turn;
  }

  /** Runs `call` now: the log entry, its preload, and the entry in every document of the handle. */
  private async callNow(call: ClockCall, engineCall: EngineCall): Promise<void> {
    const label = `context.clock.${call.method}`;
    let connection: BidiConnection | undefined;
    const heldContexts: string[] = [];
    let abandoned = false;
    const releaseHeld = async (): Promise<void> => {
      abandoned = true;
      if (connection === undefined || heldContexts.length === 0) return;
      const active = connection;
      const toRelease = heldContexts.splice(0);
      await Promise.all(toRelease.map((context) => abortPause(active, context)));
    };
    try {
      await withBudget(engineCall, label, async (budget) => {
        const active = this.host.connection();
        connection = active;
        if (call.method === 'pauseAt') {
          // Phase 1: validate and hold every live realm steady before committing preloads or running callbacks.
          const preContexts = await this.contexts();
          if (preContexts.length > 0 && this.entries.length > 0) {
            const holds = await budget.send(() =>
              Promise.all(
                preContexts.map(async (context) => {
                  const status = await holdForPause(active, context, this.browser, call.ms);
                  if (status === 'ok') {
                    // If preflight already failed, timed out, or was cancelled while this hold was pending, resume immediately.
                    if (abandoned) void abortPause(active, context);
                    else heldContexts.push(context);
                  }
                  return { context, status };
                }),
              ),
            );
            if (holds.some((hold) => hold.status === 'past')) {
              await releaseHeld();
              throw pausedInThePast(label);
            }
          }
        }
        const entry: ClockEntry = { method: call.method, ms: 'ms' in call ? call.ms : 0, at: Date.now(), seq: this.nextSeq++ };
        let removeEntryPreload: (() => Promise<void>) | undefined;
        // The preload scripts first, so a document that starts while the call runs gets the entry from them.
        await budget.send(async () => {
          if (!this.installed) {
            await this.host.addPreload(clockPreload(this.browser));
            this.installed = true;
            // The step may have ended while the browser took the clock: add nothing to the log once it did.
            budget.check();
          }
          this.entries.push(entry);
          try {
            const undo = await this.host.addPreload(entryPreload(entry));
            if (typeof undo === 'function') removeEntryPreload = undo;
          } catch (cause) {
            this.dropEntry(entry);
            throw cause;
          }
        });
        budget.check();
        const contexts = await this.contexts();
        const results = await budget.send(() => Promise.all(contexts.map((context) => runEntry(active, context, this.browser, entry))));
        heldContexts.length = 0;
        const past = results.some((result) => result.kind === 'past');
        if (past) {
          this.dropEntry(entry);
          await removeEntryPreload?.();
          throw pausedInThePast(label);
        }
        const failure = results.find((result): result is { readonly kind: 'error'; readonly text: string } => result.kind === 'error');
        if (failure !== undefined) throw clockFailure(label, call.method, failure.text);
      });
    } catch (cause) {
      await answerOr(releaseHeld(), 500, undefined);
      throw cause;
    }
  }
  /** Removes one log entry by identity, safe even when another call has already appended after it. */
  private dropEntry(entry: ClockEntry): void {
    const index = this.entries.indexOf(entry);
    if (index !== -1) this.entries.splice(index, 1);
  }

  /** The latest time a page clock of the handle reads, across every document; undefined before the clock is installed. */
  async now(): Promise<number | undefined> {
    if (this.entries.length === 0) return undefined;
    const connection = this.host.connection();
    const times = await Promise.all((await this.contexts()).map((context) => readNow(connection, context)));
    const known = times.filter((time): time is number => time !== undefined);
    return known.length === 0 ? undefined : Math.max(...known);
  }

  /** Every browsing context of the handle's user context: each tab, and each frame in it. */
  private async contexts(): Promise<string[]> {
    const userContext = this.host.userContext();
    if (userContext === undefined) return [];
    const { contexts } = await this.host.connection().send('browsingContext.getTree', {});
    const ids: string[] = [];
    const walk = (infos: readonly { readonly context: string; readonly children?: readonly unknown[] | null }[]): void => {
      for (const info of infos) {
        ids.push(info.context);
        walk((info.children ?? []) as typeof infos);
      }
    };
    walk(contexts.filter((info) => info.userContext === userContext));
    return ids;
  }
}

/** Literal browser name for preload code generation, from the closed set of supported browsers. */
function literalBrowser(browser: BrowserName): '"chromium"' | '"firefox"' {
  return browser === 'firefox' ? '"firefox"' : '"chromium"';
}

/** Literal method name for preload code generation, from the closed set of clock methods. */
function literalMethod(method: ClockEntry['method']): string {
  switch (method) {
    case 'install':
      return '"install"';
    case 'pauseAt':
      return '"pauseAt"';
    case 'setFixedTime':
      return '"setFixedTime"';
    case 'setSystemTime':
      return '"setSystemTime"';
    case 'fastForward':
      return '"fastForward"';
    case 'runFor':
      return '"runFor"';
    case 'resume':
      return '"resume"';
  }
}

/** Finite numeric literal for preload code generation. */
function literalNumber(value: number): string {
  return Number.isFinite(value) ? String(value) : '0';
}

/**
 * The base preload script: stores a lazy factory without replacing `Date` or
 * timers until the first committed `entryPreload` invokes it, so a timed-out
 * first call leaves future documents untouched.
 */
function clockPreload(browser: BrowserName): string {
  return `() => { globalThis[Symbol.for('e2e.bidi.clock.factory')] = () => (${pageClock.toString()})(${literalBrowser(browser)}); }`;
}

/** The preload script that installs the page clock (if not yet active) and hands a document one entry of the log. */
function entryPreload(entry: ClockEntry): string {
  return `() => { const clock = globalThis[Symbol.for('e2e.bidi.clock')] ?? globalThis[Symbol.for('e2e.bidi.clock.factory')]?.(); clock?.log({"method":${literalMethod(entry.method)},"ms":${literalNumber(entry.ms)},"at":${literalNumber(entry.at)},"seq":${literalNumber(entry.seq)}}); }`;
}
/**
 * The function that runs one entry in a document, installing the clock there
 * first if needed: a JSON-encoded structured outcome distinguishing past-time
 * validation from page timer exceptions.
 */
const RUN_ENTRY = `async function (browser, entry) {
  const clock = (${pageClock.toString()})(browser);
  return JSON.stringify(await clock.runStructured(JSON.parse(entry)));
}`;

/** Phase 1 of `pauseAt`: validates and holds the realm steady without running callbacks. */
const HOLD_PAUSE = `async function (browser, targetMs) {
  const clock = (${pageClock.toString()})(browser);
  return await clock.holdForPause(targetMs);
}`;

/** Reverses a `HOLD_PAUSE` when another realm rejected the pause or the step ended before commit. */
const ABORT_PAUSE = `function () {
  const clock = globalThis[Symbol.for('e2e.bidi.clock')];
  if (clock !== undefined) clock.abortPause();
}`;

/** The function that reads a document's clock, or null where it has none. */
const READ_NOW = `function () {
  const clock = globalThis[Symbol.for('e2e.bidi.clock')];
  return clock === undefined ? null : clock.now();
}`;

/** Structured result of running one entry in a browsing context. */
type RunOutcome = { readonly kind: 'ok' } | { readonly kind: 'past' } | { readonly kind: 'error'; readonly text: string };

/** Holds one browsing context steady for `pauseAt` validation; `'gone'` when the document navigated or closed. */
async function holdForPause(connection: BidiConnection, context: string, browser: string, targetMs: number): Promise<'ok' | 'past' | 'gone'> {
  try {
    const answer = await connection.send('script.callFunction', {
      functionDeclaration: HOLD_PAUSE,
      target: { context },
      arguments: [
        { type: 'string', value: browser },
        { type: 'number', value: targetMs },
      ],
      awaitPromise: true,
      resultOwnership: 'none',
    });
    if (answer.type === 'exception') return 'gone';
    const result = answer.result as { readonly type: string; readonly value?: unknown };
    return result.type === 'string' && result.value === 'past' ? 'past' : 'ok';
  } catch (cause) {
    if (frameGone(cause)) return 'gone';
    throw cause;
  }
}

/** Releases a realm held by `holdForPause`; ignores frames that already navigated or closed. */
async function abortPause(connection: BidiConnection, context: string): Promise<void> {
  try {
    await connection.send('script.callFunction', {
      functionDeclaration: ABORT_PAUSE,
      target: { context },
      arguments: [],
      awaitPromise: false,
      resultOwnership: 'none',
    });
  } catch {
    // Best-effort resume; a frame that closed needs nothing resumed.
  }
}

/**
 * Runs one entry in a browsing context: structured outcome distinguishing
 * past-time validation from page timer exceptions. A context that navigated or
 * closed under the call has no document to run it in, and a new document gets
 * the entry from its preload.
 */
async function runEntry(connection: BidiConnection, context: string, browser: string, entry: ClockEntry): Promise<RunOutcome> {
  try {
    const answer = await connection.send('script.callFunction', {
      functionDeclaration: RUN_ENTRY,
      target: { context },
      arguments: [
        { type: 'string', value: browser },
        { type: 'string', value: JSON.stringify(entry) },
      ],
      awaitPromise: true,
      resultOwnership: 'none',
    });
    if (answer.type === 'exception') return { kind: 'error', text: answer.exceptionDetails.text };
    const result = answer.result as { readonly type: string; readonly value?: unknown };
    if (result.type === 'string' && typeof result.value === 'string') {
      try {
        const parsed: unknown = JSON.parse(result.value);
        if (typeof parsed === 'object' && parsed !== null) {
          const kind = Reflect.get(parsed, 'kind');
          const text = Reflect.get(parsed, 'text');
          if (kind === 'ok') return { kind: 'ok' };
          if (kind === 'past') return { kind: 'past' };
          if (kind === 'error' && typeof text === 'string') return { kind: 'error', text };
        }
      } catch {
        return { kind: 'error', text: result.value };
      }
    }
    return { kind: 'ok' };
  } catch (cause) {
    if (frameGone(cause)) return { kind: 'ok' };
    throw cause;
  }
}
/** The time one browsing context's clock reads, or undefined where it has none or the document went away. */
async function readNow(connection: BidiConnection, context: string): Promise<number | undefined> {
  try {
    const answer = await connection.send('script.callFunction', {
      functionDeclaration: READ_NOW,
      target: { context },
      arguments: [],
      awaitPromise: false,
      resultOwnership: 'none',
    });
    if (answer.type === 'exception') return undefined;
    const result = answer.result as { readonly type: string; readonly value?: unknown };
    return result.type === 'number' && typeof result.value === 'number' ? result.value : undefined;
  } catch (cause) {
    if (frameGone(cause)) return undefined;
    throw cause;
  }
}

/**
 * Classifies an exception a clock call threw in a page. A call that runs
 * timers reports what page code threw as `EVALUATE_FAILED`, as `@e2e-dev/web`
 * reports it; past-time validation is handled by the structured `past` outcome
 * so a callback's message text can never be misclassified as `INVALID_ARGUMENT`.
 */
export function clockFailure(label: string, method: ClockCall['method'], text: string, past = false): Error {
  if (past) return pausedInThePast(label);
  const first = text.split('\n', 1)[0]!;
  if (RUNS_TIMERS.has(method)) return new TestError('EVALUATE_FAILED', `${label}: a page timer threw: ${first}`);
  return new Error(`the page clock failed: ${first}`);
}
/** `pauseAt` to a time before the clock's current time: the test's argument, refused. */
function pausedInThePast(label: string): TestError {
  return new TestError('INVALID_ARGUMENT', `${label}: the time is before the clock's current time`);
}

/**
 * Epoch milliseconds of `time`, or `INVALID_ARGUMENT`. Strings parse as
 * `new Date(string)` parses them in the runner's process; an empty string
 * is refused.
 */
export function clockTime(api: string, time: unknown): number {
  const ms = timeValue(time);
  if (ms === undefined) {
    throw new TestError('INVALID_ARGUMENT', `${api} takes epoch milliseconds, a date string, or a valid Date, got ${describe(time)}`);
  }
  return ms;
}

/**
 * Milliseconds of `ticks`, or `INVALID_ARGUMENT`: a finite number of zero or
 * more, or `'ss'`, `'mm:ss'`, `'hh:mm:ss'` with every field under 60.
 */
export function clockTicks(api: string, ticks: unknown): number {
  const ms = ticksValue(ticks);
  if (ms === undefined) {
    throw new TestError('INVALID_ARGUMENT', `${api} takes milliseconds of zero or more, or 'ss', 'mm:ss', or 'hh:mm:ss', got ${describe(ticks)}`);
  }
  return ms;
}

/** A value as an error message shows it: a string quoted, another primitive as written, anything else by its kind. */
function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return 'an array';
  return typeof value === 'object' ? 'an object' : typeof value;
}

/** Epoch milliseconds of a time inside the range a `Date` holds (±8.64e15), or undefined. */
function timeValue(time: unknown): number | undefined {
  const parsed =
    typeof time === 'number' || (typeof time === 'string' && time.trim() !== '')
      ? new Date(time).getTime()
      : types.isDate(time)
        ? time.getTime()
        : Number.NaN;
  if (!Number.isFinite(parsed)) return undefined;
  // A number keeps its fraction.
  return typeof time === 'number' ? time : parsed;
}

const TICKS_PATTERN = /^(\d\d:){0,2}\d\d?$/;

function ticksValue(ticks: unknown): number | undefined {
  if (typeof ticks === 'number') return Number.isFinite(ticks) && ticks >= 0 ? ticks : undefined;
  if (typeof ticks !== 'string' || !TICKS_PATTERN.test(ticks)) return undefined;
  const fields = ticks.split(':').map(Number);
  if (fields.some((field) => field >= 60)) return undefined;
  return fields.reduce((seconds, field) => seconds * 60 + field, 0) * 1000;
}

/** The step label of a time argument, read defensively since the label runs before validation. */
export function clockTimeLabel(time: unknown): string {
  const ms = timeValue(time);
  return ms === undefined ? '' : new Date(ms).toISOString();
}

/** The step label of a ticks argument: milliseconds, or the string as given. */
export function clockTicksLabel(ticks: unknown): string {
  if (ticksValue(ticks) === undefined) return '';
  return typeof ticks === 'number' ? `${ticks}ms` : String(ticks);
}

/** The step label of `install`: its start time, if it names one. */
export function clockInstallLabel(options: unknown): string {
  if (typeof options !== 'object' || options === null) return '';
  return clockTimeLabel(Reflect.get(options, 'time'));
}
