/**
 * The host half of the extension proxy: runs the hosted engine's real
 * `extend()` once per session, with a step factory and a screen that stand
 * in for the runner's, and serves what it returned over the channel. The
 * `screen` and `keyboard` hooks run once per runner screen, on its first
 * call, and their members go when the runner lets the screen go.
 *
 * A step the engine builds keeps its options here: the runner asks for the
 * label, budget, and viewport its arguments give (`describe`), records the
 * step through its own factory, and sends the step's `EngineCall` back to
 * run the engine's code (`run`). A step whose options are not functions of
 * its arguments is described once, at open, and costs one round trip per
 * call. A step the engine calls itself, from inside another member (web's
 * `setViewport`), asks the runner to record it (`step`). Calls the test
 * made start in the order it made them (`Order`).
 */

import { EngineError, waitDeadline, type Engine, type EngineCall, type EngineExtension, type EngineSessionHandle, type EngineStepBudget, type EngineStepFactory, type EngineStepOptions, type JsonValue, type ScreenScope } from '@e2e-dev/core/engine';
import type { SessionChannel, SessionFiles } from '../channel.ts';
import { defineField, isPlainObject, METHOD, Peer, type Tag, type Wire } from './codec.ts';
import { fileMembers, sendResult } from './files.ts';
import { orderOf, type Order } from './order.ts';
import { encodeTools } from './tools.ts';

/** The runner binding a hook's members belong to; none for `extend`'s own, which act for whichever call runs them. */
interface Holder {
  readonly binding?: number;
}

/** What one step the engine built was given. */
interface StepRecord {
  readonly options: EngineStepOptions<unknown[]>;
  readonly run: (call: EngineCall, ...args: unknown[]) => Promise<unknown>;
  readonly holder: Holder;
}

/** A member of the runner's own: its screen's, or the core keyboard a `keyboard` hook builds on. */
interface SurfaceMember {
  readonly surface: 'core' | 'screen';
  readonly path: string;
  readonly holder: Holder;
}

/** The hooks that build members per runner screen. */
type HookRoot = 'screen' | 'keyboard';

/** A member of one runner screen's hook, as the runner names it. */
interface HookRef {
  readonly root: HookRoot;
  readonly key: number;
  readonly path: readonly string[];
}

/** What a step's arguments say about it. */
export interface StepDescriptor {
  readonly label?: string;
  readonly timeout?: EngineStepBudget;
  readonly viewport?: { readonly width: number; readonly height: number; readonly scale: number };
}

/** The `EngineCall` facts that cross with a `run`; the signal is rebuilt here. */
export type CallFacts = {
  readonly timeoutMs: number;
  readonly origin: EngineCall['origin'];
  readonly screenId?: string;
};

/** What `extend` returned, the hook members built to describe them, and the description. */
interface Built {
  readonly extension: EngineExtension;
  readonly screen?: object;
  readonly keyboard?: object;
  readonly description: Wire;
}

/** The step options a descriptor fixes once, at open, when none of them reads the arguments. */
function staticDescriptor(options: EngineStepOptions<unknown[]>): StepDescriptor | undefined {
  if (options.label !== undefined || options.viewport !== undefined || typeof options.timeout === 'function') return undefined;
  return options.timeout === undefined ? {} : { timeout: options.timeout };
}

/** The label, budget, and viewport `args` give a step, as the runner's factory would read them locally. */
function describe(options: EngineStepOptions<unknown[]>, args: unknown[]): StepDescriptor {
  const label = options.label?.(...args);
  const timeout = typeof options.timeout === 'function' ? options.timeout(...args) : options.timeout;
  let viewport: StepDescriptor['viewport'];
  try {
    viewport = options.viewport?.(...args);
  } catch {
    // As the runner's factory does: a viewport that cannot be read records none, and the engine reports its own error.
    viewport = undefined;
  }
  return {
    ...(label === undefined ? {} : { label }),
    ...(timeout === undefined ? {} : { timeout }),
    ...(viewport === undefined ? {} : { viewport: { width: viewport.width, height: viewport.height, scale: viewport.scale } }),
  };
}

