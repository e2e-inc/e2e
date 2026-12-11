/**
 * One call's budget (as `@e2e-dev/electron` keeps it): its deadline, the check every input passes, and
 * whether any input went out, which decides how a failure is reported.
 */

import { Deadline, EngineError, isTimeoutReason, withTimeout, type EngineCall } from '@e2e-dev/core/engine';
import { translate } from './errors.ts';
import { withInputWindow, type InputWindow } from './input-window.ts';
import { withSendGate, type SendGate } from './protocol/connection.ts';

/** How long before the operation's end a wait inside it gives up, at most. */
const WAIT_MARGIN_MS = 250;

export class Budget {
  readonly call: EngineCall;
  readonly label: string;
  /** The operation's end. */
  readonly deadline: Deadline;
  /**
   * The deadline a wait inside the operation gives up at: a little before
   * the operation's own, so the wait reports what it waited for rather than a
   * bare timeout.
   */
  readonly waits: Deadline;
  private sent = false;
  /** Set when the timeout fired. The timer and the deadline read different clocks, so the timer can fire a millisecond before the deadline says it expired. */
  private ended = false;
  /** Aborted when the timeout fired, so commands held while a link reconnects are dropped. */
  private readonly over = new AbortController();
  private readonly gateSignal: AbortSignal;

  constructor(call: EngineCall, label: string) {
    this.call = call;
    this.label = label;
    this.deadline = new Deadline(call.timeoutMs);
    this.waits = waitDeadline(call.timeoutMs);
    this.gateSignal = AbortSignal.any([call.signal, this.over.signal]);
  }

  /** Whether the call still runs: not cancelled, and neither its timer nor its deadline says it ended. */
  live(): boolean {
    return !this.call.signal.aborted && !this.ended && !this.deadline.expired();
  }

  /** Throws once the call ended: its caller stopped waiting, and nothing more may reach the app. */
  check(): void {
    const reason = this.stopReason();
    if (reason !== undefined) throw reason;
  }

  /**
   * Sends one input, through the check. From here on a timeout or a vanished
   * node is `ACTION_MAY_HAVE_COMMITTED`, which the harness never retries. A
   * command held back while a reconnecting link is down is dropped when the
   * call ends first, and never counts as sent.
   */
  send<T>(input: () => Promise<T>): Promise<T> {
    this.check();
    const earlier = this.sent;
    this.sent = true;
    let starting = true;
    let inputHeld = false;
    let sentOnLink = false;
    // A page call inside may wait for the page library's install first: the window lets it see the operation end meanwhile, and
    // holds the input as not sent until the call goes out.
    const window: InputWindow = {
      check: () => this.check(),
      hold: () => {
        if (!starting || earlier) return () => undefined;
        inputHeld = true;
        this.sent = false;
        return () => {
          inputHeld = false;
          this.sent = true;
        };
      },
    };
    const gate: SendGate = {
      signal: this.gateSignal,
      stopped: () => this.stopReason(),
      hold: () => {
        if (!earlier && !sentOnLink && !inputHeld) this.sent = false;
      },
      sent: () => {
        if (inputHeld) return;
        sentOnLink = true;
        this.sent = true;
      },
    };
    try {
      return withInputWindow(window, () => withSendGate(gate, input));
    } finally {
      starting = false;
    }
  }

  /** Runs `work` under this call's send gate without marking `sent`, so held commands expire while the link is down while already-dispatched failures keep their existing classification. */
  gate<T>(work: () => T): T {
    this.check();
    return withSendGate({ signal: this.gateSignal, stopped: () => this.stopReason(), sent: () => undefined }, work);
  }

  /** Runs `work` within the budget and the call's signal, its failures translated into engine errors. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await untilAborted(() => withTimeout(work(), Math.max(1, this.deadline.remaining()), () => this.end()), this.call.signal, () => this.aborted());
    } catch (cause) {
      throw translate(cause, this.label, this.sent);
    }
  }

  /** What the call's abort means: its budget ran out (a timeout reason), or its caller cancelled it. */
  private aborted(): EngineError {
    if (isTimeoutReason(this.call.signal.reason)) {
      this.ended = true;
      this.over.abort();
      return this.timedOut();
    }
    return new EngineError('CANCELLED', `${this.label} was cancelled`, { retryable: false });
  }

  private end(): EngineError {
    this.ended = true;
    this.over.abort();
    return this.timedOut();
  }

  private stopReason(): Error | undefined {
    if (this.call.signal.aborted) return this.aborted();
    if (this.ended || this.deadline.expired()) return this.timedOut();
    return undefined;
  }

  private timedOut(): EngineError {
    return new EngineError('OPERATION_TIMEOUT', `${this.label} timed out after ${this.call.timeoutMs}ms`, { retryable: false });
  }
}

/**
 * `work`'s answer, or the error `aborted` makes once `signal` aborts: never
 * started on a signal that already did. `raceAbort` of `@e2e-dev/core/engine`
 * reads every abort as a cancellation, where a call's timeout reason is not one.
 */
async function untilAborted<T>(work: () => Promise<T>, signal: AbortSignal, aborted: () => Error): Promise<T> {
  if (signal.aborted) throw aborted();
  const pending = work();
  let listener: (() => void) | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        listener = () => {
          void pending.catch(() => undefined);
          reject(aborted());
        };
        if (signal.aborted) listener();
        else signal.addEventListener('abort', listener, { once: true });
      }),
    ]);
  } finally {
    if (listener !== undefined) signal.removeEventListener('abort', listener);
  }
}

/** The deadline a wait inside a call of `timeoutMs` gives up at: a little before the call's own, so it reports what it waited for rather than a bare timeout. */
export function waitDeadline(timeoutMs: number): Deadline {
  return new Deadline(Math.max(0, timeoutMs - Math.min(WAIT_MARGIN_MS, timeoutMs / 10)));
}

/** Runs `work` on a budget of the call's own. */
export function withBudget<T>(call: EngineCall, label: string, work: (budget: Budget) => Promise<T>): Promise<T> {
  const budget = new Budget(call, label);
  return budget.run(() => work(budget));
}

/** A promise's answer, or `late` when it takes longer than `ms`. Its failure is the caller's to read. */
export function answerOr<T>(pending: Promise<T>, ms: number, late: T): Promise<T> {
  const unanswered = new Error('no answer in time');
  return withTimeout(pending, Math.max(1, ms), () => unanswered).catch((cause: unknown) => (cause === unanswered ? late : Promise.reject(cause)));
}

/** A promise's answer, or undefined when it fails or takes longer than `ms`: for a question the caller can do without. */
export function answerWithin<T>(pending: Promise<T>, ms: number): Promise<T | undefined> {
  return withTimeout(pending, Math.max(1, ms), () => new Error('no answer in time')).catch(() => undefined);
}
