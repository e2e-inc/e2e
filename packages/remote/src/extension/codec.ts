
import { AsyncLocalStorage } from 'node:async_hooks';
import { types } from 'node:util';
import { EngineError, type JsonValue } from '@e2e-dev/core/engine';
import { EXTENSION_METHOD_PREFIX, type SessionChannel } from '../channel.ts';
import { errorFields, errorFrom, isUnsafeKey, wireText } from '../wire.ts';
import type { SentArgs } from './files.ts';
import type { Order, Ticket } from './order.ts';

export type Wire = JsonValue;

export type Tag = { readonly $t: string } & { readonly [key: string]: JsonValue };

export const METHOD = {
  call: `${EXTENSION_METHOD_PREFIX}call`,
  describe: `${EXTENSION_METHOD_PREFIX}describe`,
  run: `${EXTENSION_METHOD_PREFIX}run`,
  cancel: `${EXTENSION_METHOD_PREFIX}cancel`,
  step: `${EXTENSION_METHOD_PREFIX}step`,
  surface: `${EXTENSION_METHOD_PREFIX}surface`,
  release: `${EXTENSION_METHOD_PREFIX}release`,
  drop: `${EXTENSION_METHOD_PREFIX}drop`,
  state: `${EXTENSION_METHOD_PREFIX}state`,
} as const;

interface CallScope {
  readonly binding?: number | undefined;
  readonly signal: AbortSignal;
}

export interface CallOwner {
  live: boolean;
  readonly lines: Set<CallbackLine>;
  readonly children: Set<Promise<unknown>>;
}

interface CallbackLine {
  readonly owners: Set<CallOwner>;
  busy: boolean;
  readonly waiting: { readonly go: () => void; readonly drop: () => void }[];
}

type Trail = string | { readonly parent: Trail; readonly key: string | number };

export function trailName(trail: Trail): string {
  if (typeof trail === 'string') return trail;
  return `${trailName(trail.parent)}${typeof trail.key === 'number' ? `[${String(trail.key)}]` : `.${trail.key}`}`;
}

export interface DecodeContext {
  readonly binding?: number | undefined;
  readonly owner?: CallOwner | undefined;
  readonly at?: Trail | undefined;
}

function below(context: DecodeContext, key: string | number, value: Wire): DecodeContext {
  if (context.at === undefined || value === null || typeof value !== 'object') return context;
  return { ...context, at: { parent: context.at, key } };
}

interface Incoming {
  take(context: DecodeContext, place?: string): unknown[];
  drop(): void;
}

interface PeerOptions {
  readonly channel: SessionChannel;
  readonly unsupported: (message: string) => Error;
  readonly clean?: ((text: string) => string) | undefined;
  readonly prepareInvoke?: (place: string, args: readonly unknown[], signal: AbortSignal | undefined) => Promise<SentArgs> | undefined;
  readonly sendsSource?: boolean;
  readonly readsSource?: boolean;
  readonly linesCallbacks?: boolean;
  readonly ticket?: () => Ticket | undefined;
  readonly order?: Order;
  readonly resolveRef?: (ref: Wire) => object;
  readonly encodeHook?: (value: object, name: string) => Tag | undefined;
  readonly decodeHook?: (tag: Tag, context: DecodeContext) => unknown;
  readonly replyState?: () => Wire | undefined;
  readonly onState?: (state: Wire) => void;
}

interface Exported {
  readonly value: object;
  readonly name: string;
  readonly receiver: object | undefined;
  count: number;
  place?: string;
}

interface Imported {
  readonly proxy: WeakRef<object>;
  readonly held: { count: number };
}

type Taken = Map<number, { readonly value: object; count: number }>;

interface Encoding {
  readonly taken: Taken;
  readonly owns: Set<object>;
  readonly placed: boolean;
}

interface ProxyTarget {
  readonly id: number;
  readonly name: string;
  readonly binding: number | undefined;
  readonly place: string | undefined;
}

