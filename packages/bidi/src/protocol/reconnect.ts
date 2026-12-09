/**
 * A BiDi transport that outlives the link under it: when the chromium-bidi
 * mapper or its DevTools connection drops, the next command opens a new
 * link to the same browser and the session carries on. The browsing and
 * user contexts are the browser's own (CDP target and browser context ids),
 * so the tabs an attempt holds keep their ids; what lived only in the old
 * session (subscriptions, preload scripts, intercepts, emulation, a tab's
 * viewport) is sent again on the new link, and the ids the new link gives
 * back are mapped to the ones the engine already holds.
 *
 * Events the new link sends while the state is sent again (a request the
 * restored intercept already holds) wait until the state is in place, then
 * reach the engine in order, before the commands queued meanwhile.
 *
 * Commands in flight when the link dropped are failed, never sent again:
 * whether the browser ran one is unknown. A command sent while the link is
 * down waits for the new one, and is dropped, never sent, once its caller
 * stopped waiting (its gate aborted). A reconnect that fails closes the
 * transport for good.
 */

import type { BidiTransport, SendGate } from './connection.ts';

/** One link to the browser with an open BiDi session: the transport, and how to end it with whatever process carries it. */
export interface BidiLink {
  readonly transport: BidiTransport;
  close(): void;
}

/** Commands that add something to the session, with the result field naming what they added. */
const ADDERS: Readonly<Record<string, string>> = {
  'session.subscribe': 'subscription',
  'script.addPreloadScript': 'script',
  'network.addIntercept': 'intercept',
  'network.addDataCollector': 'collector',
};

/** Commands that remove what an adder added, by the parameter holding its id (a list for `session.unsubscribe`). */
const REMOVERS: Readonly<Record<string, string>> = {
  'session.unsubscribe': 'subscriptions',
  'script.removePreloadScript': 'script',
  'network.removeIntercept': 'intercept',
  'network.removeDataCollector': 'collector',
};

/** Commands that name what an adder added without removing it, by the parameter holding its id. */
const REFERRERS: Readonly<Record<string, string>> = {
  'network.getData': 'collector',
  'network.disownData': 'collector',
};

/** Commands that set session state for some contexts, where the last one sent for the same contexts is the one that holds. */
function isSetter(method: string): boolean {
  return (
    method.startsWith('emulation.') ||
    method === 'browsingContext.setViewport' ||
    method === 'browser.setDownloadBehavior' ||
    method === 'network.setExtraHeaders' ||
    method === 'network.setCacheBehavior'
  );
}

/** Ids of the commands this transport sends itself, far above any the connection reaches, so a response is never taken for the connection's. */
const OWN_ID_BASE = 2 ** 52;

/** One piece of session state to send again on a new link. */
interface StateEntry {
  readonly method: string;
  readonly params: Record<string, unknown>;
  /** For a setter: what it set state for; a later setter with the same key replaces it. */
  readonly key?: string;
  /** For an adder: its result field, the id the engine holds (from the link it was sent on), and the id on the current link. */
  readonly idField?: string;
  knownId?: string;
  currentId?: string;
}

/** A message the connection sent while the link was down, and how to tell it whether it went out. */
interface Queued {
  readonly message: string;
  readonly gate: SendGate | undefined;
  readonly sent: () => void;
  readonly dropped: (cause: Error) => void;
}

interface Waiter {
  readonly resolve: (result: Record<string, unknown>) => void;
  readonly reject: (cause: Error) => void;
}

/** A message the connection sent, read from the start of its text: `BidiConnection` writes `{"id":…,"method":"…"` first. */
const HEAD = /^\{"id":(\d+),"method":"([^"]+)"/;
/** A response's id, read from the start of its text. */
const RESPONSE_ID = /"id":(\d+)/;
/** Where an event lists the intercepts that hold its request. */
const INTERCEPTS = '"intercepts":';

export interface ReconnectingTransportOptions {
  /** Opens a new link to the same browser, with a session on it. */
  readonly reopen: (signal: AbortSignal) => Promise<BidiLink>;
  /** How long one reconnect, the new link and the state sent on it, may take. */
  readonly timeoutMs: number;
  /** Called once the link dropped, with why: the connection rejects the commands it has in flight. */
  readonly onDrop: (reason: string) => void;
}