/** Serves one session's extension. */
export class HostExtension {
  private readonly peer: Peer;
  private readonly order: Order;
  private readonly steps = new WeakMap<object, StepRecord>();
  private readonly surfaces = new WeakMap<object, SurfaceMember>();
  private readonly invocations = new Map<number, AbortController>();
  /** Cancels that arrived before their `run`: the channel does not keep requests in order. */
  private readonly cancelled = new Map<number, unknown>();
  /** The invocations whose `run` arrived: every one below `below`, and these above it. */
  private readonly arrived = { below: 1, above: new Set<number>() };
  /** Each runner screen's hook members, by the runner binding of that screen. */
  private readonly hooks = { screen: new Map<number, object>(), keyboard: new Map<number, object>() };
  private building: Promise<Built> | undefined;
  private built: Built | undefined;
  private lastState: string | undefined;
  private revision = 0;
  /** The steps whose result names files to send to the runner, as this host's own engine lists them. */
  private readonly writes: ReadonlySet<string>;

  constructor(
    private readonly engine: Engine,
    private readonly handle: EngineSessionHandle,
    channel: SessionChannel,
    private readonly files: SessionFiles,
  ) {
    this.order = orderOf(channel);
    this.writes = fileMembers(engine, 'writes');
    this.peer = new Peer({
      channel,
      unsupported: (message) => new EngineError('UNSUPPORTED_CAPABILITY', message, { retryable: false }),
      encodeHook: (value, name) => this.encodeHook(value, name),
      replyState: () => this.changedState(),
      fetchesSource: true,
      linesCallbacks: true,
      order: this.order,
      resolveRef: (ref) => this.resolveHook(hookRef(ref)),
    });
    channel.closed.addEventListener('abort', () => {
      this.hooks.screen.clear();
      this.hooks.keyboard.clear();
      this.cancelled.clear();
    }, { once: true });
  }

  /** Runs the engine's `extend()` and answers with its description, or with what it threw, and the first state. */
  open(signal: AbortSignal): Promise<Wire> {
    this.building ??= this.build().then((built) => (this.built = built));
    return this.peer.reply('extend()', async () => (await this.building!).description, { signal, encoded: true });
  }

  /** Registers the handlers that serve the extension on `channel`, the one the peer was given. */
  listen(channel: SessionChannel): void {
    channel.handle(METHOD.describe, async (payload, context) => {
      const { ref, args, binding } = payload as { ref: Wire; args: Wire[]; binding?: number };
      const incoming = this.peer.incoming(args);
      try {
        const record = this.stepRecord(ref);
        return await this.peer.reply(`${record.options.name} label`, () => describe(record.options, incoming.take({})), { binding, signal: context.signal });
      } finally {
        incoming.drop();
      }
    });
    channel.handle(METHOD.run, async (payload, context) => {
      const { ref, args, call, binding, invocation, seq } = payload as { ref: Wire; args: Wire[]; call: CallFacts; binding?: number; invocation: number; seq?: number };
      const controller = new AbortController();
      const forward = (): void => controller.abort(context.signal.reason);
      if (context.signal.aborted) forward();
      else context.signal.addEventListener('abort', forward, { once: true });
      this.arrive(invocation);
      if (this.cancelled.has(invocation)) {
        controller.abort(this.peer.decode(this.cancelled.get(invocation) as Wire));
        this.cancelled.delete(invocation);
      }
      this.invocations.set(invocation, controller);
      const owner = this.peer.callOwner();
      const incoming = this.peer.incoming(args);
      const engineCall: EngineCall = {
        signal: controller.signal,
        timeoutMs: call.timeoutMs,
        origin: call.origin,
        ...(call.screenId === undefined ? {} : { screenId: call.screenId }),
      };
      try {
        return await this.peer.ordered(seq, controller.signal, (started) => {
          // A call aborted before its turn never runs the engine's code.
          controller.signal.throwIfAborted();
          const record = this.stepRecord(ref);
          const { name } = record.options;
          // The deadline the engine's own waits give up at, on the clock its code starts on.
          const patience = waitDeadline(call.timeoutMs);
          const run = (): Promise<unknown> => sendResult(this.files, this.writes, name, record.run(engineCall, ...incoming.take({ owner })), controller.signal);
          return this.peer.reply(`${name} result`, run, { binding, signal: controller.signal, started, owner, patience });
        });
      } finally {
        incoming.drop();
        this.invocations.delete(invocation);
        context.signal.removeEventListener('abort', forward);
      }
    });
    // The runner says why its call aborted before it drops the request, so the engine reads a timeout as a timeout.
    channel.handle(METHOD.cancel, async (payload) => {
      const { invocation, reason } = payload as { invocation: number; reason: Wire };
      const controller = this.invocations.get(invocation);
      if (controller !== undefined) controller.abort(this.peer.decode(reason));
      // A cancel for a run that already ended is moot; one for a run still on its way waits for it.
      else if (!this.hasArrived(invocation)) this.cancelled.set(invocation, reason);
      return null;
    });
    channel.handle(METHOD.drop, async (payload) => {
      for (const key of payload as number[]) {
        this.hooks.screen.delete(key);
        this.hooks.keyboard.delete(key);
      }
      return null;
    });
  }

