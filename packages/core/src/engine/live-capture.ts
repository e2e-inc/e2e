import type { EngineCall } from './contract.ts';
import { raceAbort } from './timing.ts';

const LIVE_CALL_MS = 10_000;

const LIVE_STOP_ON_CLOSE_MS = 5_000;

export interface LiveSubscriber {
  clear?(): void;
  end(ended?: { readonly failure: unknown }): void;
}

export interface LiveSink<Item> {
  push(item: Item): void;
  clear(): void;
  fail(cause: unknown): void;
}

export interface LiveFeed<Item, Subscriber> {
  accept(item: Item): 'deliver' | 'drop' | { readonly failure: unknown };
  deliver(subscriber: Subscriber, item: Item): void;
  replay(subscriber: Subscriber): boolean;
  forget(): void;
}

export interface LiveCaptureParts<Item, Bounds, Subscriber extends LiveSubscriber> {
  readonly stopping: string;
  readonly supported: () => boolean;
  readonly start: (bounds: Bounds, sink: LiveSink<Item>, call: EngineCall) => Promise<void>;
  readonly stop: (call: EngineCall) => Promise<void>;
  readonly bounds: (subscribers: ReadonlySet<Subscriber>) => Bounds;
  readonly widens: (active: Bounds, wanted: Bounds) => boolean;
  readonly feed: LiveFeed<Item, Subscriber>;
  readonly restartOnClear?: () => boolean;
  readonly resync?: {
    readonly refreshes: (item: Item) => boolean;
    readonly windowMs: (active: Bounds) => number;
  };
}

export interface LiveRoute<Subscriber> {
  readonly supported: boolean;
  attach(subscriber: Subscriber): () => void;
  resync(subscriber: Subscriber): void;
}

export interface LiveCapture<Subscriber> {
  readonly route: LiveRoute<Subscriber>;
  clear(): void;
  shutdown(call: EngineCall): Promise<void>;
}