export class ReconnectingTransport implements BidiTransport {
  private link: BidiLink | undefined;
  private deliver: (message: string) => void = () => undefined;
  private closeHandler: ((reason?: string) => void) | undefined;
  private closing = false;
  private closed = false;
  /** Messages the connection sent while the link was down, sent once a new one is up. */
  private queued: Queued[] = [];
  private reconnecting: Promise<void> | undefined;
  private dropReason = '';
  private readonly state: StateEntry[] = [];
  /** Adders sent on the current link whose result has not come yet, by the connection's id. */
  private readonly pendingAdds = new Map<number, StateEntry>();
  private readonly ownWaiters = new Map<number, Waiter>();
  /**
   * The ids the current link gave the adders sent again on it, to the ids
   * the engine holds for them; empty until a reconnect gives one another id.
   * An adder removed since keeps its line: an event the browser sent before
   * the removal still names it.
   */
  private renamed = new Map<string, string>();
  /** The link a reconnect sends the session's state on, and the messages it sent meanwhile that were not the transport's own. */
  private replaying: { readonly link: BidiLink; readonly held: string[] } | undefined;
  private nextOwnId = OWN_ID_BASE;
  /** How many links were opened after the first; for tests and messages. */
  reconnects = 0;

  constructor(
    first: BidiLink,
    private readonly options: ReconnectingTransportOptions,
  ) {
    this.adopt(first);
  }

  send(message: string, gate?: SendGate): void | Promise<void> {
    if (this.closed) throw new Error('the browser connection is closed');
    if (this.link === undefined) return this.hold(message, gate);
    this.link.transport.send(this.track(message));
  }

