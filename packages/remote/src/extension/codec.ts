/**
 * How values cross the session channel, for both sides alike. Data crosses
 * by value: JSON, plus `undefined`, non-finite numbers and `-0`, `bigint`,
 * `RegExp`, `Uint8Array` and `Buffer`, `Date`, `URL`, `Map`, `Set`, and
 * errors, an `EngineError` and a runner error (`TestError`,
 * `ConfigurationError`, `InfrastructureError`) keeping their class, code,
 * details, causes, and the frames of their stack. A function crosses by
 * reference: the other side gets a function that calls back into it.
 * Anything else fails with an error that names the member and the value's
 * kind. A key that reaches the prototype machinery (`__proto__`,
 * `constructor`, `prototype`) is dropped from a record as it is decoded.
 *
 * A reference lives while the other side holds its proxy: when the proxy is
 * garbage collected the other side sends `release`, and the owner drops the
 * value once every copy it handed out is released. A route handler is held
 * by its registration and a wait predicate by its step, so each is released
 * with them; everything is dropped when the session closes. A call holds the
 * proxy it goes through, and every reference it sends back, until it is
 * answered, so a release never overtakes a call that names the reference.
 * A value keeps its id while it lives, and one the other side hands back
 * (`own`) resolves while the value lives here, even after its release.
 * References that are never read are let go of too: the ones in arguments a
 * handler never decoded (`incoming`), and the ones in an answer nobody waits
 * for, because its caller left or it turned into a request for sources.
 *
 * On the host, a function of the runner's that a running call was passed (a
 * wait predicate) answers one invocation at a time while that call runs:
 * each invocation is a round trip, and a predicate must not hear of a later
 * candidate before its answer on an earlier one is acted on. Invocations
 * still waiting when the call ends are dropped, and the call answers only
 * once the invocations it sent are answered, so whatever they started on the
 * runner (a step reading a body) ends before the call does.
 *
 * A function's source stays on the runner until the host reads it: the
 * host's stand-in has none, and reading it (`toString()`, as web's
 * `evaluate` and `addInitScript` do before any side effect) records the
 * miss and throws. The host then answers `needSource` instead of the call's
 * outcome, and the runner sends the call again with the source of each
 * function the host read.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { types } from 'node:util';
import { EngineError, type JsonValue } from '@e2e-dev/core/engine';
import { EXTENSION_METHOD_PREFIX, type SessionChannel } from '../channel.ts';
import { errorFields, errorFrom, isUnsafeKey } from '../wire.ts';
import type { SentArgs } from './files.ts';
import type { Order, Ticket } from './order.ts';

/** One encoded value, as it crosses. */
export type Wire = JsonValue;

/** A tagged value: anything plain JSON cannot say. */
export type Tag = { readonly $t: string } & { readonly [key: string]: JsonValue };

/** The method names of the extension proxy, every one under the transport's reserved prefix. */
export const METHOD = {
  call: `${EXTENSION_METHOD_PREFIX}call`,
  describe: `${EXTENSION_METHOD_PREFIX}describe`,
  run: `${EXTENSION_METHOD_PREFIX}run`,
  cancel: `${EXTENSION_METHOD_PREFIX}cancel`,
  step: `${EXTENSION_METHOD_PREFIX}step`,
  surface: `${EXTENSION_METHOD_PREFIX}surface`,
  release: `${EXTENSION_METHOD_PREFIX}release`,
  drop: `${EXTENSION_METHOD_PREFIX}drop`,
} as const;

/** What a request that runs code on this side runs under. */
interface CallScope {
  /** The runner binding the request came from. */
  readonly binding?: number | undefined;
  readonly signal: AbortSignal;
  /** The other side's functions whose source this call read and did not have. */
  readonly missing: Set<number>;
}

/** A call the other side made here, as the functions it was passed see it. */
export interface CallOwner {
  /** Whether the engine's code for the call is still running. */
  live: boolean;
  /** The lines of the functions it was passed. */
  readonly lines: Set<CallbackLine>;
  /** The invocations of those functions made while it ran. */
  readonly children: Set<Promise<unknown>>;
}

/** The invocations of one function of the other side's that a running call was passed. */
interface CallbackLine {
  /** The running calls it was passed to. */
  readonly owners: Set<CallOwner>;
  /** Whether an invocation is out, or handed its turn to the next. */
  busy: boolean;
  readonly waiting: { readonly go: () => void; readonly drop: () => void }[];
}

/**
 * Where a decoded value sits, as this side names it: the name of what the
 * test called, and the keys below it. A string is built from it only where
 * a function is found, so plain data pays for no names.
 */
type Trail = string | { readonly parent: Trail; readonly key: string | number };

/** The name `trail` spells: `context.route(argument 2)(argument 1).fulfill`. */
export function trailName(trail: Trail): string {
  if (typeof trail === 'string') return trail;
  return `${trailName(trail.parent)}${typeof trail.key === 'number' ? `[${String(trail.key)}]` : `.${trail.key}`}`;
}