export function createLiveCapture<Item, Bounds, Subscriber extends LiveSubscriber>(parts: LiveCaptureParts<Item, Bounds, Subscriber>): LiveCapture<Subscriber> {
  const { feed } = parts;
  const subscribers = new Set<Subscriber>();
  let closed = false;
  let live = false;
  let running = false;
  let active: Bounds | undefined;
  let unstopped: { readonly failure: unknown } | undefined;
  let generation = 0;
  let queue: Promise<void> = Promise.resolve();
  let queued = 0;
  const lifetime = new AbortController();
  const starving = new Set<Subscriber>();
  let refreshedAt = Number.NEGATIVE_INFINITY;
  let resyncTimer: ReturnType<typeof setTimeout> | undefined;

  const cancelResync = (): void => {
    starving.clear();
    clearTimeout(resyncTimer);
    resyncTimer = undefined;
  };

  const forget = (): void => {
    feed.forget();
    cancelResync();
  };

  const push = (captured: number, item: Item): void => {
    if (captured !== generation || !running) return;
    const verdict = feed.accept(item);
    if (verdict === 'drop') return;
    if (verdict !== 'deliver') {
      fail(captured, verdict.failure);
      return;
    }
    if (parts.resync?.refreshes(item) === true) {
      refreshedAt = performance.now();
      cancelResync();
    }
    for (const subscriber of subscribers) tell(() => feed.deliver(subscriber, item));
  };

  const endAll = (ended?: { readonly failure: unknown }): void => {
    cancelResync();
    for (const subscriber of subscribers) {
      subscribers.delete(subscriber);
      tell(() => subscriber.end(ended));
    }
  };

  const halt = (): void => {
    running = false;
    forget();
    generation += 1;
  };

  const stopCapture = async (call: EngineCall): Promise<void> => {
    halt();
    try {
      await parts.stop(call);
      live = false;
      unstopped = undefined;
    } catch (cause) {
      unstopped = { failure: cause };
    }
  };

  const startCapture = async (bounds: Bounds): Promise<void> => {
    generation += 1;
    const captured = generation;
    live = true;
    running = true;
    active = bounds;
    try {
      await parts.start(
        bounds,
        {
          push: (item) => push(captured, item),
          clear: () => {
            if (captured === generation && running) forgetAll();
          },
          fail: (cause) => fail(captured, cause),
        },
        { signal: lifetime.signal, timeoutMs: LIVE_CALL_MS, origin: 'test' },
      );
    } catch (cause) {
      halt();
      endAll({ failure: cause });
      if (!closed) await stopCapture(backgroundCall());
    }
  };

  const fail = (captured: number, cause: unknown): void => {
    if (captured !== generation || !running) return;
    halt();
    endAll({ failure: cause });
    void enqueue(async () => {
      if (live && !closed) await stopCapture(backgroundCall());
    });
  };

  const reconcile = async (stale?: number): Promise<void> => {
    if (closed) return;
    if (subscribers.size === 0) {
      if (live) await stopCapture(backgroundCall());
      return;
    }
    const wanted = parts.bounds(subscribers);
    if (running && active !== undefined && stale !== generation && !parts.widens(active, wanted)) return;
    if (live) {
      await stopCapture(backgroundCall());
      if (live) {
        endAll(unstopped);
        return;
      }
      if (closed || subscribers.size === 0) return;
    }
    await startCapture(parts.bounds(subscribers));
  };

  const forgetAll = (): void => {
    forget();
    for (const subscriber of subscribers) tell(() => subscriber.clear?.());
  };

  const clear = (): void => {
    forgetAll();
    if (closed || !running || subscribers.size === 0 || parts.restartOnClear?.() !== true) return;
    const seen = generation;
    void enqueue(() => reconcile(seen));
  };

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    queued += 1;
    queue = queue.then(task).finally(() => {
      queued -= 1;
    });
    return queue;
  };

  const synced = (subscriber: Subscriber): boolean => {
    if (!running) return true;
    try {
      return feed.replay(subscriber);
    } catch {
      return true;
    }
  };

  const restartFor = (subscriber: Subscriber): void => {
    const seen = generation;
    const waitMs = parts.resync === undefined || active === undefined ? 0 : refreshedAt + parts.resync.windowMs(active) - performance.now();
    if (waitMs <= 0) {
      void enqueue(() => reconcile(seen));
      return;
    }
    starving.add(subscriber);
    resyncTimer ??= setTimeout(() => {
      cancelResync();
      void enqueue(() => reconcile(seen));
    }, Math.ceil(waitMs));
  };

  const route: LiveRoute<Subscriber> = {
    get supported() {
      return parts.supported();
    },
    attach(subscriber) {
      if (closed) {
        tell(() => subscriber.end());
        return () => undefined;
      }
      subscribers.add(subscriber);
      if (!synced(subscriber)) restartFor(subscriber);
      void enqueue(() => reconcile());
      return () => {
        if (!subscribers.delete(subscriber)) return;
        if (starving.delete(subscriber) && starving.size === 0) cancelResync();
        void enqueue(() => reconcile());
      };
    },
    resync(subscriber) {
      if (closed || !subscribers.has(subscriber)) return;
      if (!synced(subscriber)) restartFor(subscriber);
    },
  };

  let shutting: Promise<void> | undefined;
  const shutdown = async (call: EngineCall): Promise<void> => {
    closed = true;
    endAll();
    lifetime.abort();
    if (!live && queued === 0) return;
    const boundMs = Math.max(1, Math.floor(Math.min(LIVE_STOP_ON_CLOSE_MS, call.timeoutMs / 2)));
    const signal = AbortSignal.any([call.signal, AbortSignal.timeout(boundMs)]);
    await raceAbort(enqueue(async () => (live && !signal.aborted ? stopCapture({ signal, timeoutMs: boundMs, origin: call.origin }) : undefined)), signal, parts.stopping);
    if (live && unstopped !== undefined) throw unstopped.failure;
  };

  return {
    route,
    clear,
    shutdown: (call) => (shutting ??= shutdown(call)),
  };
}

export function highestBound<Subscriber>(subscribers: ReadonlySet<Subscriber>, read: (subscriber: Subscriber) => number | undefined): number | undefined {
  let most = 0;
  for (const subscriber of subscribers) {
    const value = read(subscriber);
    if (value === undefined) return undefined;
    most = Math.max(most, value);
  }
  return most === 0 ? undefined : most;
}

export function wider(running: number | undefined, asked: number | undefined): boolean {
  return running !== undefined && (asked === undefined || asked > running);
}

function backgroundCall(): EngineCall {
  return { signal: new AbortController().signal, timeoutMs: LIVE_CALL_MS, origin: 'test' };
}

function tell(hook: () => void): void {
  try {
    hook();
  } catch {
  }
}
