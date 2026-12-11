/**
 * The wait after an action the agent took, before it observes again. A
 * click that navigates leaves the old document on screen until the new one
 * commits, and a fixed pause is either too short for that or wasted on a
 * click that changes nothing. So the engine waits a short grace for a
 * navigation of the tab to start, and when one started, during the action or
 * in that grace, it waits for the new document's DOM to be parsed, as
 * `@e2e-dev/web` waits for `domcontentloaded` before it reads a page.
 */

import { isTimeoutReason, sleep } from '@e2e-dev/core/engine';
import type { BidiConnection } from './protocol/connection.ts';

/** The longest the engine waits for a navigation's DOM, as web's observation settle. */
const DOM_WAIT_MS = 5_000;

/** Events that end a navigation's wait: its DOM parsed, its load, a same-document jump, or its failure. */
const ENDING_EVENTS = [
  'browsingContext.domContentLoaded',
  'browsingContext.load',
  'browsingContext.fragmentNavigated',
  'browsingContext.navigationFailed',
  'browsingContext.navigationAborted',
] as const;

interface Started {
  readonly sequence: number;
  readonly navigation: string | null;
  readonly done: Promise<void>;
  readonly end: () => void;
}

/** Follows the navigations of every top-level context, for the wait after an agent's action. */
export class NavigationWatch {
  private sequence = 0;
  private readonly latest = new Map<string, Started>();
  private readonly waiters = new Set<() => void>();

  /** Subscribes to the navigation events and returns the functions that stop listening. A browser without an event leaves that ending to the time limit. */
  async follow(connection: BidiConnection): Promise<(() => void)[]> {
    await Promise.all(ENDING_EVENTS.map((event) => connection.send('session.subscribe', { events: [event] }).catch(() => undefined)));
    const ended = (info: { readonly context: string; readonly navigation: string | null }): void => {
      const started = this.latest.get(info.context);
      if (started !== undefined && (info.navigation === null || started.navigation === null || started.navigation === info.navigation)) started.end();
    };
    return [
      connection.on('browsingContext.navigationStarted', (info) => {
        this.started(info.context, info.navigation);
      }),
      connection.on('browsingContext.contextDestroyed', (info) => {
        this.latest.get(info.context)?.end();
        this.latest.delete(info.context);
      }),
      ...ENDING_EVENTS.map((event) => connection.on(event, ended)),
    ];
  }

  /** A mark to pass to `settle`: navigations that start after it are the action's. */
  mark(): number {
    return this.sequence;
  }

  /**
   * Waits up to `graceMs` for a navigation of `context` that started after
   * `since`, then for each such navigation's DOM, until the latest one is
   * parsed or `limitMs` passed. Resolves early once nothing is pending or when
   * `signal` aborts at the call's deadline (input already committed); rejects
   * only on caller cancellation.
   */
  async settle(context: string, since: number, graceMs: number, limitMs: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      if (isTimeoutReason(signal.reason)) return;
      await sleep(0, signal);
    }
    const deadline = Date.now() + Math.min(limitMs, DOM_WAIT_MS + graceMs);
    if (!this.startedSince(context, since)) await this.startWithin(context, since, Math.min(graceMs, deadline - Date.now()), signal);
    for (;;) {
      if (signal.aborted && isTimeoutReason(signal.reason)) return;
      const started = this.latest.get(context);
      if (started === undefined || started.sequence <= since) return;
      const left = deadline - Date.now();
      if (left <= 0) return;
      await raced(started.done, left, signal);
      if (signal.aborted && isTimeoutReason(signal.reason)) return;
      if (this.latest.get(context) === started) return;
    }
  }

  private started(context: string, navigation: string | null): void {
    this.latest.get(context)?.end();
    let end = (): void => undefined;
    const done = new Promise<void>((resolve) => {
      end = resolve;
    });
    this.sequence += 1;
    this.latest.set(context, { sequence: this.sequence, navigation, done, end });
    for (const wake of this.waiters) wake();
  }

  private startedSince(context: string, since: number): boolean {
    return (this.latest.get(context)?.sequence ?? 0) > since;
  }

  /** Resolves once a navigation of `context` started after `since`, or after `ms`. */
  private async startWithin(context: string, since: number, ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0) return;
    let wake = (): void => undefined;
    const woken = new Promise<void>((resolve) => {
      wake = () => {
        if (this.startedSince(context, since)) resolve();
      };
    });
    this.waiters.add(wake);
    try {
      await raced(woken, ms, signal);
    } finally {
      this.waiters.delete(wake);
    }
  }
}

/** Resolves when `pending` does, after `ms`, or when `signal` aborts with a deadline timeout; rejects on caller cancellation. */
async function raced(pending: Promise<void>, ms: number, signal: AbortSignal): Promise<void> {
  // An abort before the wait fires no listener: resolve on deadline timeout, reject on caller cancellation.
  if (signal.aborted) {
    if (isTimeoutReason(signal.reason)) return;
    await sleep(0, signal);
  }
  const stop = new AbortController();
  const onAbort = (): void => {
    stop.abort(signal.reason);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await Promise.race([pending, sleep(ms, stop.signal).catch(() => undefined)]);
    // Rejects with the engine's own cancellation error on caller cancellation, never on a call-deadline timeout after committed input.
    if (signal.aborted && !isTimeoutReason(signal.reason)) await sleep(0, signal);
  } finally {
    stop.abort();
    signal.removeEventListener('abort', onAbort);
  }
}
