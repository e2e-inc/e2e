/**
 * Call order across the channel. The channel may deliver overlapping
 * requests in any order, so the runner numbers everything the test starts on
 * a session at the moment it starts it, extension calls and the transport's
 * handle operations alike, and the host starts them in that order: call `n`
 * starts once every call before it has started or was given up. A call that
 * never reaches the point where the host starts it (it failed, was refused,
 * or was aborted first) gives its number up with `skip`, so it stalls
 * nothing. A call made inside a call the host made back (a route handler) is
 * not numbered: the call that holds it may hold an earlier number.
 *
 * Each session has one numbering on the runner and one gate on the host,
 * shared by the extension proxy and the transport through the session's
 * channel.
 */

import { EngineError } from '@e2e-dev/core/engine';
import { EXTENSION_METHOD_PREFIX, type SessionChannel } from '../channel.ts';

/** The method that tells the host to stop waiting for numbers. */
const SKIP_METHOD = `${EXTENSION_METHOD_PREFIX}skip`;

/** Where one numbered call is on the runner. */
type TicketState = 'fresh' | 'sent' | 'answered' | 'closed';

/** The runner's handle on one numbered call. */
export class Ticket {
  private state: TicketState = 'fresh';

  constructor(
    readonly seq: number,
    private readonly giveUp: (seq: number) => void,
  ) {}

  /** Marks the call as going out; throws once it was given up, so a late body never reaches the host. */
  send(): void {
    if (this.state === 'closed') throw new EngineError('INVALID_STATE', 'the call was given up before it reached the remote target', { retryable: false });
    this.state = 'sent';
  }

  /** The host answered: it started the call or gave it up itself. */
  answered(): void {
    if (this.state === 'sent') this.state = 'answered';
  }

  /** The host holds the call's place for a retry (it asked for a function's source). */
  reopen(): void {
    if (this.state === 'answered') this.state = 'fresh';
  }

  /** Whether the call was never sent. */
  get fresh(): boolean {
    return this.state === 'fresh';
  }

  /** Ends the call; the host hears to give its place up unless it answered. */
  close(): void {
    if (this.state === 'closed') return;
    const answered = this.state === 'answered';
    this.state = 'closed';
    if (!answered) this.giveUp(this.seq);
  }
}

/** The runner's numbering of one session. */
export class Numbering {
  private next = 1;
  /** Whether the code running now runs inside a call the host made back; the extension proxy sets it once it opens. */
  nested: () => boolean = () => false;

  constructor(private readonly channel: SessionChannel) {}

  /** The next place in line for a call the test starts now; none inside a call the host made back. */
  ticket(): Ticket | undefined {
    if (this.nested()) return undefined;
    return new Ticket(this.next++, (seq) => {
      if (this.channel.closed.aborted) return;
      // One that cannot be sent is moot: the session is closing, and closing drops every wait.
      this.channel.request(SKIP_METHOD, [seq]).catch(() => undefined);
    });
  }
}

/** The host's gate: starts numbered calls in the order the runner numbered them. */
export class Order {
  private next = 1;
  private readonly settled = new Set<number>();
  private readonly waiting = new Map<number, (() => void)[]>();

  /**
   * Runs `work` once every call before `seq` has started or was given up.
   * `work` calls `started` right after the engine's code began; with `held`
   * the place stays taken, for a retry of the same call. A call aborted while
   * it waits gives its place up and rejects with the abort's reason.
   */
  async run<T>(seq: number | undefined, signal: AbortSignal, work: (started: (held: boolean) => void) => Promise<T>): Promise<T> {
    if (seq === undefined) return work(() => undefined);
    let held = false;
    try {
      await this.turn(seq, signal);
      return await work((hold) => {
        held = hold;
        if (!hold) this.settle(seq);
      });
    } finally {
      if (!held) this.settle(seq);
    }
  }

  /** Gives `seq`'s place up: it started, ended, or will never start. */
  settle(seq: number): void {
    if (seq < this.next) return;
    this.settled.add(seq);
    while (this.settled.delete(this.next)) this.next += 1;
    for (const [waiting, wake] of this.waiting) {
      if (waiting > this.next) continue;
      this.waiting.delete(waiting);
      for (const resolve of wake) resolve();
    }
  }

  private turn(seq: number, signal: AbortSignal): Promise<void> | void {
    signal.throwIfAborted();
    if (seq <= this.next || this.settled.has(seq)) return;
    return new Promise<void>((resolve, reject) => {
      const go = (): void => {
        signal.removeEventListener('abort', stop);
        resolve();
      };
      const stop = (): void => {
        const queue = this.waiting.get(seq);
        queue?.splice(queue.indexOf(go), 1);
        if (queue?.length === 0) this.waiting.delete(seq);
        reject(signal.reason as Error);
      };
      const queue = this.waiting.get(seq) ?? [];
      queue.push(go);
      this.waiting.set(seq, queue);
      signal.addEventListener('abort', stop, { once: true });
    });
  }
}

const numberings = new WeakMap<SessionChannel, Numbering>();
const orders = new WeakMap<SessionChannel, Order>();

/** The runner's numbering of the session `channel` belongs to. */
export function numberingOf(channel: SessionChannel): Numbering {
  let numbering = numberings.get(channel);
  if (numbering === undefined) {
    numbering = new Numbering(channel);
    numberings.set(channel, numbering);
  }
  return numbering;
}

/** The host's gate of the session `channel` belongs to; the first call registers the handler that hears given-up numbers. */
export function orderOf(channel: SessionChannel): Order {
  let order = orders.get(channel);
  if (order === undefined) {
    const created = new Order();
    channel.handle(SKIP_METHOD, async (payload) => {
      if (Array.isArray(payload)) for (const seq of payload) if (isSeq(seq)) created.settle(seq);
      return null;
    });
    orders.set(channel, created);
    order = created;
  }
  return order;
}

/** Whether a value off the wire is a place in line. */
export function isSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