/** What decoding knows about where a value is going. */
export interface DecodeContext {
  /** The runner binding the value belongs to, so a step or a surface member it carries records there. */
  readonly binding?: number | undefined;
  /** The running call the value was passed to, so a function in it answers one invocation at a time while the call runs. */
  readonly owner?: CallOwner | undefined;
  /**
   * Where the value sits, when this side can say so from what the test
   * called and never from a name the other side sent. A function found
   * there is known by that place (`ProxyTarget.place`).
   */
  readonly at?: Trail | undefined;
}

/** `context` for the value under `key`; unchanged for one that can hold no function. */
function below(context: DecodeContext, key: string | number, value: Wire): DecodeContext {
  if (context.at === undefined || value === null || typeof value !== 'object') return context;
  return { ...context, at: { parent: context.at, key } };
}

/** The arguments of one request, whose references are let go of unless the handler decodes them. */
interface Incoming {
  /** Decodes the arguments, once; with `place`, the name this side has for the function they are passed to, each sits at `place(argument N)`. */
  take(context: DecodeContext, place?: string): unknown[];
  /** Lets go of the references in arguments `take` never decoded; call it when the handler ends. */
  drop(): void;
}

/** What a side adds to the shared rules. */
interface PeerOptions {
  readonly channel: SessionChannel;
  /** The error a value that cannot cross becomes: the test's on the runner, the engine's on the host. */
  readonly unsupported: (message: string) => Error;
  /**
   * Arguments a call to the other side's function sends instead, such as
   * ones naming a file sent ahead; undefined to send its own. `place` is the
   * function as this side names it, from what the test called. A side that
   * sets it names what it decodes (`DecodeContext.at`).
   */
  readonly prepareInvoke?: (place: string, args: readonly unknown[], signal: AbortSignal | undefined) => Promise<SentArgs> | undefined;
  /** Whether the other side's functions arrive without source, to be fetched when read (the host). */
  readonly fetchesSource?: boolean;
  /** Whether a function a running call was passed answers one invocation at a time while the call runs (the host). */
  readonly linesCallbacks?: boolean;
  /** Numbers a call this side makes, or undefined for one that needs no place in line (the runner). */
  readonly ticket?: () => Ticket | undefined;
  /** Starts numbered calls in their order (the host). */
  readonly order?: Order;
  /** The function a reference that is not an id names, such as a member of one screen's hook. */
  readonly resolveRef?: (ref: Wire) => object;
  /** Encodes a value the shared rules leave to this side, or returns undefined. */
  readonly encodeHook?: (value: object, name: string) => Tag | undefined;
  /** Decodes a tag the shared rules do not know. */
  readonly decodeHook?: (tag: Tag, context: DecodeContext) => unknown;
  /** Data to send with every reply (the host's sync properties), or undefined when nothing changed. */
  readonly replyState?: () => Wire | undefined;
  /** Takes the data a reply carried. */
  readonly onState?: (state: Wire) => void;
}

interface Exported {
  readonly value: object;
  readonly name: string;
  /** How many copies the other side holds, each to be released. */
  count: number;
  /** The name it was sent under when this side chose that name itself, for what the other side passes when it calls it. */
  place?: string;
}

interface Imported {
  readonly proxy: WeakRef<object>;
  /** How many copies of the reference this proxy stands for. */
  readonly held: { count: number };
}

/** The references one encode handed out, by id, so a failed send takes them back. */
type Taken = Map<number, { readonly value: object; count: number }>;

/** The functions an encode sends the source of: every one, or these. */
type SourcePolicy = 'all' | ReadonlySet<object> | undefined;

/** One encode in progress. */
interface Encoding {
  readonly taken: Taken;
  readonly sources: SourcePolicy;
  /** The proxies of the other side's values it names, held until the request is answered. */
  readonly owns: Set<object>;
  /** Whether the names it encodes under are this side's own, so a function keeps one as its place. */
  readonly placed: boolean;
}

/** What a proxy of the other side's function calls. */
interface ProxyTarget {
  readonly id: number;
  readonly name: string;
  readonly binding: number | undefined;
  /** The function as this side names it, from what the test called; none where only the other side says what it is. */
  readonly place: string | undefined;
}

/** How `reply` runs one request. */
interface ReplyOptions {
  readonly binding?: number | undefined;
  readonly signal: AbortSignal;
  /** `run` resolves to a value already encoded. */
  readonly encoded?: boolean;
  /** Called once `run` began, with whether it read a source this side lacks. */
  readonly started?: (held: boolean) => void;
  /** The call as the functions it was passed see it; it answers once their invocations are answered. */
  readonly owner?: CallOwner | undefined;
  /** How long the answer waits for those invocations: none once it has no time left. Without it, until they end. */
  readonly patience?: { remaining(): number } | undefined;
}

/** How `send` sends one request. */
interface SendOptions {
  readonly signal?: AbortSignal | undefined;
  readonly ticket?: Ticket | undefined;
  /** How the reply's value decodes. */
  readonly context?: DecodeContext;
  /** Whether `member` is this side's own name for the call, so a function it sends keeps `member(argument N)` as its place. */
  readonly placed?: boolean;
}

