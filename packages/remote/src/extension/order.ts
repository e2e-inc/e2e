
import { EngineError } from '@e2e-dev/core/engine';
import { EXTENSION_METHOD_PREFIX, type SessionChannel } from '../channel.ts';

const SKIP_METHOD = `${EXTENSION_METHOD_PREFIX}skip`;

type TicketState = 'fresh' | 'sent' | 'answered' | 'closed';

export class Ticket {
  private state: TicketState = 'fresh';

  constructor(
    readonly seq: number,
    private readonly giveUp: (seq: number) => void,
    private readonly overtake: (seq: number) => void,
  ) {}

  send(): void {
    if (this.state === 'closed') throw new EngineError('INVALID_STATE', 'the call was given up before it reached the remote target', { retryable: false });
    this.overtake(this.seq);
    this.state = 'sent';
  }

  answered(): void {
    if (this.state === 'sent') this.state = 'answered';
  }

  get fresh(): boolean {
    return this.state === 'fresh';
  }

  close(): void {
    if (this.state === 'closed') return;
    const answered = this.state === 'answered';
    this.state = 'closed';
    if (!answered) this.giveUp(this.seq);
  }
}

export class Numbering {
  private next = 1;
  nested: () => boolean = () => false;
  private readonly parked = new Set<Ticket>();

  constructor(private readonly channel: SessionChannel) {}

  park(ticket: Ticket): void {
    if (ticket.fresh) this.parked.add(ticket);
  }

  claim(ticket: Ticket | undefined): Ticket | undefined {
    if (ticket?.fresh !== true) return this.ticket();
    this.parked.delete(ticket);
    return ticket;
  }

  ticket(): Ticket | undefined {
    if (this.nested()) return undefined;
    return new Ticket(
      this.next++,
      (seq) => {
        if (this.channel.closed.aborted) return;
        this.channel.request(SKIP_METHOD, [seq]).catch(() => undefined);
      },
      (seq) => {
        for (const waiting of this.parked) {
          if (waiting.seq >= seq) continue;
          this.parked.delete(waiting);
          waiting.close();
        }
      },
    );
  }
}

export class Order {
  private next = 1;
  private readonly settled = new Set<number>();
  private readonly waiting = new Map<number, (() => void)[]>();

  async run<T>(seq: number | undefined, signal: AbortSignal, work: (started: () => void) => Promise<T>): Promise<T> {
    if (seq === undefined) return work(() => undefined);
    try {
      await this.turn(seq, signal);
      return await work(() => this.settle(seq));
    } finally {
      this.settle(seq);
    }
  }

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

export function numberingOf(channel: SessionChannel): Numbering {
  let numbering = numberings.get(channel);
  if (numbering === undefined) {
    numbering = new Numbering(channel);
    numberings.set(channel, numbering);
  }
  return numbering;
}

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

export function isSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