  /** Queues a message until a new link is up, and drops it once its gate aborts first. */
  private hold(message: string, gate: SendGate | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const gaveUp = (): Error => new Error('not sent: its caller stopped waiting while the browser connection was down');
      if (gate?.signal.aborted === true) {
        reject(gaveUp());
        return;
      }
      const abandon = (): void => {
        const index = this.queued.indexOf(entry);
        if (index < 0) return;
        this.queued.splice(index, 1);
        reject(gaveUp());
      };
      const entry: Queued = {
        message,
        gate,
        sent: () => {
          gate?.signal.removeEventListener('abort', abandon);
          resolve();
        },
        dropped: (cause) => {
          gate?.signal.removeEventListener('abort', abandon);
          reject(cause);
        },
      };
      gate?.signal.addEventListener('abort', abandon, { once: true });
      this.queued.push(entry);
      this.reconnecting ??= this.reconnect();
    });
  }

  onMessage(handler: (message: string) => void): void {
    this.deliver = handler;
  }

  onClose(handler: (reason?: string) => void): void {
    this.closeHandler = handler;
  }

  close(): void {
    if (this.closing) return;
    this.closing = true;
    this.closed = true;
    const queued = this.queued;
    this.queued = [];
    for (const entry of queued) entry.dropped(new Error('the browser connection is closed'));
    const link = this.link;
    this.link = undefined;
    link?.close();
    // A reconnect sending the state again stops at its next step, and its new link goes with the transport.
    const replay = this.replaying;
    this.replaying = undefined;
    replay?.link.close();
    for (const waiter of this.ownWaiters.values()) waiter.reject(new Error('the browser connection is closed'));
    this.ownWaiters.clear();
  }

  /** Makes `link` the current one: its messages reach the connection, and its drop starts the wait for the next command. */
  private adopt(link: BidiLink): void {
    this.link = link;
    link.transport.onMessage((message) => this.receive(link, message));
    link.transport.onClose((reason) => this.dropped(link, reason));
  }

  /** The link went away: by the engine's close, or on its own, which fails what was in flight and waits for the next command to reconnect. */
  private dropped(link: BidiLink, reason: string | undefined): void {
    if (this.link !== link || this.closing) return;
    this.link = undefined;
    this.dropReason = reason === undefined || reason === '' ? 'the link closed' : reason;
    // The adders in flight failed with the drop, so the engine holds none of their ids.
    for (const entry of this.pendingAdds.values()) this.forget(entry);
    this.pendingAdds.clear();
    for (const waiter of this.ownWaiters.values()) waiter.reject(new Error(this.dropReason));
    this.ownWaiters.clear();
    link.close();
    this.options.onDrop(this.dropReason);
  }

  /** Opens a new link, sends the session's state on it, then the commands queued meanwhile; closes the transport for good when any of it fails. */
  private async reconnect(): Promise<void> {
    const reason = this.dropReason;
    const signal = AbortSignal.timeout(this.options.timeoutMs);
    let link: BidiLink | undefined;
    try {
      link = await this.reopenWithin(signal);
      if (this.closing) {
        link.close();
        return;
      }
      this.reconnects += 1;
      // Messages of the new link reach this transport before the state is sent, so its responses are read; the rest wait until the state is in place.
      const opened = link;
      const replay = { link: opened, held: [] as string[] };
      this.replaying = replay;
      opened.transport.onMessage((message) => this.receive(opened, message));
      let lost: string | undefined;
      opened.transport.onClose((closeReason) => {
        lost = closeReason ?? 'the link closed';
        for (const waiter of this.ownWaiters.values()) waiter.reject(new Error(lost));
        this.ownWaiters.clear();
      });
      // A copy: an entry the browser no longer takes is dropped from the state while this runs.
      for (const entry of this.state.slice()) {
        if (lost !== undefined) throw new Error(lost);
        signal.throwIfAborted();
        if (this.closing) throw new Error('the browser connection is closed');
        const result = await this.ownCommand(opened, entry.method, entry.params, signal).catch((cause: unknown) => {
          if (lost !== undefined || signal.aborted || this.closing) throw cause;
          // A piece of state the browser no longer takes (a context that closed meanwhile) is left behind; the rest still holds.
          return undefined;
        });
        if (entry.idField !== undefined) {
          const id = result?.[entry.idField];
          if (typeof id === 'string') entry.currentId = id;
          else this.forget(entry);
        }
      }
      if (lost !== undefined) throw new Error(lost);
      if (this.closing) throw new Error('the browser connection is closed');
      this.renamed = new Map(this.state.flatMap((entry) => (entry.knownId !== undefined && entry.currentId !== undefined && entry.currentId !== entry.knownId ? [[entry.currentId, entry.knownId] as const] : [])));
      this.link = undefined;
      this.adopt(opened);
      this.replaying = undefined;
      for (const message of replay.held) this.deliverCurrent(message);
      const queued = this.queued;
      this.queued = [];
      for (const entry of queued) {
        // A caller that gave up while the link was down may not have its input reach the page now; the abort listener normally removed it already.
        if (entry.gate?.signal.aborted === true) {
          entry.dropped(new Error('not sent: its caller stopped waiting while the browser connection was down'));
          continue;
        }
        opened.transport.send(this.track(entry.message));
        entry.sent();
      }
    } catch (cause) {
      link?.close();
      if (this.closing) return;
      this.closed = true;
      const queued = this.queued;
      this.queued = [];
      const why = cause instanceof Error ? cause.message : String(cause);
      const message = `the browser connection dropped (${reason}) and reconnecting failed: ${signal.aborted ? `no new connection within ${this.options.timeoutMs}ms` : why}`;
      for (const entry of queued) entry.dropped(new Error(message));
      this.closeHandler?.(message);
    } finally {
      this.reconnecting = undefined;
      this.replaying = undefined;
    }
  }

  /** Opens the new link, bounded by `signal` even when `reopen` ignores it; a link that arrives after that is closed at once. */
  private reopenWithin(signal: AbortSignal): Promise<BidiLink> {
    return new Promise((resolve, reject) => {
      const expired = (): void => reject(signal.reason instanceof Error ? signal.reason : new Error('timed out'));
      if (signal.aborted) {
        expired();
        return;
      }
      signal.addEventListener('abort', expired, { once: true });
      this.options.reopen(signal).then(
        (link) => {
          signal.removeEventListener('abort', expired);
          if (signal.aborted) link.close();
          else resolve(link);
        },
        (cause: unknown) => {
          signal.removeEventListener('abort', expired);
          reject(cause instanceof Error ? cause : new Error(String(cause)));
        },
      );
    });
  }

  /** Sends a command of the transport's own on `link` and resolves with its result. */
  private ownCommand(link: BidiLink, method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    this.nextOwnId += 1;
    const id = this.nextOwnId;
    return new Promise((resolve, reject) => {
      const aborted = (): void => {
        this.ownWaiters.delete(id);
        reject(signal.reason instanceof Error ? signal.reason : new Error('timed out'));
      };
      if (signal.aborted) {
        aborted();
        return;
      }
      signal.addEventListener('abort', aborted, { once: true });
      this.ownWaiters.set(id, {
        resolve: (result) => {
          signal.removeEventListener('abort', aborted);
          resolve(result);
        },
        reject: (cause) => {
          signal.removeEventListener('abort', aborted);
          reject(cause);
        },
      });
      link.transport.send(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * Records the session state a message changes, and rewrites a removal, or
   * a command naming a collector, to name the id on the current link. Any
   * other message passes untouched, unparsed: a large one (a file's bytes)
   * is never read twice.
   */
  private track(message: string): string {
    const head = HEAD.exec(message);
    if (head === null) return message;
    const method = head[2]!;
    const adder = ADDERS[method];
    const remover = REMOVERS[method];
    const referrer = this.renamed.size > 0 ? REFERRERS[method] : undefined;
    if (adder === undefined && remover === undefined && referrer === undefined && !isSetter(method)) return message;
    let parsed: { id: number; method: string; params: Record<string, unknown> };
    try {
      // oxlint-disable-next-line e2e/no-unchecked-json -- the connection's own serialized command
      parsed = JSON.parse(message) as typeof parsed;
    } catch {
      return message;
    }
    const params = parsed.params ?? {};
    if (referrer !== undefined) {
      const entry = this.state.find((each) => each.knownId === params[referrer]);
      return entry?.currentId === undefined || entry.currentId === entry.knownId ? message : JSON.stringify({ ...parsed, params: { ...params, [referrer]: entry.currentId } });
    }
    if (adder !== undefined) {
      const entry: StateEntry = { method, params, idField: adder };
      this.state.push(entry);
      this.pendingAdds.set(parsed.id, entry);
      return message;
    }
    if (remover !== undefined) {
      const held = params[remover];
      if (method === 'session.unsubscribe' && !Array.isArray(held)) {
        // An unsubscribe by event names holds as state of its own, after the subscriptions it narrows.
        this.state.push({ method, params });
        return message;
      }
      const ids = Array.isArray(held) ? held : [held];
      const current = ids.map((id) => {
        const entry = this.state.find((each) => each.knownId === id);
        if (entry === undefined) return id;
        this.forget(entry);
        return entry.currentId ?? id;
      });
      return JSON.stringify({ ...parsed, params: { ...params, [remover]: Array.isArray(held) ? current : current[0] } });
    }
    const key = `${method} ${JSON.stringify([params.context, params.contexts, params.userContexts])}`;
    const replaced = this.state.findIndex((entry) => entry.key === key);
    if (replaced >= 0) this.state.splice(replaced, 1);
    this.state.push({ method, params, key });
    return message;
  }

  /** Reads a response the transport waits for itself, and the id an adder was given, then hands every message but its own to the connection. */
  private receive(link: BidiLink, message: string): void {
    if (this.pendingAdds.size > 0 || this.ownWaiters.size > 0) {
      const match = RESPONSE_ID.exec(message.slice(0, 80));
      const id = match === null ? undefined : Number(match[1]);
      if (id !== undefined && (this.pendingAdds.has(id) || this.ownWaiters.has(id))) {
        let parsed: { id?: unknown; type?: unknown; result?: Record<string, unknown>; error?: unknown; message?: unknown } | undefined;
        try {
          // oxlint-disable-next-line e2e/no-unchecked-json -- a BiDi response; its fields are checked below
          parsed = JSON.parse(message) as typeof parsed;
        } catch {
          parsed = undefined;
        }
        if (parsed?.id === id) {
          const waiter = this.ownWaiters.get(id);
          if (waiter !== undefined) {
            this.ownWaiters.delete(id);
            if (parsed.type === 'error') waiter.reject(new Error(`${String(parsed.error)}: ${String(parsed.message ?? '')}`));
            else waiter.resolve(parsed.result ?? {});
            return;
          }
          const entry = this.pendingAdds.get(id);
          this.pendingAdds.delete(id);
          if (entry !== undefined) {
            const added = parsed.type === 'error' ? undefined : parsed.result?.[entry.idField ?? ''];
            if (typeof added === 'string') {
              entry.knownId = added;
              entry.currentId = added;
            } else {
              this.forget(entry);
            }
          }
        }
      }
    }
    // A message of a link that is no longer current (it raced its own drop) is not the session's.
    if (this.link === link) this.deliverCurrent(message);
    else if (this.replaying?.link === link) this.replaying.held.push(message);
  }

  /** Hands a message of the current link to the connection, naming intercepts by the ids the engine holds. */
  private deliverCurrent(message: string): void {
    this.deliver(this.renamed.size > 0 && message.includes(INTERCEPTS) ? this.knownIntercepts(message) : message);
  }

  /** An event with the intercepts that hold its request named by the ids the engine holds, not the current link's. */
  private knownIntercepts(message: string): string {
    let parsed: { type?: unknown; params?: { intercepts?: unknown } } | undefined;
    try {
      // oxlint-disable-next-line e2e/no-unchecked-json -- a BiDi message; only an event's `intercepts` list is read
      parsed = JSON.parse(message) as typeof parsed;
    } catch {
      return message;
    }
    const intercepts = parsed?.params?.intercepts;
    if (parsed?.type !== 'event' || !Array.isArray(intercepts) || !intercepts.some((id) => typeof id === 'string' && this.renamed.has(id))) return message;
    return JSON.stringify({ ...parsed, params: { ...parsed.params, intercepts: intercepts.map((id) => (typeof id === 'string' ? (this.renamed.get(id) ?? id) : id)) } });
  }

  private forget(entry: StateEntry): void {
    const index = this.state.indexOf(entry);
    if (index >= 0) this.state.splice(index, 1);
  }
}