  /** Notes that `invocation`'s run arrived. */
  private arrive(invocation: number): void {
    const { arrived } = this;
    arrived.above.add(invocation);
    while (arrived.above.delete(arrived.below)) arrived.below += 1;
  }

  /** Whether `invocation`'s run arrived. */
  private hasArrived(invocation: number): boolean {
    return invocation < this.arrived.below || this.arrived.above.has(invocation);
  }

  /** Calls the engine's `extend`, and each hook once to describe its members, and describes what they returned. */
  private async build(): Promise<Built> {
    const extend = this.handle.extend;
    if (extend === undefined) throw new EngineError('UNSUPPORTED_CAPABILITY', `engine ${this.engine.name} has no extension`, { retryable: false });
    const shared: Holder = {};
    const extension = extend.call(this.handle, this.hostStep(shared), this.screenStub('', shared)) as EngineExtension;
    if (typeof extension !== 'object' || extension === null) {
      throw new EngineError('ENGINE_FAILURE', `engine ${this.engine.name}: extend() must return an object`, { retryable: false });
    }
    const screen = this.runHook(extension, 'screen', shared);
    const keyboard = this.runHook(extension, 'keyboard', shared);
    const description = this.peer.atomically(() => {
      const shapes: Record<string, Wire> = {};
      for (const [key, members] of [['context', extension.context], ['app', extension.app], ['metadata', extension.metadata], ['screen', screen], ['keyboard', keyboard]] as const) {
        if (members !== undefined) defineField(shapes, key, this.shape(members, key === 'keyboard' ? 'screen.keyboard' : key, new Set()));
      }
      return shapes;
    });
    if (extension.agentTools !== undefined) description['agentTools'] = await encodeTools(this.peer, extension.agentTools);
    return { extension, ...(screen === undefined ? {} : { screen }), ...(keyboard === undefined ? {} : { keyboard }), description };
  }

  /** Runs the `root` hook for the screen `holder` names, or undefined when the engine has none. */
  private runHook(extension: EngineExtension, root: HookRoot, holder: Holder): object | undefined {
    const members = root === 'screen'
      ? extension.screen?.(this.screenStub('', holder) as never, this.hostStep(holder))
      : extension.keyboard?.(this.coreKeyboardStub(holder), this.hostStep(holder));
    if (members !== undefined && !isPlainObject(members)) throw this.peer.cannotCross(root === 'keyboard' ? 'screen.keyboard' : root, 'members that are not a plain object');
    return members;
  }

  /** The member of one runner screen's hook that `ref` names, the hook run for that screen on its first call. */
  private resolveHook(ref: HookRef): object {
    const built = this.built;
    if (built === undefined) throw new EngineError('INVALID_STATE', 'the runner called a member before the extension was built', { retryable: false });
    const instances = this.hooks[ref.root];
    let members = instances.get(ref.key);
    if (members === undefined) {
      members = this.runHook(built.extension, ref.root, { binding: ref.key });
      if (members === undefined) throw new EngineError('ENGINE_FAILURE', `engine ${this.engine.name} has no ${ref.root} hook`, { retryable: false });
      instances.set(ref.key, members);
    }
    let member: unknown = members;
    for (const key of ref.path) member = isPlainObject(member) && Object.hasOwn(member, key) ? member[key] : undefined;
    if (typeof member !== 'function') throw new EngineError('ENGINE_FAILURE', `${ref.root}.${ref.path.join('.')} is not a member of this screen`, { retryable: false });
    return member;
  }

  /**
   * The members of `object` as the runner rebuilds them: a function by
   * reference, a nested plain object as a shape of its own, and anything
   * else, a getter included, as a sync property the state carries.
   */
  private shape(object: object, name: string, path: Set<object>): Tag {
    if (!isPlainObject(object)) throw this.peer.cannotCross(name, 'members that are not a plain object');
    if (path.has(object)) throw this.peer.cannotCross(name, 'members that contain themselves');
    path.add(object);
    const members: Record<string, Wire> = {};
    for (const key of Object.keys(object)) {
      const descriptor = Object.getOwnPropertyDescriptor(object, key)!;
      defineField(members, key, this.shapeMember(descriptor, `${name}.${key}`, path));
    }
    path.delete(object);
    return { $t: 'shape', members };
  }