/** The opaque stand-in for a reference that is not a function, such as a runner's locator on the host. */
const OPAQUE_KIND = Symbol('e2e.remote.opaque');

/** The value kinds that cross, for the error that names one that does not. */
const CROSSING_KINDS = 'JSON, undefined, bigint, RegExp, Uint8Array, Date, URL, Map, Set, errors, functions, and locators';

/** The tags that hand out a reference the other side releases. */
const REFERENCE_TAGS: ReadonlySet<unknown> = new Set(['fn', 'ref', 'step']);

/** Sets `key` on `object` as an own data property, so a `__proto__` key stays a field and never sets the prototype. */
export function defineField(object: object, key: string, value: unknown): void {
  Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * One side of the session's extension traffic: the values it owns and handed
 * out, the proxies it holds of the other side's, and the generic `call` and
 * `release` handlers.
 */
export class Peer {
  readonly channel: SessionChannel;
  /** The call a function this side exported runs under, for a step or a tool it calls in turn. */
  readonly scope = new AsyncLocalStorage<CallScope>();
  /** The runner binding the newest request named, for code that runs outside any call (a background handler). */
  latestBinding: number | undefined;
  private readonly options: PeerOptions;
  private readonly exports = new Map<number, Exported>();
  /** Each value's id, kept while the value lives so a released one is still known by it. */
  private readonly exportIds = new WeakMap<object, number>();
  private readonly known = new Map<number, WeakRef<object>>();
  private readonly knownFinalizer = new FinalizationRegistry<number>((id) => {
    if (this.known.get(id)?.deref() === undefined) this.known.delete(id);
  });
  /** Proxies a call in progress goes through or names, by how many calls hold each. */
  private readonly pinned = new Map<object, number>();
  private readonly lines = new WeakMap<object, CallbackLine>();
  private readonly imports = new Map<string, Imported>();
  private readonly importIds = new WeakMap<object, number>();
  private readonly proxies = new WeakMap<object, ProxyTarget>();
  private readonly sources = new WeakMap<object, string>();
  /** Members the other side read a function's source in, so their next calls send it at once. */
  private readonly readsSource = new Set<string>();
  private readonly pendingReleases = new Map<number, number>();
  private encoding: Encoding | undefined;
  private releaseScheduled = false;
  private nextId = 1;
  private readonly finalizer = new FinalizationRegistry<{ readonly id: number; readonly key: string; readonly held: { count: number } }>(({ id, key, held }) => {
    if (this.imports.get(key)?.held === held) this.imports.delete(key);
    this.queueRelease(id, held.count);
  });

  constructor(options: PeerOptions) {
    this.options = options;
    this.channel = options.channel;
    this.channel.handle(METHOD.call, async (payload, context) => {
      const { ref, args, binding, seq } = payload as { ref: Wire; args: Wire[]; binding?: number; seq?: number };
      const name = typeof ref === 'number' ? this.nameOf(ref) : 'remote member';
      const place = typeof ref === 'number' && this.options.prepareInvoke !== undefined ? this.exports.get(ref)?.place : undefined;
      const owner = this.callOwner();
      const incoming = this.incoming(args);
      try {
        return await this.ordered(seq, context.signal, (started) =>
          this.reply(`${name} result`, () => {
            const target = this.resolve(ref);
            if (typeof target !== 'function') throw new EngineError('ENGINE_FAILURE', `${name} is not a function`, { retryable: false });
            return Reflect.apply(target, undefined, incoming.take({ binding, owner }, place));
          }, { binding, signal: context.signal, started, owner }));
      } finally {
        incoming.drop();
      }
    });
    this.channel.handle(METHOD.release, async (payload) => {
      for (const [id, count] of payload as [number, number][]) this.release(id, count);
      return null;
    });
    this.channel.closed.addEventListener('abort', () => {
      this.exports.clear();
      this.known.clear();
      this.imports.clear();
      this.pendingReleases.clear();
      this.pinned.clear();
    }, { once: true });
  }

  /** The value this side exported under `id`; `INVALID_STATE` once it was released. */
  exported(id: number): object {
    const entry = this.exports.get(id);
    if (entry === undefined) throw new EngineError('INVALID_STATE', `remote reference ${String(id)} was released or never existed`, { retryable: false });
    return entry.value;
  }

  /** The value a call names: an id this side exported, or what the side's own `resolveRef` makes of it. */
  resolve(ref: Wire): object {
    if (typeof ref === 'number') return this.exported(ref);
    if (this.options.resolveRef === undefined) throw new EngineError('ENGINE_FAILURE', 'the remote extension named a member this side does not know', { retryable: false });
    return this.options.resolveRef(ref);
  }

  /** The name a value was exported under, for messages. */
  nameOf(id: number): string {
    return this.exports.get(id)?.name ?? `remote reference ${String(id)}`;
  }

  /** Hands out one more copy of `value`'s reference and returns its id; an encode in progress takes it back if it fails. */
  exportValue(value: object, name: string, place?: string): number {
    let id = this.exportIds.get(value);
    if (id === undefined) {
      id = this.nextId++;
      this.exportIds.set(value, id);
      this.known.set(id, new WeakRef(value));
      this.knownFinalizer.register(value, id);
    }
    let held = this.exports.get(id);
    if (held === undefined) {
      held = { value, name, count: 0 };
      this.exports.set(id, held);
    }
    if (place !== undefined) held.place ??= place;
    held.count += 1;
    const taken = this.encoding?.taken;
    if (taken !== undefined) {
      const entry = taken.get(id);
      if (entry === undefined) taken.set(id, { value, count: 1 });
      else entry.count += 1;
    }
    return id;
  }

  /** The proxy of the other side's `id` for `key`, made by `make` the first time, counting one more copy held. */
  importValue<T extends object>(id: number, make: () => T, key = String(id)): T {
    const current = this.imports.get(key);
    const alive = current?.proxy.deref();
    if (current !== undefined && alive !== undefined) {
      current.held.count += 1;
      return alive as T;
    }
    const proxy = make();
    const held = { count: 1 };
    this.imports.set(key, { proxy: new WeakRef(proxy), held });
    this.importIds.set(proxy, id);
    this.finalizer.register(proxy, { id, key, held });
    return proxy;
  }

  /**
   * The function that calls the other side's function `id` for `binding`:
   * one proxy per reference, binding, and place, so a function is never
   * known by the place another copy of it arrived at.
   */
  importFunction(id: number, name: string, binding: number | undefined, place?: string): (...args: unknown[]) => Promise<unknown> {
    return this.importValue(id, () => {
      const proxy = (...args: unknown[]): Promise<unknown> => this.inLine(proxy, () => this.holding([proxy], () => this.invoke(id, name, args, binding, undefined, place)), name);
      Object.defineProperty(proxy, 'name', { value: name });
      this.proxies.set(proxy, { id, name, binding, place });
      if (this.options.fetchesSource === true) Object.defineProperty(proxy, 'toString', { value: () => this.sourceOf(proxy, id, name) });
      return proxy;
    }, `${String(id)}@${binding === undefined ? '' : String(binding)}${place === undefined ? '' : `@${place}`}`);
  }

  /** Calls the other side's function behind `proxy` with `signal`, so aborting it aborts the call there. */
  callProxy(proxy: unknown, args: readonly unknown[], signal: AbortSignal | undefined): Promise<unknown> {
    const target = typeof proxy === 'function' ? this.proxies.get(proxy) : undefined;
    if (target === undefined) throw new EngineError('ENGINE_FAILURE', 'not a function of the remote extension', { retryable: false });
    return this.holding([proxy as object], () => this.invoke(target.id, target.name, args, target.binding, signal, target.place));
  }

  /**
   * Runs `work`, a call that goes through or names `values`, the proxies of
   * the other side's values, keeping them from collection until it settles,
   * so their release is sent only after the other side answered it.
   */
  async holding<T>(values: Iterable<object>, work: () => Promise<T>): Promise<T> {
    const held = [...values];
    for (const value of held) this.pinned.set(value, (this.pinned.get(value) ?? 0) + 1);
    try {
      return await work();
    } finally {
      for (const value of held) {
        const count = (this.pinned.get(value) ?? 1) - 1;
        if (count > 0) this.pinned.set(value, count);
        else this.pinned.delete(value);
      }
    }
  }

  /** A new running call for the functions it is passed, or none on a side that does not line them up. */
  callOwner(): CallOwner | undefined {
    return this.options.linesCallbacks === true ? { live: true, lines: new Set(), children: new Set() } : undefined;
  }

  /**
   * Calls the other side's function `ref` with `args`, as its proxy does.
   * `place` is the function as this side names it, from what the test
   * called: only then may its arguments be sent ahead (a file), and what it
   * resolves to is named after it.
   */
  async invoke(ref: Wire, name: string, args: readonly unknown[], binding: number | undefined, signal?: AbortSignal, place?: string): Promise<unknown> {
    const ticket = this.options.ticket?.();
    let prepared: SentArgs | undefined;
    try {
      const pending = place === undefined ? undefined : this.options.prepareInvoke?.(place, args, signal ?? this.scope.getStore()?.signal);
      if (pending !== undefined) prepared = await pending;
      const sent = prepared?.args ?? args;
      const context: DecodeContext = { binding, at: place === undefined ? undefined : `${place} result` };
      return await this.send(METHOD.call, place ?? name, (encode) => ({ ref, args: encode(sent), ...(binding === undefined ? {} : { binding }) }), { signal, ticket, context, placed: place !== undefined });
    } catch (cause) {
      throw prepared === undefined ? cause : prepared.restore(cause);
    } finally {
      ticket?.close();
    }
  }

  /**
   * Sends one request whose payload `build` encodes, with the call's place in
   * line when it has a ticket, and resolves to the value its reply carries.
   * References an encode handed out are taken back when it fails or when the
   * request is never handed to the channel. A reply asking for sources sends
   * the request again with them.
   */
  async send(method: string, member: string, build: (encode: (args: readonly unknown[]) => Wire[]) => Record<string, Wire>, options: SendOptions = {}): Promise<unknown> {
    const { signal, ticket } = options;
    let sources: SourcePolicy = this.readsSource.has(member) ? 'all' : undefined;
    for (;;) {
      if (this.channel.closed.aborted) throw this.channel.closed.reason;
      signal?.throwIfAborted();
      ticket?.send();
      const encoding: Encoding = { taken: new Map(), sources, owns: new Set(), placed: options.placed === true };
      // Nothing between this encode and the request can throw, so a reference it hands out is either sent or taken back.
      const payload = this.encodingWith(encoding, () => build((args) => args.map((arg, index) => this.encode(arg, `${member}(argument ${String(index + 1)})`))));
      const exchange = async (): Promise<{ reply: Wire; settled?: unknown }> => {
        const reply = await this.channel.request(method, ticket === undefined ? payload : { ...payload, seq: ticket.seq }, signal === undefined ? {} : { signal });
        ticket?.answered();
        if ((reply as { needSource?: number[] }).needSource !== undefined) return { reply };
        // Decoded while the values it was sent with are held: the reply may hand one back.
        return { reply, settled: this.settle(reply, options.context ?? {}) };
      };
      const held = [...encoding.owns, ...[...encoding.taken.values()].map((entry) => entry.value)];
      const { reply, settled } = held.length === 0 ? await exchange() : await this.holding(held, exchange);
      const needed = (reply as { needSource?: number[] }).needSource;
      if (needed === undefined) return settled;
      const known: ReadonlySet<object> | undefined = sources === 'all' ? undefined : sources;
      const fresh = needed.map((id) => encoding.taken.get(id)?.value).filter((value): value is object => value !== undefined && known?.has(value) !== true);
      if (sources === 'all' || fresh.length === 0) {
        // The host still holds this call's place in line and would stall every later call.
        ticket?.reopen();
        throw new EngineError('ENGINE_FAILURE', `${member} read the source of a function that was not passed to it`, { retryable: false });
      }
      this.readsSource.add(member);
      sources = new Set([...(known ?? []), ...fresh]);
      ticket?.reopen();
    }
  }

  /** The value or the error a reply carries, after taking the state it carries. */
  private settle(reply: Wire, context: DecodeContext): unknown {
    const { value, error, state } = reply as { value?: Wire; error?: Wire; state?: Wire };
    if (state !== undefined) this.options.onState?.(state);
    if (error !== undefined) throw this.decode(error, context);
    return value === undefined ? undefined : this.decode(value, context);
  }

  /** Runs `work` in the place `seq` holds in line, when this side keeps an order and the call has a place. */
  ordered(seq: number | undefined, signal: AbortSignal, work: (started: (held: boolean) => void) => Promise<Wire>): Promise<Wire> {
    return this.options.order === undefined ? work(() => undefined) : this.options.order.run(seq, signal, work);
  }

  /**
   * Runs `run` under the caller's binding and signal and encodes how it
   * ended: its value, or what it threw, so a runner error keeps its code,
   * which the channel's own rejection would not. A call that read a source
   * this side lacks answers `needSource` instead.
   */
  async reply(name: string, run: () => unknown, options: ReplyOptions): Promise<Wire> {
    const { binding, signal, owner } = options;
    if (binding !== undefined) this.latestBinding = binding;
    const scope: CallScope = { binding, signal, missing: new Set() };
    let ended: { readonly value: unknown } | { readonly error: unknown };
    try {
      const running = this.scope.run(scope, run);
      options.started?.(scope.missing.size > 0);
      ended = { value: await running };
    } catch (cause) {
      ended = { error: cause };
    }
    if (owner !== undefined) await this.retire(owner, signal, options.patience);
    let outcome: Record<string, Wire>;
    // The references the answer hands out, taken back when nobody will read it.
    const taken: Taken = new Map();
    try {
      if ('error' in ended) throw ended.error;
      outcome = { value: options.encoded === true ? (ended.value as Wire) : this.encodeTaking(ended.value, name, taken) };
    } catch (cause) {
      outcome = { error: this.encodeThrown(cause, name, taken) };
    }
    if (scope.missing.size > 0) {
      this.takeBack(taken);
      outcome = { needSource: [...scope.missing] };
    } else if (signal.aborted && taken.size > 0) {
      // The caller left, and may or may not read this: it gets no reference it could not use.
      this.takeBack(taken);
      outcome = { error: this.encodeThrown(signal.reason, name) };
    }
    const state = this.options.replyState?.();
    return state === undefined ? outcome : { ...outcome, state };
  }

  /**
   * The arguments of a request as its handler takes them. A handler that
   * ends before it decodes them (it lost its turn, or what it was to call
   * is gone) calls `drop`, and the other side lets go of every reference
   * they carry: a reference is released by the proxy made for it, and none
   * was made.
   */
  incoming(args: readonly Wire[]): Incoming {
    let taken = false;
    return {
      take: (context, place) => {
        taken = true;
        return args.map((arg, index) => this.decode(arg, place === undefined ? context : { ...context, at: `${place}(argument ${String(index + 1)})` }));
      },
      drop: () => {
        if (taken) return;
        taken = true;
        this.unread(args);
      },
    };
  }

  /** Releases the references `wire` carries, none of which this side decoded. */
  private unread(wire: Wire): void {
    if (wire === null || typeof wire !== 'object') return;
    if (Array.isArray(wire)) {
      for (const item of wire as readonly Wire[]) this.unread(item);
      return;
    }
    const record = wire as { readonly [key: string]: Wire };
    if (REFERENCE_TAGS.has(record['$t']) && typeof record['id'] === 'number') {
      this.queueRelease(record['id'], 1);
      return;
    }
    for (const value of Object.values(record)) this.unread(value);
  }

  /**
   * Encodes one value; `name` says where it is, for a function's name and for
   * the error a value that cannot cross raises. Every reference it hands out
   * is taken back if it fails, or if the encode it is part of fails.
   */
  encode(value: unknown, name: string): Wire {
    return this.encodingWith(this.encoding ?? { taken: new Map(), sources: undefined, owns: new Set(), placed: false }, () => this.encodeValue(value, name, new Set()));
  }

  /** Encodes one value as `encode` does, adding the references it hands out to `taken`. */
  private encodeTaking(value: unknown, name: string, taken: Taken): Wire {
    const encoding: Encoding = { taken: new Map(), sources: undefined, owns: new Set(), placed: false };
    const wire = this.encodingWith(encoding, () => this.encodeValue(value, name, new Set()));
    for (const [id, entry] of encoding.taken) {
      const known = taken.get(id);
      if (known === undefined) taken.set(id, entry);
      else known.count += entry.count;
    }
    return wire;
  }

  /** Runs `work`, whose encodes hand out references, so that it hands none out if it throws. */
  atomically<T>(work: () => T): T {
    return this.encodingWith(this.encoding ?? { taken: new Map(), sources: undefined, owns: new Set(), placed: false }, work);
  }

  /** Exports `value` by reference as an opaque `kind`, such as a locator. */
  encodeOpaque(value: object, name: string, kind: string): Tag {
    return { $t: 'ref', id: this.exportValue(value, name), kind };
  }

  /**
   * Encodes what a call threw: an error with its code, else the value
   * itself. A value that cannot cross is named by its kind only, never by
   * its contents, and nothing it does while being read escapes.
   */
  encodeThrown(cause: unknown, name = 'the call', taken?: Taken): Wire {
    try {
      if (cause instanceof Error) return this.encodeError(cause);
      return { $t: 'thrown', v: taken === undefined ? this.encode(cause, `${name} thrown value`) : this.encodeTaking(cause, `${name} thrown value`, taken) };
    } catch {
      return { $t: 'error', kind: 'engine', name: 'EngineError', message: `${name} threw ${safeKind(cause)}, which cannot cross to a remote target`, code: 'UNSUPPORTED_CAPABILITY', retryable: false };
    }
  }

  /** Decodes one value. */
  decode(wire: Wire, context: DecodeContext = {}): unknown {
    if (wire === null || typeof wire !== 'object') return wire;
    if (Array.isArray(wire)) return (wire as readonly Wire[]).map((item, index) => this.decode(item, below(context, index, item)));
    const record = wire as { readonly [key: string]: Wire };
    if (!Object.hasOwn(record, '$t')) return this.decodeRecord(record, context);
    const tag = record as Tag;
    switch (tag.$t) {
      case 'undefined':
        return undefined;
      case 'number':
        return tag['v'] === '-0' ? -0 : Number(tag['v']);
      case 'bigint':
        return BigInt(String(tag['v']));
      case 'map': {
        const inside = unplaced(context);
        return new Map((tag['entries'] as readonly (readonly [Wire, Wire])[]).map(([key, value]) => [this.decode(key, inside), this.decode(value, inside)]));
      }
      case 'set': {
        const inside = unplaced(context);
        return new Set((tag['values'] as readonly Wire[]).map((value) => this.decode(value, inside)));
      }
      case 'object':
        return this.decodeRecord(tag['v'] as { readonly [key: string]: Wire }, context);
      case 'regexp':
        return new RegExp(String(tag['source']), String(tag['flags']));
      case 'bytes': {
        const bytes = Buffer.from(String(tag['base64']), 'base64');
        // A copy: a small Buffer is a view into Node's shared pool, which a plain Uint8Array must not expose.
        return tag['buffer'] === true ? bytes : new Uint8Array(bytes);
      }
      case 'date':
        return new Date(tag['v'] === null ? Number.NaN : Number(tag['v']));
      case 'url':
        return new URL(String(tag['href']));
      case 'error':
        return errorFrom(tag);
      case 'thrown':
        return this.decode(tag['v'] as Wire, context);
      case 'fn': {
        const proxy = this.importFunction(Number(tag['id']), String(tag['name']), context.binding, context.at === undefined ? undefined : trailName(context.at));
        const source = tag['source'];
        if (typeof source === 'string') this.sources.set(proxy, source);
        if (context.owner?.live === true) this.passTo(proxy, context.owner);
        return proxy;
      }
      case 'ref':
        return this.importValue(Number(tag['id']), () => Object.freeze({ [OPAQUE_KIND]: String(tag['kind']) }));
      case 'own':
        return this.handedBack(Number(tag['id']));
      default: {
        const decoded = this.options.decodeHook?.(tag, context);
        if (decoded === undefined) throw new EngineError('ENGINE_FAILURE', `the remote extension sent a value of unknown kind ${JSON.stringify(tag.$t)}; the host and the runner must run the same @e2e-dev/remote`, { retryable: false });
        return decoded;
      }
    }
  }

  /** The error a value that cannot cross raises, naming where it is and what it is. */
  cannotCross(name: string, kind: string): Error {
    return this.options.unsupported(`${name}: ${kind} cannot cross to a remote target; what crosses is ${CROSSING_KINDS}`);
  }

  /** A value of this side's that the other side handed back: one it holds, else one that lives here still, as the other side may have released it since. */
  private handedBack(id: number): object {
    return this.exports.get(id)?.value ?? this.known.get(id)?.deref() ?? this.exported(id);
  }

  /** Lines `proxy` up for `owner`, a running call it was passed to. */
  private passTo(proxy: object, owner: CallOwner): void {
    let line = this.lines.get(proxy);
    if (line === undefined) {
      line = { owners: new Set(), busy: false, waiting: [] };
      this.lines.set(proxy, line);
    }
    line.owners.add(owner);
    owner.lines.add(line);
  }

  /**
   * One invocation of the other side's function behind `proxy`: at once when
   * no running call holds it, else after the one before it was answered and
   * acted on, or dropped when every call holding it ends first.
   */
  private inLine(proxy: object, invoke: () => Promise<unknown>, name: string): Promise<unknown> {
    const line = this.lines.get(proxy);
    if (line === undefined || line.owners.size === 0) return invoke();
    const owners = [...line.owners];
    const invocation = (async () => {
      if (line.busy) {
        await new Promise<void>((go, drop) => {
          line.waiting.push({ go, drop: () => drop(new EngineError('INVALID_STATE', `${name} was not called: the call it was passed to already returned`, { retryable: false })) });
        });
      }
      line.busy = true;
      try {
        return await invoke();
      } finally {
        // The next waits a turn: what the answer settles (a wait that matched) runs first and may drop it.
        setImmediate(() => {
          const next = line.waiting.shift();
          if (next === undefined) line.busy = false;
          else next.go();
        });
      }
    })();
    for (const owner of owners) owner.children.add(invocation);
    return invocation;
  }

  /** Ends `owner`: drops the invocations no running call holds any more, and waits for the ones it sent, unless `signal` aborts. */
  private async retire(owner: CallOwner, signal: AbortSignal, patience?: { remaining(): number }): Promise<void> {
    owner.live = false;
    for (const line of owner.lines) {
      line.owners.delete(owner);
      if (line.owners.size === 0) for (const waiting of line.waiting.splice(0)) waiting.drop();
    }
    owner.lines.clear();
    if (owner.children.size === 0 || signal.aborted) return;
    // A call that used its time up waiting on a function it was passed (a trigger that never returned) answers now, as
    // it does beside the test: later, its caller has timed out and reads no answer.
    const wait = patience?.remaining();
    if (wait !== undefined && wait <= 0) return;
    await new Promise<void>((resolve) => {
      const timer = wait === undefined || !Number.isFinite(wait) ? undefined : setTimeout(() => done(), wait);
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      signal.addEventListener('abort', done, { once: true });
      void Promise.allSettled(owner.children).then(done);
    });
  }

  /** The source of the other side's function behind `proxy`, or a throw that records the miss for the call that read it. */
  private sourceOf(proxy: object, id: number, name: string): string {
    const source = this.sources.get(proxy);
    if (source !== undefined) return source;
    this.scope.getStore()?.missing.add(id);
    throw new EngineError('INVALID_STATE', `${name}: its source is still on the runner`, { retryable: false });
  }

  private encodingWith<T>(encoding: Encoding, work: () => T): T {
    const outer = this.encoding;
    if (outer !== undefined && outer !== encoding) return work();
    this.encoding = encoding;
    try {
      return work();
    } catch (cause) {
      if (outer === undefined) this.takeBack(encoding.taken);
      throw cause;
    } finally {
      this.encoding = outer;
    }
  }

  private takeBack(taken: Taken): void {
    for (const [id, { count }] of taken) this.release(id, count);
    taken.clear();
  }

  private encodeValue(value: unknown, name: string, path: Set<object>): Wire {
    switch (typeof value) {
      case 'undefined':
        return { $t: 'undefined' };
      case 'boolean':
      case 'string':
        return value;
      case 'number':
        if (Number.isNaN(value)) return { $t: 'number', v: 'NaN' };
        if (value === Infinity) return { $t: 'number', v: 'Infinity' };
        if (value === -Infinity) return { $t: 'number', v: '-Infinity' };
        if (Object.is(value, -0)) return { $t: 'number', v: '-0' };
        return value;
      case 'bigint':
        return { $t: 'bigint', v: value.toString() };
      case 'symbol':
        throw this.cannotCross(name, 'a symbol');
      default:
        break;
    }
    if (value === null) return null;
    const object = value as object;
    const back = this.importIds.get(object);
    if (back !== undefined) {
      this.encoding?.owns.add(object);
      return { $t: 'own', id: back };
    }
    const hooked = this.options.encodeHook?.(object, name);
    if (hooked !== undefined) return hooked;
    if (typeof object === 'function') {
      const sources = this.encoding?.sources;
      const withSource = sources === 'all' || sources?.has(object) === true;
      const id = this.exportValue(object, name, this.encoding?.placed === true ? name : undefined);
      return { $t: 'fn', id, name, ...(withSource ? { source: Function.prototype.toString.call(object) } : {}) };
    }
    if (path.has(object)) throw this.cannotCross(name, 'an object that contains itself');
    path.add(object);
    try {
      return this.encodeObject(object, name, path);
    } finally {
      path.delete(object);
    }
  }

  private encodeObject(object: object, name: string, path: Set<object>): Wire {
    if (Array.isArray(object)) return object.map((item, index) => this.encodeValue(item, `${name}[${String(index)}]`, path));
    // A RegExp or Date from another realm (a `vm` context) fails `instanceof`.
    if (types.isRegExp(object)) return { $t: 'regexp', source: object.source, flags: object.flags };
    if (object instanceof Uint8Array) return { $t: 'bytes', base64: Buffer.from(object.buffer, object.byteOffset, object.byteLength).toString('base64'), buffer: Buffer.isBuffer(object) };
    if (types.isDate(object)) return { $t: 'date', v: Number.isNaN(object.getTime()) ? null : object.getTime() };
    if (object instanceof URL) return { $t: 'url', href: object.href };
    if (object instanceof Error) return this.encodeError(object);
    if (object instanceof Map) {
      return { $t: 'map', entries: [...object].map(([key, value], index) => [this.encodeValue(key, `${name}(key ${String(index + 1)})`, path), this.encodeValue(value, `${name}(value ${String(index + 1)})`, path)]) };
    }
    if (object instanceof Set) return { $t: 'set', values: [...object].map((value, index) => this.encodeValue(value, `${name}(value ${String(index + 1)})`, path)) };
    if (!isPlainObject(object)) throw this.cannotCross(name, kindOf(object));
    const fields: Record<string, Wire> = {};
    for (const key of Object.keys(object)) {
      defineField(fields, key, this.encodeValue((object as Record<string, unknown>)[key], `${name}.${key}`, path));
    }
    return Object.hasOwn(fields, '$t') ? { $t: 'object', v: fields } : fields;
  }

  private encodeError(error: Error): Tag {
    return { ...errorFields(error), $t: 'error' };
  }

  private decodeRecord(record: { readonly [key: string]: Wire }, context: DecodeContext): Record<string, unknown> {
    const object: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (!isUnsafeKey(key)) object[key] = this.decode(value, below(context, key, value));
    }
    return object;
  }

  private release(id: number, count: number): void {
    const entry = this.exports.get(id);
    if (entry === undefined) return;
    entry.count -= count;
    if (entry.count > 0) return;
    this.exports.delete(id);
  }

  private queueRelease(id: number, count: number): void {
    if (this.channel.closed.aborted) return;
    this.pendingReleases.set(id, (this.pendingReleases.get(id) ?? 0) + count);
    if (this.releaseScheduled) return;
    this.releaseScheduled = true;
    queueMicrotask(() => {
      this.releaseScheduled = false;
      const batch = [...this.pendingReleases];
      this.pendingReleases.clear();
      if (batch.length === 0 || this.channel.closed.aborted) return;
      // A release that cannot be sent is moot: the session is closing, and closing drops every reference.
      this.channel.request(METHOD.release, batch).catch(() => undefined);
    });
  }
}

/** The kind of a thrown value, read so that nothing the value does escapes. */
function safeKind(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value !== 'object' && typeof value !== 'function') return `a ${typeof value}`;
  try {
    return kindOf(value);
  } catch {
    return 'an object';
  }
}

/** `context` without a place: for values a place names no part of, such as a `Map`'s. */
function unplaced(context: DecodeContext): DecodeContext {
  return context.at === undefined ? context : { ...context, at: undefined };
}

/** The kind of a value that cannot cross, as a message names it. */
function kindOf(value: object): string {
  if (value instanceof Promise) return 'a Promise';
  if (value instanceof Blob) return 'a Blob';
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return `a ${value.constructor.name}`;
  const constructor = (Object.getPrototypeOf(value) as { constructor?: { name?: string } } | null)?.constructor?.name;
  return constructor === undefined || constructor === '' ? 'an object with a prototype' : `a ${constructor} instance`;
}

/** Whether `value` is an object literal or a null-prototype object. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
