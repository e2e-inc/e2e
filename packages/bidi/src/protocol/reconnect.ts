/**
 * A BiDi transport that outlives the link under it: when the chromium-bidi
 * mapper or its DevTools connection drops, the next command opens a new
 * link to the same browser and the session carries on. The browsing and
 * user contexts are the browser's own (CDP target and browser context ids),
 * so the tabs a handle holds keep their ids; what lived only in the old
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

import { EngineError } from '@e2e-dev/core/engine';
import { BidiError, type BidiTransport, type SendGate } from './connection.ts';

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

/** Protocol errors that mean a replayed entry's target context closed before reconnect. */
const STALE_REPLAY_ERRORS: Readonly<Record<string, true>> = {
  'no such frame': true,
  'no such user context': true,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
  readonly method: string;
  readonly resolve: (result: Record<string, unknown>) => void;
  readonly reject: (cause: Error) => void;
}

/** A prepared outgoing message: wire text and transactional bookkeeping committed only after the link accepts and confirms it. */
interface PreparedSend {
  readonly id?: number;
  readonly wire: string;
  readonly commit?: (result: Record<string, unknown>) => void;
}

/** A message the connection sent, read from the start of its text: `BidiConnection` writes `{"id":…,"method":"…"` first. */
const HEAD = /^\{"id":(\d+),"method":"([^"]+)"/;
/** A response's id, read from the start of its text. */
const RESPONSE_ID = /"id":(\d+)/;
/** Where an event lists the intercepts that hold its request. */
const INTERCEPTS = '"intercepts":';