  /** One member as `shape` lays it out. */
  private shapeMember(descriptor: PropertyDescriptor, member: string, path: Set<object>): Wire {
    if (descriptor.get !== undefined || descriptor.set !== undefined) return { $t: 'data' };
    if (typeof descriptor.value === 'function') return this.peer.encode(descriptor.value, member);
    if (isPlainObject(descriptor.value)) return this.shape(descriptor.value, member, path);
    return { $t: 'data' };
  }

  /**
   * The sync properties of every member object, each hook's per runner
   * screen (`''` for one whose hook has not run yet), under a revision that
   * grows with every change, or undefined when they are what the runner last got.
   */
  private changedState(): Wire | undefined {
    const built = this.built;
    if (built === undefined) return undefined;
    const { extension } = built;
    const state: Record<string, Wire> = {};
    for (const [key, members] of [['context', extension.context], ['app', extension.app], ['metadata', extension.metadata]] as const) {
      if (members !== undefined) defineField(state, key, this.snapshot(members, key, new Set()));
    }
    for (const root of ['screen', 'keyboard'] as const) {
      const template = built[root];
      if (template === undefined) continue;
      const screens: Record<string, Wire> = { '': this.snapshot(template, root, new Set()) };
      for (const [key, members] of this.hooks[root]) defineField(screens, String(key), this.snapshot(members, root, new Set()));
      defineField(state, root, screens);
    }
    const serialized = JSON.stringify(state);
    if (serialized === this.lastState) return undefined;
    this.lastState = serialized;
    this.revision += 1;
    return { rev: this.revision, roots: state };
  }

  /** The sync properties of `object` as `shape` lays them out: each a value, or the error its getter threw. */
  private snapshot(object: object, name: string, path: Set<object>): Record<string, Wire> {
    const tree: Record<string, Wire> = {};
    if (path.has(object)) return tree;
    path.add(object);
    for (const key of Object.keys(object)) {
      const descriptor = Object.getOwnPropertyDescriptor(object, key)!;
      const member = `${name}.${key}`;
      const accessor = descriptor.get !== undefined || descriptor.set !== undefined;
      if (!accessor && typeof descriptor.value === 'function') continue;
      if (!accessor && isPlainObject(descriptor.value)) {
        defineField(tree, key, { s: this.snapshot(descriptor.value, member, path) });
        continue;
      }
      try {
        const value: unknown = Reflect.get(object, key);
        if (holdsFunction(value, new Set())) throw this.peer.cannotCross(member, 'a property that holds a function');
        defineField(tree, key, { v: this.peer.encode(value, member) });
      } catch (cause) {
        defineField(tree, key, { e: this.peer.encodeThrown(cause, member) });
      }
    }
    path.delete(object);
    return tree;
  }

  /** A step by reference, a runner-own member as its place on the runner, or undefined for the shared rules. */
  private encodeHook(value: object, name: string): Tag | undefined {
    const surface = this.surfaces.get(value);
    if (surface !== undefined) return { $t: 'surface', surface: surface.surface, path: surface.path, ...bindingOf(surface.holder) };
    const record = this.steps.get(value);
    if (record === undefined) return undefined;
    const fixed = staticDescriptor(record.options);
    const { name: stepName, kind, verifies } = record.options;
    return {
      $t: 'step',
      id: this.peer.exportValue(value, typeof stepName === 'string' ? stepName : name),
      name: stepName,
      ...(kind === undefined ? {} : { kind }),
      ...(verifies === undefined ? {} : { verifies }),
      ...(fixed === undefined ? {} : { fixed: fixed as JsonValue }),
      ...bindingOf(record.holder),
    };
  }

  /** The step a call names. */
  private stepRecord(ref: Wire): StepRecord {
    const record = this.steps.get(this.peer.resolve(ref));
    if (record === undefined) throw new EngineError('ENGINE_FAILURE', `${typeof ref === 'number' ? this.peer.nameOf(ref) : 'the member'} is not a step`, { retryable: false });
    return record;
  }