interface ReplyOptions {
  readonly binding?: number | undefined;
  readonly signal: AbortSignal;
  readonly encoded?: boolean;
  readonly started?: () => void;
  readonly owner?: CallOwner | undefined;
  readonly patience?: { remaining(): number } | undefined;
}

interface SendOptions {
  readonly signal?: AbortSignal | undefined;
  readonly ticket?: Ticket | undefined;
  readonly context?: DecodeContext;
  readonly placed?: boolean;
}

const OPAQUE_KIND = Symbol('e2e.remote.opaque');

const CROSSING_KINDS = 'JSON, undefined, bigint, RegExp, Uint8Array, Date, URL, Map, Set, errors, functions, and locators';

const REFERENCE_TAGS: ReadonlySet<unknown> = new Set(['fn', 'ref', 'step']);

export function defineField(object: object, key: string, value: unknown): void {
  Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
}

export class Peer {
  readonly channel: SessionChannel;
  readonly scope = new AsyncLocalStorage<CallScope>();
  latestBinding: number | undefined;
  private readonly options: PeerOptions;
  private readonly exports = new Map<number, Exported>();
  private readonly exportIds = new WeakMap<object, number>();
  private readonly methodIds = new WeakMap<object, WeakMap<object, number>>();
  private readonly known = new Map<number, WeakRef<object>>();
  private readonly knownFinalizer = new FinalizationRegistry<number>((id) => {
    if (this.known.get(id)?.deref() === undefined) this.known.delete(id);
  });
  private readonly pinned = new Map<object, number>();
  private readonly lines = new WeakMap<object, CallbackLine>();
  private readonly imports = new Map<string, Imported>();
  private readonly importIds = new WeakMap<object, number>();
  private readonly proxies = new WeakMap<object, ProxyTarget>();
  private readonly sources = new WeakMap<object, string>();
  private readonly receivers = new WeakMap<object, object>();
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
      const { ref, args, binding, seq } = readCall(payload, METHOD.call);
      const name = typeof ref === 'number' ? this.nameOf(ref) : 'remote member';
      const place = typeof ref === 'number' && this.options.prepareInvoke !== undefined ? this.exports.get(ref)?.place : undefined;
      const owner = this.callOwner();
      const incoming = this.incoming(args);
      try {
        return await this.ordered(seq, context.signal, (started) =>
          this.reply(`${name} result`, () => {
            const target = this.resolve(ref);
            if (typeof target !== 'function') throw new EngineError('ENGINE_FAILURE', `${name} is not a function`, { retryable: false });
            const taken = incoming.take({ binding, owner }, place);
            const receiver = typeof ref === 'number' ? this.exports.get(ref)?.receiver : this.receivers.get(target);
            return Reflect.apply(target, receiver, taken);
          }, { binding, signal: context.signal, started, owner }));
      } finally {
        incoming.drop();
      }
    });
    this.channel.handle(METHOD.release, async (payload) => {
      for (const entry of Array.isArray(payload) ? payload : []) {
        if (Array.isArray(entry) && typeof entry[0] === 'number' && typeof entry[1] === 'number') this.release(entry[0], entry[1]);
      }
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

  exported(id: number): object {
    const entry = this.exports.get(id);
    if (entry === undefined) throw new EngineError('INVALID_STATE', `remote reference ${String(id)} was released or never existed`, { retryable: false });
    return entry.value;
  }

  resolve(ref: Wire): object {
    if (typeof ref === 'number') return this.exported(ref);
    if (this.options.resolveRef === undefined) throw new EngineError('ENGINE_FAILURE', 'the remote extension named a member this side does not know', { retryable: false });
    return this.options.resolveRef(ref);
  }

  own(member: unknown, receiver: object): void {
    if (typeof member === 'function') this.receivers.set(member, receiver);
  }

  nameOf(id: number): string {
    return this.exports.get(id)?.name ?? `remote reference ${String(id)}`;
  }

  private idsOf(receiver: object | undefined): WeakMap<object, number> {
    if (receiver === undefined) return this.exportIds;
    let ids = this.methodIds.get(receiver);
    if (ids === undefined) {
      ids = new WeakMap();
      this.methodIds.set(receiver, ids);
    }
    return ids;
  }

  exportValue(value: object, name: string, place?: string, receiver?: object): number {
    const ids = this.idsOf(receiver);
    let id = ids.get(value);
    if (id === undefined) {
      id = this.nextId++;
      ids.set(value, id);
      this.known.set(id, new WeakRef(value));
      this.knownFinalizer.register(value, id);
    }
    let held = this.exports.get(id);
    if (held === undefined) {
      held = { value, name, receiver, count: 0 };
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

  importFunction(id: number, name: string, binding: number | undefined, place?: string): (...args: unknown[]) => Promise<unknown> {
    return this.importValue(id, () => {
      const proxy = (...args: unknown[]): Promise<unknown> => this.inLine(proxy, () => this.holding([proxy], () => this.invoke(id, name, args, binding, undefined, place)), name);
      Object.defineProperty(proxy, 'name', { value: name });
      this.proxies.set(proxy, { id, name, binding, place });
      if (this.options.readsSource === true) Object.defineProperty(proxy, 'toString', { value: () => this.sourceOf(proxy, name) });
      return proxy;
    }, `${String(id)}@${binding === undefined ? '' : String(binding)}${place === undefined ? '' : `@${place}`}`);
  }

  callProxy(proxy: unknown, args: readonly unknown[], signal: AbortSignal | undefined): Promise<unknown> {
    const target = typeof proxy === 'function' ? this.proxies.get(proxy) : undefined;
    if (target === undefined) throw new EngineError('ENGINE_FAILURE', 'not a function of the remote extension', { retryable: false });
    return this.holding([proxy as object], () => this.invoke(target.id, target.name, args, target.binding, signal, target.place));
  }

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

  callOwner(): CallOwner | undefined {
    return this.options.linesCallbacks === true ? { live: true, lines: new Set(), children: new Set() } : undefined;
  }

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

  async send(method: string, member: string, build: (encode: (args: readonly unknown[]) => Wire[]) => Record<string, Wire>, options: SendOptions = {}): Promise<unknown> {
    const { signal, ticket } = options;
    if (this.channel.closed.aborted) throw this.channel.closed.reason;
    signal?.throwIfAborted();
    ticket?.send();
    const encoding: Encoding = { taken: new Map(), owns: new Set(), placed: options.placed === true };
    const payload = this.encodingWith(encoding, () => build((args) => args.map((arg, index) => this.encode(arg, `${member}(argument ${String(index + 1)})`))));
    const exchange = async (): Promise<unknown> => {
      const reply = await this.channel.request(method, ticket === undefined ? payload : { ...payload, seq: ticket.seq }, signal === undefined ? {} : { signal });
      ticket?.answered();
      return this.settle(reply, member, options.context ?? {});
    };
    const held = [...encoding.owns, ...[...encoding.taken.values()].map((entry) => entry.value)];
    return held.length === 0 ? exchange() : this.holding(held, exchange);
  }

  private settle(reply: Wire, member: string, context: DecodeContext): unknown {
    if (!isRecord(reply)) throw new EngineError('ENGINE_FAILURE', `the remote extension answered ${member} with something that is not a reply`, { retryable: false });
    const { value, error, state } = reply;
    if (state !== undefined) this.options.onState?.(state);
    if (error !== undefined) throw this.decode(error, context);
    return value === undefined ? undefined : this.decode(value, context);
  }

  ordered(seq: number | undefined, signal: AbortSignal, work: (started: () => void) => Promise<Wire>): Promise<Wire> {
    return this.options.order === undefined ? work(() => undefined) : this.options.order.run(seq, signal, work);
  }

  async reply(name: string, run: () => unknown, options: ReplyOptions): Promise<Wire> {
    const { binding, signal, owner } = options;
    if (binding !== undefined) this.latestBinding = binding;
    const scope: CallScope = { binding, signal };
    let ended: { readonly value: unknown } | { readonly error: unknown };
    try {
      const running = this.scope.run(scope, run);
      options.started?.();
      ended = { value: await running };
    } catch (cause) {
      ended = { error: cause };
    }
    if (owner !== undefined) await this.retire(owner, signal, options.patience);
    let outcome: Record<string, Wire>;
    const taken: Taken = new Map();
    try {
      if ('error' in ended) throw ended.error;
      outcome = { value: options.encoded === true ? (ended.value as Wire) : this.encodeTaking(ended.value, name, taken) };
    } catch (cause) {
      outcome = { error: this.encodeThrown(cause, name, taken) };
    }
    if (signal.aborted && taken.size > 0) {
      this.takeBack(taken);
      outcome = { error: this.encodeThrown(signal.reason, name) };
    }
    const state = this.options.replyState?.();
    return state === undefined ? outcome : { ...outcome, state };
  }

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

  encode(value: unknown, name: string, receiver?: object): Wire {
    return this.encodingWith(this.encoding ?? { taken: new Map(), owns: new Set(), placed: false }, () => this.encodeValue(value, name, new Set(), receiver));
  }

  private encodeTaking(value: unknown, name: string, taken: Taken): Wire {
    const encoding: Encoding = { taken: new Map(), owns: new Set(), placed: false };
    const wire = this.encodingWith(encoding, () => this.encodeValue(value, name, new Set()));
    for (const [id, entry] of encoding.taken) {
      const known = taken.get(id);
      if (known === undefined) taken.set(id, entry);
      else known.count += entry.count;
    }
    return wire;
  }

  atomically<T>(work: () => T): T {
    return this.encodingWith(this.encoding ?? { taken: new Map(), owns: new Set(), placed: false }, work);
  }

  encodeOpaque(value: object, name: string, kind: string): Tag {
    return { $t: 'ref', id: this.exportValue(value, name), kind };
  }

  encodeThrown(cause: unknown, name = 'the call', taken?: Taken): Wire {
    try {
      if (cause instanceof Error) return this.encodeError(cause);
      const value = typeof cause === 'string' && this.options.clean !== undefined ? this.options.clean(cause) : cause;
      return { $t: 'thrown', v: taken === undefined ? this.encode(value, `${name} thrown value`) : this.encodeTaking(value, `${name} thrown value`, taken) };
    } catch {
      return { $t: 'error', kind: 'engine', name: 'EngineError', message: `${name} threw ${safeKind(cause)}, which cannot cross to a remote target`, code: 'UNSUPPORTED_CAPABILITY', retryable: false };
    }
  }

  decode(wire: Wire, context: DecodeContext = {}): unknown {
    try {
      return this.decodeValue(wire, context);
    } catch (cause) {
      if (cause instanceof TypeError || cause instanceof SyntaxError || cause instanceof RangeError) {
        throw new EngineError('ENGINE_FAILURE', `the remote extension sent a malformed value: ${cause.message}`, { retryable: false, cause });
      }
      throw cause;
    }
  }

  private decodeValue(wire: Wire, context: DecodeContext): unknown {
    if (wire === null || typeof wire !== 'object') return wire;
    if (Array.isArray(wire)) return (wire as readonly Wire[]).map((item, index) => this.decodeValue(item, below(context, index, item)));
    const record = wire as { readonly [key: string]: Wire };
    if (!Object.hasOwn(record, '$t')) return this.decodeRecord(record, context);
    const tag = record as Tag;
    switch (tag.$t) {
      case 'undefined':
        return undefined;
      case 'number':
        return tag['v'] === '-0' ? -0 : Number(tag['v']);
      case 'bigint':
        return BigInt(wireText(tag['v']));
      case 'map': {
        const inside = unplaced(context);
        return new Map((tag['entries'] as readonly (readonly [Wire, Wire])[]).map(([key, value]) => [this.decodeValue(key, inside), this.decodeValue(value, inside)]));
      }
      case 'set': {
        const inside = unplaced(context);
        return new Set((tag['values'] as readonly Wire[]).map((value) => this.decodeValue(value, inside)));
      }
      case 'object':
        return this.decodeObject(tag, context);
      case 'regexp':
        return new RegExp(wireText(tag['source']), wireText(tag['flags']));
      case 'bytes': {
        const bytes = Buffer.from(wireText(tag['base64']), 'base64');
        return tag['buffer'] === true ? bytes : new Uint8Array(bytes);
      }
      case 'date':
        return new Date(tag['v'] === null ? Number.NaN : Number(tag['v']));
      case 'url':
        return new URL(wireText(tag['href']));
      case 'error':
        return errorFrom(tag);
      case 'thrown':
        return this.decodeValue(tag['v'] as Wire, context);
      case 'fn': {
        const proxy = this.importFunction(Number(tag['id']), wireText(tag['name']), context.binding, context.at === undefined ? undefined : trailName(context.at));
        const source = tag['source'];
        if (typeof source === 'string') this.sources.set(proxy, source);
        if (context.owner?.live === true) this.passTo(proxy, context.owner);
        return proxy;
      }
      case 'ref':
        return this.importValue(Number(tag['id']), () => Object.freeze({ [OPAQUE_KIND]: wireText(tag['kind']) }));
      case 'own':
        return this.handedBack(Number(tag['id']));
      default: {
        const decoded = this.options.decodeHook?.(tag, context);
        if (decoded === undefined) throw new EngineError('ENGINE_FAILURE', `the remote extension sent a value of unknown kind ${JSON.stringify(tag.$t)}; the host and the runner must run the same @e2e-dev/remote`, { retryable: false });
        return decoded;
      }
    }
  }

  cannotCross(name: string, kind: string): Error {
    return this.options.unsupported(`${name}: ${kind} cannot cross to a remote target; what crosses is ${CROSSING_KINDS}`);
  }

  private handedBack(id: number): object {
    return this.exports.get(id)?.value ?? this.known.get(id)?.deref() ?? this.exported(id);
  }

  private passTo(proxy: object, owner: CallOwner): void {
    let line = this.lines.get(proxy);
    if (line === undefined) {
      line = { owners: new Set(), busy: false, waiting: [] };
      this.lines.set(proxy, line);
    }
    line.owners.add(owner);
    owner.lines.add(line);
  }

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

  private async retire(owner: CallOwner, signal: AbortSignal, patience?: { remaining(): number }): Promise<void> {
    owner.live = false;
    for (const line of owner.lines) {
      line.owners.delete(owner);
      if (line.owners.size === 0) for (const waiting of line.waiting.splice(0)) waiting.drop();
    }
    owner.lines.clear();
    if (owner.children.size === 0 || signal.aborted) return;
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

  private sourceOf(proxy: object, name: string): string {
    const source = this.sources.get(proxy);
    if (source !== undefined) return source;
    throw new EngineError('INVALID_STATE', `${name}: the runner sent this function without its source`, { retryable: false });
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

  private encodeValue(value: unknown, name: string, path: Set<object>, receiver?: object): Wire {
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
      const id = this.exportValue(object, name, this.encoding?.placed === true ? name : undefined, receiver);
      return { $t: 'fn', id, name, ...(this.options.sendsSource === true ? { source: Function.prototype.toString.call(object) } : {}) };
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
    const live: string[] = [];
    const keys = Object.keys(object);
    const acts = keys.some((key) => typeof Object.getOwnPropertyDescriptor(object, key)?.value === 'function');
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      if (acts && descriptor?.get !== undefined) live.push(key);
      else defineField(fields, key, this.encodeValue(object[key], `${name}.${key}`, path, object));
    }
    const dispose = disposerOf(object);
    if (live.length === 0 && dispose === undefined) return Object.hasOwn(fields, '$t') ? { $t: 'object', v: fields } : fields;
    return {
      $t: 'object',
      v: fields,
      ...(live.length === 0 ? {} : { live }),
      ...(dispose === undefined ? {} : { dispose: this.encodeValue(dispose, `${name}[Symbol.asyncDispose]`, path) }),
    };
  }

  private decodeObject(tag: Tag, context: DecodeContext): Record<string, unknown> {
    const object = this.decodeRecord(tag['v'] as { readonly [key: string]: Wire }, context);
    const name = context.at === undefined ? 'the value' : trailName(context.at);
    for (const key of Array.isArray(tag['live']) ? tag['live'] : []) {
      if (typeof key !== 'string' || isUnsafeKey(key)) continue;
      Object.defineProperty(object, key, {
        get: () => {
          throw this.options.unsupported(`${name}.${key} is a value the engine keeps up to date, which cannot be read through a remote target; call a member of ${name} that returns it`);
        },
        enumerable: false,
        configurable: true,
      });
    }
    const dispose = tag['dispose'];
    if (dispose !== undefined) {
      const stop = this.decodeValue(dispose, unplaced(context));
      if (typeof stop === 'function') Object.defineProperty(object, Symbol.asyncDispose, { value: () => Reflect.apply(stop, undefined, []) as unknown, configurable: true });
    }
    return object;
  }

  private encodeError(error: Error): Tag {
    return { ...errorFields(error, this.options.clean), $t: 'error' };
  }

  private decodeRecord(record: { readonly [key: string]: Wire }, context: DecodeContext): Record<string, unknown> {
    const object: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (!isUnsafeKey(key)) object[key] = this.decodeValue(value, below(context, key, value));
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
      this.channel.request(METHOD.release, batch).catch(() => undefined);
    });
  }
}

function disposerOf(object: Record<string, unknown>): (() => unknown) | undefined {
  const holder = object as { [Symbol.asyncDispose]?: unknown; [Symbol.dispose]?: unknown };
  const dispose = holder[Symbol.asyncDispose] ?? holder[Symbol.dispose];
  return typeof dispose === 'function' ? () => Reflect.apply(dispose, object, []) as unknown : undefined;
}

function isRecord(value: Wire | undefined): value is { readonly [key: string]: Wire } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function malformed(method: string, part: string): Error {
  return new EngineError('ENGINE_FAILURE', `the remote extension sent a malformed ${method} request: ${part}`, { retryable: false });
}

interface CallEnvelope {
  readonly fields: { readonly [key: string]: Wire };
  readonly ref: Wire;
  readonly args: Wire[];
  readonly binding: number | undefined;
  readonly seq: number | undefined;
}

export function readCall(payload: Wire, method: string): CallEnvelope {
  if (!isRecord(payload)) throw malformed(method, 'it is not an object');
  const { ref, args, binding, seq } = payload;
  if (!Array.isArray(args)) throw malformed(method, 'args is not a list');
  if (binding !== undefined && typeof binding !== 'number') throw malformed(method, 'binding is not a number');
  if (seq !== undefined && typeof seq !== 'number') throw malformed(method, 'seq is not a number');
  return { fields: payload, ref: ref ?? null, args: args as Wire[], binding, seq };
}

export function requiredNumber(fields: { readonly [key: string]: Wire }, key: string, method: string): number {
  const value = fields[key];
  if (typeof value !== 'number') throw malformed(method, `${key} is not a number`);
  return value;
}

function safeKind(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value !== 'object' && typeof value !== 'function') return `a ${typeof value}`;
  try {
    return kindOf(value);
  } catch {
    return 'an object';
  }
}

function unplaced(context: DecodeContext): DecodeContext {
  return context.at === undefined ? context : { ...context, at: undefined };
}

function kindOf(value: object): string {
  if (value instanceof Promise) return 'a Promise';
  if (value instanceof Blob) return 'a Blob';
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return `a ${value.constructor.name}`;
  const constructor = (Object.getPrototypeOf(value) as { constructor?: { name?: string } } | null)?.constructor?.name;
  return constructor === undefined || constructor === '' ? 'an object with a prototype' : `a ${constructor} instance`;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