/** Classified reason a command's gate stopped waiting, or undefined while still live. */
function gateStopped(gate: SendGate | undefined): Error | undefined {
  const reason = gate?.stopped?.();
  if (reason !== undefined) return reason;
  if (gate?.signal.aborted === true) return new Error('not sent: its caller stopped waiting while the browser connection was down');
  return undefined;
}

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
  /** Aborted by `close()`, so any pending reopen or replay stops immediately. */
  private readonly closeAbort = new AbortController();
  /** Messages the connection sent while the link was down, sent once a new one is up. */
  private queued: Queued[] = [];
  private reconnecting: Promise<void> | undefined;
  private dropReason = '';
  private readonly state: StateEntry[] = [];
  /** Commands in flight on the current link whose state updates commit only once the browser confirms them. */
  private readonly pendingCommits = new Map<number, (result: Record<string, unknown>) => void>();
  /** Last acknowledged viewport pointer position per `(context, pointerId)`. */
  private readonly pointers = new Map<string, { readonly x: number; readonly y: number }>();
  /** Pointers whose position must be restored on the replacement link before dependent input runs. */
  private stalePointers = new Map<string, { readonly x: number; readonly y: number }>();
  /** Pointer buttons currently held down on the active link per `(context, pointerId)`. */
  private readonly pressedButtons = new Map<string, Set<number>>();
  /** Pointer buttons that were held down when the link dropped and cannot be released on a fresh mapper. */
  private interruptedButtons = new Map<string, Set<number>>();
  /** Keyboard keys currently held down on the active link per `(context, sourceId)`. */
  private readonly pressedKeys = new Map<string, Set<string>>();
  /** Keyboard keys that were held down when the link dropped and are no longer held on a fresh mapper. */
  private readonly interruptedKeys = new Map<string, Set<string>>();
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
    this.sendOn(this.link, message);
  }

  /** Queues a message until a new link is up, and drops it once its gate aborts first. */
  private hold(message: string, gate: SendGate | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const stopped = gateStopped(gate);
      if (stopped !== undefined) {
        reject(stopped);
        return;
      }
      const abandon = (): void => {
        const index = this.queued.indexOf(entry);
        if (index < 0) return;
        this.queued.splice(index, 1);
        reject(gateStopped(gate) ?? new Error('not sent: its caller stopped waiting while the browser connection was down'));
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
    this.closeAbort.abort(new Error('the browser connection is closed'));
    this.pendingCommits.clear();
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

  /** Resolves once any reconnect currently in flight has finished stopping or completing. */
  settled(): Promise<void> {
    return this.reconnecting ?? Promise.resolve();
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
    // Commands in flight failed with the drop, so none of their pending state updates commit.
    this.pendingCommits.clear();
    this.ownWaiters.clear();
    link.close();
    this.options.onDrop(this.dropReason);
  }

  /** Opens a new link, sends the session's state on it, then the commands queued meanwhile; closes the transport for good when any of it fails. */
  private async reconnect(): Promise<void> {
    const reason = this.dropReason;
    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const signal = AbortSignal.any([timeout, this.closeAbort.signal]);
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
      // A copy: an entry whose target context closed meanwhile is dropped from the state while this runs.
      for (const entry of this.state.slice()) {
        if (lost !== undefined) throw new Error(lost);
        signal.throwIfAborted();
        if (this.closing) throw new Error('the browser connection is closed');
        const result = await this.ownCommand(opened, entry.method, entry.params, signal).catch((cause: unknown) => {
          if (lost !== undefined || signal.aborted || this.closing) throw cause;
          if (cause instanceof BidiError && Object.hasOwn(STALE_REPLAY_ERRORS, cause.error)) {
            // A piece of state whose target context closed meanwhile is left behind; the rest still holds.
            return undefined;
          }
          throw cause;
        });
        if (result === undefined) {
          this.forget(entry);
        } else if (entry.idField !== undefined) {
          const id = result[entry.idField];
          if (typeof id === 'string') entry.currentId = id;
          else throw new Error(`${entry.method} returned no ${entry.idField} during reconnect`);
        }
      }
      if (lost !== undefined) throw new Error(lost);
      if (this.closing) throw new Error('the browser connection is closed');
      this.renamed = new Map(this.state.flatMap((entry) => (entry.knownId !== undefined && entry.currentId !== undefined && entry.currentId !== entry.knownId ? [[entry.currentId, entry.knownId] as const] : [])));
      // The replacement mapper starts pointer sources at (0, 0) with no buttons pressed.
      this.stalePointers = new Map(this.pointers);
      for (const [key, buttons] of this.pressedButtons) {
        if (buttons.size === 0) continue;
        const existing = this.interruptedButtons.get(key) ?? new Set<number>();
        for (const button of buttons) existing.add(button);
        this.interruptedButtons.set(key, existing);
      }
      this.pressedButtons.clear();
      for (const [key, keys] of this.pressedKeys) {
        if (keys.size === 0) continue;
        const existing = this.interruptedKeys.get(key) ?? new Set<string>();
        for (const value of keys) existing.add(value);
        this.interruptedKeys.set(key, existing);
      }
      this.pressedKeys.clear();
      this.link = undefined;
      this.adopt(opened);
      this.replaying = undefined;
      for (const message of replay.held) this.deliverCurrent(message);
      const queued = this.queued;
      this.queued = [];
      for (const entry of queued) {
        // A caller that gave up or crossed its deadline while the link was down (or during replay delivery) must not reach the page.
        const stopped = gateStopped(entry.gate);
        if (stopped !== undefined) {
          entry.dropped(stopped);
          continue;
        }
        try {
          this.sendOn(opened, entry.message);
          entry.sent();
        } catch (cause) {
          if (cause instanceof EngineError) {
            entry.dropped(cause);
            continue;
          }
          throw cause;
        }
      }
    } catch (cause) {
      link?.close();
      if (this.closing) return;
      this.closed = true;
      const queued = this.queued;
      this.queued = [];
      const why = cause instanceof Error ? cause.message : String(cause);
      const message = `the browser connection dropped (${reason}) and reconnecting failed: ${timeout.aborted ? `no new connection within ${this.options.timeoutMs}ms` : why}`;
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
        method,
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

  /** Sends `message` on `link` transactionally: state updates commit only once the write succeeds and the browser confirms the command. */
  private sendOn(link: BidiLink, message: string): void {
    const prepared = this.prepare(message);
    if (prepared.id !== undefined && prepared.commit !== undefined) {
      this.pendingCommits.set(prepared.id, prepared.commit);
    }
    try {
      link.transport.send(prepared.wire);
    } catch (cause) {
      if (prepared.id !== undefined) this.pendingCommits.delete(prepared.id);
      throw cause;
    }
  }

  /**
   * Prepares an outgoing message without mutating session state: rewrites
   * removals, collector references, and dependent pointer actions after a
   * reconnect, and returns the state commit callback to apply once the
   * browser answers with success. Any other message passes untouched,
   * unparsed: a large one (a file's bytes) is never read twice.
   */
  private prepare(message: string): PreparedSend {
    const head = HEAD.exec(message);
    if (head === null) return { wire: message };
    const method = head[2]!;
    const adder = ADDERS[method];
    const remover = REMOVERS[method];
    const referrer = this.renamed.size > 0 ? REFERRERS[method] : undefined;
    const pointerMethod = method === 'input.performActions' || method === 'input.releaseActions' || method === 'browsingContext.close';
    if (adder === undefined && remover === undefined && referrer === undefined && !isSetter(method) && !pointerMethod) {
      return { wire: message };
    }
    let parsed: { id: number; method: string; params: Record<string, unknown> };
    try {
      // oxlint-disable-next-line e2e/no-unchecked-json -- the connection's own serialized command
      parsed = JSON.parse(message) as typeof parsed;
    } catch {
      return { wire: message };
    }
    const params = parsed.params ?? {};
    if (method === 'input.performActions') return this.prepareInputActions(parsed, params, message);
    if (method === 'input.releaseActions' || method === 'browsingContext.close') {
      const context = typeof params.context === 'string' ? params.context : undefined;
      if (context === undefined) return { wire: message };
      const prefix = `${context}\0`;
      return {
        id: parsed.id,
        wire: message,
        commit: () => {
          for (const key of this.pointers.keys()) if (key.startsWith(prefix)) this.pointers.delete(key);
          for (const key of this.stalePointers.keys()) if (key.startsWith(prefix)) this.stalePointers.delete(key);
          for (const key of this.pressedButtons.keys()) if (key.startsWith(prefix)) this.pressedButtons.delete(key);
          for (const key of this.interruptedButtons.keys()) if (key.startsWith(prefix)) this.interruptedButtons.delete(key);
          for (const key of this.pressedKeys.keys()) if (key.startsWith(prefix)) this.pressedKeys.delete(key);
          for (const key of this.interruptedKeys.keys()) if (key.startsWith(prefix)) this.interruptedKeys.delete(key);
        },
      };
    }
    if (referrer !== undefined) {
      const entry = this.state.find((each) => each.knownId === params[referrer]);
      const wire =
        entry?.currentId === undefined || entry.currentId === entry.knownId
          ? message
          : JSON.stringify({ ...parsed, params: { ...params, [referrer]: entry.currentId } });
      return { wire };
    }
    if (adder !== undefined) {
      return {
        id: parsed.id,
        wire: message,
        commit: (result) => {
          const added = result[adder];
          if (typeof added === 'string') {
            this.state.push({ method, params, idField: adder, knownId: added, currentId: added });
          }
        },
      };
    }
    if (remover !== undefined) {
      const held = params[remover];
      if (method === 'session.unsubscribe' && !Array.isArray(held)) {
        // An unsubscribe by event names holds as state of its own, after the subscriptions it narrows.
        return {
          id: parsed.id,
          wire: message,
          commit: () => {
            this.state.push({ method, params });
          },
        };
      }
      const ids = Array.isArray(held) ? held : [held];
      const matched: StateEntry[] = [];
      const current = ids.map((id) => {
        const entry = this.state.find((each) => each.knownId === id);
        if (entry === undefined) return id;
        matched.push(entry);
        return entry.currentId ?? id;
      });
      return {
        id: parsed.id,
        wire: JSON.stringify({ ...parsed, params: { ...params, [remover]: Array.isArray(held) ? current : current[0] } }),
        commit: () => {
          for (const entry of matched) this.forget(entry);
        },
      };
    }
    const key = `${method} ${JSON.stringify([params.context, params.contexts, params.userContexts])}`;
    return {
      id: parsed.id,
      wire: message,
      commit: () => {
        const replaced = this.state.findIndex((entry) => entry.key === key);
        if (replaced >= 0) this.state.splice(replaced, 1);
        this.state.push({ method, params, key });
      },
    };
  }

  /**
   * Tracks acknowledged pointer positions/buttons and held keyboard keys, prepends an absolute move
   * before dependent pointer input after reconnect, and rejects input that depends on interrupted
   * pointer buttons or keyboard keys until fresh state is established.
   */
  private prepareInputActions(
    parsed: { id: number; method: string; params: Record<string, unknown> },
    params: Record<string, unknown>,
    message: string,
  ): PreparedSend {
    const context = typeof params.context === 'string' ? params.context : undefined;
    const sources = Array.isArray(params.actions) ? params.actions : undefined;
    if (context === undefined || sources === undefined) return { wire: message };
    let rewrote = false;
    const clearStalePointers: string[] = [];
    const updates: { readonly key: string; readonly pos: { readonly x: number; readonly y: number } | undefined }[] = [];
    const buttonUpdates: { readonly key: string; readonly pressed: Set<number>; readonly interrupted: Set<number> }[] = [];
    const keyUpdates: { readonly key: string; readonly pressed: Set<string>; readonly interrupted: Set<string> }[] = [];
    for (const source of sources) {
      if (!isPlainRecord(source) || source.type !== 'key' || typeof source.id !== 'string' || !Array.isArray(source.actions) || source.actions.length === 0) {
        continue;
      }
      const key = `${context}\0${source.id}`;
      const pressed = new Set(this.pressedKeys.get(key));
      const interrupted = new Set(this.interruptedKeys.get(key));
      let keysChanged = false;
      for (const step of source.actions) {
        if (!isPlainRecord(step) || typeof step.value !== 'string') continue;
        if (step.type === 'keyDown') {
          if (interrupted.has(step.value)) {
            interrupted.delete(step.value);
            pressed.add(step.value);
            keysChanged = true;
          } else if (interrupted.size > 0) {
            throw new EngineError(
              'INVALID_STATE',
              'held keyboard state was interrupted when the browser connection reconnected; input cannot proceed until fresh key state is established',
              { retryable: false },
            );
          } else {
            pressed.add(step.value);
            keysChanged = true;
          }
        } else if (step.type === 'keyUp') {
          if (interrupted.has(step.value)) {
            const stored = this.interruptedKeys.get(key);
            stored?.delete(step.value);
            if (stored?.size === 0) this.interruptedKeys.delete(key);
            throw new EngineError(
              'INVALID_STATE',
              'the held key was interrupted when the browser connection reconnected; release cannot be delivered on the replacement session',
              { retryable: false },
            );
          }
          if (interrupted.size > 0) {
            throw new EngineError(
              'INVALID_STATE',
              'held keyboard state was interrupted when the browser connection reconnected; input cannot proceed until fresh key state is established',
              { retryable: false },
            );
          }
          pressed.delete(step.value);
          keysChanged = true;
        }
      }
      if (keysChanged) keyUpdates.push({ key, pressed, interrupted });
    }
    const hasInterruptedKeys = (): boolean => {
      const prefix = `${context}\0`;
      for (const [k, keys] of this.interruptedKeys) {
        if (!k.startsWith(prefix)) continue;
        const pending = keyUpdates.find((update) => update.key === k);
        const active = pending !== undefined ? pending.interrupted : keys;
        if (active.size > 0) return true;
      }
      return false;
    };
    const nextSources = sources.map((source) => {
      if (!isPlainRecord(source) || typeof source.id !== 'string' || !Array.isArray(source.actions) || source.actions.length === 0) {
        return source;
      }
      if (source.type === 'wheel') {
        if (hasInterruptedKeys()) {
          throw new EngineError(
            'INVALID_STATE',
            'held keyboard state was interrupted when the browser connection reconnected; input cannot proceed until fresh key state is established',
            { retryable: false },
          );
        }
        return source;
      }
      if (source.type !== 'pointer') return source;
      if (hasInterruptedKeys()) {
        throw new EngineError(
          'INVALID_STATE',
          'held keyboard state was interrupted when the browser connection reconnected; input cannot proceed until fresh key state is established',
          { retryable: false },
        );
      }
      const key = `${context}\0${source.id}`;
      const pressed = new Set(this.pressedButtons.get(key));
      const interrupted = new Set(this.interruptedButtons.get(key));
      let buttonsChanged = false;
      for (const step of source.actions) {
        if (!isPlainRecord(step) || typeof step.button !== 'number') continue;
        if (step.type === 'pointerDown') {
          interrupted.delete(step.button);
          pressed.add(step.button);
          buttonsChanged = true;
        } else if (step.type === 'pointerUp') {
          if (interrupted.has(step.button)) {
            this.interruptedButtons.get(key)?.delete(step.button);
            throw new EngineError(
              'INVALID_STATE',
              'the pointer gesture was interrupted when the browser connection reconnected; release cannot be delivered on the replacement session',
              { retryable: false },
            );
          }
          pressed.delete(step.button);
          buttonsChanged = true;
        }
      }
      if (buttonsChanged) buttonUpdates.push({ key, pressed, interrupted });
      const stale = this.stalePointers.get(key);
      const firstAction = source.actions.find((step) => isPlainRecord(step) && step.type !== 'pause');
      const startsWithViewportMove =
        isPlainRecord(firstAction) &&
        firstAction.type === 'pointerMove' &&
        (firstAction.origin === undefined || firstAction.origin === 'viewport');
      let outSource: unknown = source;
      if (stale !== undefined) {
        clearStalePointers.push(key);
        if (!startsWithViewportMove) {
          rewrote = true;
          outSource = {
            ...source,
            actions: [{ type: 'pointerMove', x: stale.x, y: stale.y, origin: 'viewport' }, ...source.actions],
          };
        }
      }
      let pos = this.pointers.get(key);
      let changed = false;
      for (const step of source.actions) {
        if (!isPlainRecord(step) || step.type !== 'pointerMove') continue;
        const origin = step.origin;
        if ((origin === undefined || origin === 'viewport') && typeof step.x === 'number' && typeof step.y === 'number') {
          pos = { x: step.x, y: step.y };
          changed = true;
        } else if (origin === 'pointer' && typeof step.x === 'number' && typeof step.y === 'number') {
          const base = pos ?? { x: 0, y: 0 };
          pos = { x: base.x + step.x, y: base.y + step.y };
          changed = true;
        } else {
          pos = undefined;
          changed = true;
        }
      }
      if (changed) updates.push({ key, pos });
      return outSource;
    });
    const wire = rewrote ? JSON.stringify({ ...parsed, params: { ...params, actions: nextSources } }) : message;
    const needsCommit = clearStalePointers.length > 0 || updates.length > 0 || buttonUpdates.length > 0 || keyUpdates.length > 0;
    return {
      id: parsed.id,
      wire,
      ...(needsCommit
        ? {
            commit: () => {
              for (const key of clearStalePointers) this.stalePointers.delete(key);
              for (const update of updates) {
                if (update.pos === undefined) this.pointers.delete(update.key);
                else this.pointers.set(update.key, update.pos);
              }
              for (const update of buttonUpdates) {
                if (update.pressed.size === 0) this.pressedButtons.delete(update.key);
                else this.pressedButtons.set(update.key, update.pressed);
                if (update.interrupted.size === 0) this.interruptedButtons.delete(update.key);
                else this.interruptedButtons.set(update.key, update.interrupted);
              }
              for (const update of keyUpdates) {
                if (update.pressed.size === 0) this.pressedKeys.delete(update.key);
                else this.pressedKeys.set(update.key, update.pressed);
                if (update.interrupted.size === 0) this.interruptedKeys.delete(update.key);
                else this.interruptedKeys.set(update.key, update.interrupted);
              }
            },
          }
        : {}),
    };
  }

  /** Reads a response the transport waits for itself, and commits acknowledged state updates, then hands every message but its own to the connection. */
  private receive(link: BidiLink, message: string): void {
    if (this.pendingCommits.size > 0 || this.ownWaiters.size > 0) {
      const match = RESPONSE_ID.exec(message.slice(0, 80));
      const id = match === null ? undefined : Number(match[1]);
      if (id !== undefined && (this.pendingCommits.has(id) || this.ownWaiters.has(id))) {
        let parsed: unknown;
        try {
          // oxlint-disable-next-line e2e/no-unchecked-json -- a BiDi response; its shape is checked field by field below
          parsed = JSON.parse(message);
        } catch {
          parsed = undefined;
        }
        if (isPlainRecord(parsed) && parsed.id === id) {
          const hasResult = 'result' in parsed && parsed.result !== undefined;
          const hasError = 'error' in parsed && parsed.error !== undefined;
          const validSuccess = parsed.type === 'success' && isPlainRecord(parsed.result) && !hasError;
          const validError = parsed.type === 'error' && typeof parsed.error === 'string' && parsed.error !== '' && !hasResult;
          const waiter = this.ownWaiters.get(id);
          if (waiter !== undefined) {
            this.ownWaiters.delete(id);
            if (validError) waiter.reject(new BidiError(waiter.method, parsed.error as string, typeof parsed.message === 'string' ? parsed.message : ''));
            else if (validSuccess) waiter.resolve(parsed.result as Record<string, unknown>);
            else waiter.reject(new Error(`malformed BiDi response for ${waiter.method}`));
            return;
          }
          const commit = this.pendingCommits.get(id);
          if (commit !== undefined) {
            this.pendingCommits.delete(id);
            if (validSuccess) commit(parsed.result as Record<string, unknown>);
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