  /** The step factory a hook or `extend` gets: each step it builds records on the runner binding `holder` names. */
  private hostStep(holder: Holder): EngineStepFactory {
    return <Args extends unknown[], Result>(options: EngineStepOptions<Args>, run: (call: EngineCall, ...args: Args) => Promise<Result>) => {
      const record: StepRecord = { options: options as EngineStepOptions<unknown[]>, run: run as StepRecord['run'], holder };
      const step = (...args: Args): Promise<Result> => this.stepFromHost(step, record, args) as Promise<Result>;
      this.steps.set(step, record);
      return step;
    };
  }

  /**
   * A step the engine called from its own code: the runner records it, under
   * the binding of its hook or of the call this one runs inside, and sends
   * its call back.
   */
  private async stepFromHost(step: object, record: StepRecord, args: unknown[]): Promise<unknown> {
    const binding = record.holder.binding ?? this.requireBinding(record.options.name);
    const descriptor = describe(record.options, args);
    return this.peer.send(METHOD.step, record.options.name, (encode) => ({
      step: this.peer.encode(step, record.options.name),
      descriptor: this.peer.encode(descriptor, `${record.options.name} label`),
      args: encode(args),
      binding,
    }));
  }

  /** The runner binding the current call came from, else the newest one: a background handler has no call of its own. */
  private requireBinding(member: string): number {
    const binding = this.peer.scope.getStore()?.binding ?? this.peer.latestBinding;
    if (binding === undefined) throw new EngineError('INVALID_STATE', `${member} ran on the host before the runner used the extension`, { retryable: false });
    return binding;
  }

  /** A function that calls the runner's own `surface` member at `path` and stands for it when it crosses. */
  private surfaceMember(surface: SurfaceMember['surface'], path: string, holder: Holder): (...args: unknown[]) => Promise<unknown> {
    const name = `${surface === 'core' ? 'screen.keyboard' : 'screen'}.${path}`;
    const member = async (...args: unknown[]): Promise<unknown> => {
      const binding = holder.binding ?? this.requireBinding(name);
      return this.peer.send(METHOD.surface, name, (encode) => ({ surface, path, args: encode(args), binding }));
    };
    this.surfaces.set(member, { surface, path, holder });
    return member;
  }

  /**
   * The screen `extend` and the `screen` hook get: each member calls the
   * runner's screen of the hook's binding, or of the call's for `extend`'s.
   * A locator cannot be built over it here; the engine's `screenQueries`
   * build those on the runner.
   */
  private screenStub(prefix: string, holder: Holder): ScreenScope {
    const members = new Map<string, unknown>();
    return new Proxy(Object.create(null) as ScreenScope, {
      get: (_target, key) => {
        if (typeof key !== 'string' || key === 'then') return undefined;
        let member = members.get(key);
        if (member === undefined) {
          member = key === 'keyboard' && prefix === '' ? this.screenStub('keyboard.', holder) : this.surfaceMember('screen', `${prefix}${key}`, holder);
          members.set(key, member);
        }
        return member;
      },
    });
  }

  /** The core keyboard a `keyboard` hook builds on: the runner's own, member for member. */
  private coreKeyboardStub(holder: Holder): Parameters<NonNullable<EngineExtension['keyboard']>>[0] {
    return {
      type: this.surfaceMember('core', 'type', holder) as never,
      press: this.surfaceMember('core', 'press', holder) as never,
      ...(this.handle.keyboard?.dismiss === undefined ? {} : { dismiss: this.surfaceMember('core', 'dismiss', holder) as never }),
    };
  }
}

/** The hook member a call names, checked: it comes off the wire. */
function hookRef(ref: Wire): HookRef {
  const { root, key, path } = isPlainObject(ref) ? ref : {};
  const named = Array.isArray(path) && path.every((part) => typeof part === 'string');
  if ((root === 'screen' || root === 'keyboard') && typeof key === 'number' && named) return { root, key, path };
  throw new EngineError('ENGINE_FAILURE', 'the runner named a hook member the host does not know', { retryable: false });
}

/** The binding field a tag carries when its value belongs to one runner screen. */
function bindingOf(holder: Holder): { binding?: number } {
  return holder.binding === undefined ? {} : { binding: holder.binding };
}

/** Whether a sync property's value holds a function, which a snapshot cannot carry. */
function holdsFunction(value: unknown, path: Set<object>): boolean {
  if (typeof value === 'function') return true;
  if (typeof value !== 'object' || value === null || path.has(value)) return false;
  if (!Array.isArray(value) && !isPlainObject(value)) return false;
  path.add(value);
  return Object.values(value).some((item) => holdsFunction(item, path));
}
