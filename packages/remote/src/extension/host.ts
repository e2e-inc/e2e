
import { EngineError, waitDeadline, type Engine, type EngineCall, type EngineExtension, type EngineSessionHandle, type EngineStepBudget, type EngineStepFactory, type EngineStepOptions, type JsonValue, type ScreenScope } from '@e2e-dev/core/engine';
import type { SessionChannel, SessionFiles } from '../channel.ts';
import { defineField, isPlainObject, METHOD, Peer, readCall, requiredNumber, type Tag, type Wire } from './codec.ts';
import { fileWrites, sendResult } from './files.ts';
import { orderOf, type Order } from './order.ts';
import { encodeTools } from './tools.ts';

interface Holder {
  readonly binding?: number;
}

interface StepRecord {
  readonly options: EngineStepOptions<unknown[]>;
  readonly run: (call: EngineCall, ...args: unknown[]) => Promise<unknown>;
  readonly holder: Holder;
}

interface SurfaceMember {
  readonly surface: 'core' | 'screen';
  readonly path: string;
  readonly holder: Holder;
}

type HookRoot = 'screen' | 'keyboard';

interface HookRef {
  readonly root: HookRoot;
  readonly key: number;
  readonly path: readonly string[];
}

export interface StepDescriptor {
  readonly label?: string;
  readonly timeout?: EngineStepBudget;
  readonly viewport?: { readonly width: number; readonly height: number; readonly scale: number };
}

export type CallFacts = {
  readonly timeoutMs: number;
  readonly origin: EngineCall['origin'];
  readonly screenId?: string;
  readonly deadline?: number;
};

interface Built {
  readonly extension: EngineExtension;
  readonly screen?: object;
  readonly keyboard?: object;
  readonly description: Wire;
}

function staticDescriptor(options: EngineStepOptions<unknown[]>): StepDescriptor | undefined {
  if (options.label !== undefined || options.viewport !== undefined || typeof options.timeout === 'function') return undefined;
  return options.timeout === undefined ? {} : { timeout: options.timeout };
}

function describe(options: EngineStepOptions<unknown[]>, args: unknown[]): StepDescriptor {
  const label = options.label?.(...args);
  const timeout = typeof options.timeout === 'function' ? options.timeout(...args) : options.timeout;
  let viewport: StepDescriptor['viewport'];
  try {
    viewport = options.viewport?.(...args);
  } catch {
    viewport = undefined;
  }
  return {
    ...(label === undefined ? {} : { label }),
    ...(timeout === undefined ? {} : { timeout }),
    ...(viewport === undefined ? {} : { viewport: { width: viewport.width, height: viewport.height, scale: viewport.scale } }),
  };
}

export class HostExtension {
  private readonly peer: Peer;
  private readonly order: Order;
  private readonly steps = new WeakMap<object, StepRecord>();
  private readonly surfaces = new WeakMap<object, SurfaceMember>();
  private readonly invocations = new Map<number, AbortController>();
  private readonly cancelled = new Map<number, unknown>();
  private readonly arrived = { below: 1, above: new Set<number>() };
  private readonly hooks = { screen: new Map<number, object>(), keyboard: new Map<number, object>() };
  private building: Promise<Built> | undefined;
  private built: Built | undefined;
  private lastState: string | undefined;
  private revision = 0;
  private readonly writes: ReadonlySet<string>;
  private readonly places = new WeakMap<object, Set<string>>();

  constructor(
    private readonly engine: Engine,
    private readonly handle: EngineSessionHandle,
    channel: SessionChannel,
    private readonly files: SessionFiles,
    clean?: (text: string) => string,
  ) {
    this.order = orderOf(channel);
    this.writes = fileWrites(engine);
    this.peer = new Peer({
      channel,
      unsupported: (message) => new EngineError('UNSUPPORTED_CAPABILITY', message, { retryable: false }),
      clean,
      encodeHook: (value, name) => this.encodeHook(value, name),
      replyState: () => this.changedState(),
      readsSource: true,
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

  open(signal: AbortSignal): Promise<Wire> {
    this.building ??= this.build().then((built) => (this.built = built));
    return this.peer.reply('extend()', async () => (await this.building!).description, { signal, encoded: true });
  }

  listen(channel: SessionChannel): void {
    channel.handle(METHOD.describe, async (payload, context) => {
      const { ref, args, binding } = readCall(payload, METHOD.describe);
      const incoming = this.peer.incoming(args);
      try {
        const { record } = this.stepRecord(ref);
        return await this.peer.reply(`${record.options.name} label`, () => describe(record.options, incoming.take({})), { binding, signal: context.signal });
      } finally {
        incoming.drop();
      }
    });
    channel.handle(METHOD.run, async (payload, context) => {
      const { fields, ref, args, binding, seq } = readCall(payload, METHOD.run);
      const invocation = requiredNumber(fields, 'invocation', METHOD.run);
      const call = callFacts(fields['call']);
      const controller = new AbortController();
      const forward = (): void => controller.abort(context.signal.reason);
      if (context.signal.aborted) forward();
      else context.signal.addEventListener('abort', forward, { once: true });
      this.arrive(invocation);
      if (this.cancelled.has(invocation)) {
        controller.abort(this.peer.decode(this.cancelled.get(invocation) as Wire));
        this.cancelled.delete(invocation);
      }
      let timer: NodeJS.Timeout | undefined;
      if (call.deadline !== undefined && !controller.signal.aborted) {
        const remaining = call.deadline - Date.now();
        if (remaining <= 0) {
          controller.abort(new EngineError('OPERATION_TIMEOUT', 'Remote operation timed out', { retryable: false }));
        } else if (Number.isFinite(remaining)) {
          timer = setTimeout(
            () => controller.abort(new EngineError('OPERATION_TIMEOUT', 'Remote operation timed out', { retryable: false })),
            Math.min(2147483647, Math.ceil(remaining)),
          ).unref();
        }
      }
      this.invocations.set(invocation, controller);
      const owner = this.peer.callOwner();
      const incoming = this.peer.incoming(args);
      try {
        return await this.peer.ordered(seq, controller.signal, (started) => {
          const budget = call.deadline === undefined ? call.timeoutMs : Math.max(0, Math.min(call.timeoutMs, call.deadline - Date.now()));
          if (call.deadline !== undefined && budget <= 0 && !controller.signal.aborted) {
            controller.abort(new EngineError('OPERATION_TIMEOUT', 'Remote operation timed out', { retryable: false }));
          }
          controller.signal.throwIfAborted();
          const engineCall: EngineCall = {
            signal: controller.signal,
            timeoutMs: call.timeoutMs,
            origin: call.origin,
            ...(call.screenId === undefined ? {} : { screenId: call.screenId }),
          };
          const { record, target } = this.stepRecord(ref);
          const { name } = record.options;
          const patience = waitDeadline(budget);
          const places = this.placesOf(target);
          const run = (): Promise<unknown> => {
            const taken = incoming.take({ owner });
            return sendResult(this.files, places.some((place) => this.writes.has(place)), record.run(engineCall, ...taken), controller.signal);
          };
          return this.peer.reply(`${name} result`, run, { binding, signal: controller.signal, started, owner, patience });
        });
      } finally {
        clearTimeout(timer);
        incoming.drop();
        this.invocations.delete(invocation);
        context.signal.removeEventListener('abort', forward);
      }
    });
    channel.handle(METHOD.cancel, async (payload) => {
      const { invocation, reason } = isPlainObject(payload) ? (payload as { invocation?: Wire; reason?: Wire }) : {};
      if (typeof invocation !== 'number' || reason === undefined) return null;
      const controller = this.invocations.get(invocation);
      if (controller !== undefined) controller.abort(this.peer.decode(reason));
      else if (!this.hasArrived(invocation)) this.cancelled.set(invocation, reason);
      return null;
    });
    channel.handle(METHOD.drop, async (payload) => {
      for (const key of Array.isArray(payload) ? payload : []) {
        if (typeof key !== 'number') continue;
        this.hooks.screen.delete(key);
        this.hooks.keyboard.delete(key);
      }
      return null;
    });
  }

  async flush(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const state = this.changedState();
    if (state === undefined) return;
    try {
      await this.peer.channel.request(METHOD.state, state, { signal });
    } catch {
      this.lastState = undefined;
    }
  }

  private place(target: object, name: string): void {
    const names = this.places.get(target);
    if (names === undefined) this.places.set(target, new Set([name]));
    else names.add(name);
  }

  private placesOf(target: object): readonly string[] {
    return [...(this.places.get(target) ?? [])];
  }

  private arrive(invocation: number): void {
    const { arrived } = this;
    arrived.above.add(invocation);
    while (arrived.above.delete(arrived.below)) arrived.below += 1;
  }

  private hasArrived(invocation: number): boolean {
    return invocation < this.arrived.below || this.arrived.above.has(invocation);
  }

  private async build(): Promise<Built> {
    if (this.handle.extend === undefined) throw new EngineError('UNSUPPORTED_CAPABILITY', `engine ${this.engine.name} has no extension`, { retryable: false });
    const shared: Holder = {};
    const extension: EngineExtension = this.handle.extend(this.hostStep(shared), this.screenStub('', shared));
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

  private runHook(extension: EngineExtension, root: HookRoot, holder: Holder): object | undefined {
    const members = root === 'screen'
      ? extension.screen?.(this.screenStub('', holder) as never, this.hostStep(holder))
      : extension.keyboard?.(this.coreKeyboardStub(holder), this.hostStep(holder));
    if (members !== undefined && !isPlainObject(members)) throw this.peer.cannotCross(root === 'keyboard' ? 'screen.keyboard' : root, 'members that are not a plain object');
    return members;
  }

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
    for (const key of ref.path) {
      const parent = member;
      member = isPlainObject(parent) && Object.hasOwn(parent, key) ? parent[key] : undefined;
      if (isPlainObject(parent)) this.peer.own(member, parent);
    }
    if (typeof member !== 'function') throw new EngineError('ENGINE_FAILURE', `${ref.root}.${ref.path.join('.')} is not a member of this screen`, { retryable: false });
    this.place(member, [ref.root === 'keyboard' ? 'screen.keyboard' : ref.root, ...ref.path].join('.'));
    return member;
  }

  private shape(object: object, name: string, path: Set<object>): Tag {
    if (!isPlainObject(object)) throw this.peer.cannotCross(name, 'members that are not a plain object');
    if (path.has(object)) throw this.peer.cannotCross(name, 'members that contain themselves');
    path.add(object);
    const members: Record<string, Wire> = {};
    for (const key of Object.keys(object)) {
      const descriptor = Object.getOwnPropertyDescriptor(object, key)!;
      defineField(members, key, this.shapeMember(descriptor, `${name}.${key}`, path, object));
    }
    path.delete(object);
    const held = Object.getOwnPropertySymbols(object).map((symbol) => Symbol.keyFor(symbol)).filter((key) => key !== undefined);
    return { $t: 'shape', members, ...(held.length === 0 ? {} : { held }) };
  }

  private shapeMember(descriptor: PropertyDescriptor, member: string, path: Set<object>, owner: object): Wire {
    if (descriptor.get !== undefined || descriptor.set !== undefined) return { $t: 'data' };
    const value: unknown = descriptor.value;
    if (typeof value === 'function') {
      this.place(value, member);
      return this.peer.encode(value, member, owner);
    }
    if (isPlainObject(descriptor.value)) return this.shape(descriptor.value, member, path);
    return { $t: 'data' };
  }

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

  private encodeHook(value: object, name: string): Tag | undefined {
    const surface = this.surfaces.get(value);
    if (surface !== undefined) return { $t: 'surface', surface: surface.surface, path: surface.path, ...bindingOf(surface.holder) };
    const record = this.steps.get(value);
    if (record === undefined) return undefined;
    this.place(value, name);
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

  private stepRecord(ref: Wire): { readonly record: StepRecord; readonly target: object } {
    const target = this.peer.resolve(ref);
    const record = this.steps.get(target);
    if (record === undefined) throw new EngineError('ENGINE_FAILURE', `${typeof ref === 'number' ? this.peer.nameOf(ref) : 'the member'} is not a step`, { retryable: false });
    return { record, target };
  }

  private hostStep(holder: Holder): EngineStepFactory {
    return <Args extends unknown[], Result>(options: EngineStepOptions<Args>, run: (call: EngineCall, ...args: Args) => Promise<Result>) => {
      const record: StepRecord = { options: options as EngineStepOptions<unknown[]>, run: run as StepRecord['run'], holder };
      const step = (...args: Args): Promise<Result> => this.stepFromHost(step, record, args) as Promise<Result>;
      this.steps.set(step, record);
      return step;
    };
  }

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

  private requireBinding(member: string): number {
    const binding = this.peer.scope.getStore()?.binding ?? this.peer.latestBinding;
    if (binding === undefined) throw new EngineError('INVALID_STATE', `${member} ran on the host before the runner used the extension`, { retryable: false });
    return binding;
  }

  private surfaceMember(surface: SurfaceMember['surface'], path: string, holder: Holder): (...args: unknown[]) => Promise<unknown> {
    const name = `${surface === 'core' ? 'screen.keyboard' : 'screen'}.${path}`;
    const member = async (...args: unknown[]): Promise<unknown> => {
      const binding = holder.binding ?? this.requireBinding(name);
      return this.peer.send(METHOD.surface, name, (encode) => ({ surface, path, args: encode(args), binding }));
    };
    this.surfaces.set(member, { surface, path, holder });
    return member;
  }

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

  private coreKeyboardStub(holder: Holder): Parameters<NonNullable<EngineExtension['keyboard']>>[0] {
    return {
      type: this.surfaceMember('core', 'type', holder) as never,
      press: this.surfaceMember('core', 'press', holder) as never,
      ...(this.handle.keyboard?.dismiss === undefined ? {} : { dismiss: this.surfaceMember('core', 'dismiss', holder) as never }),
    };
  }
}

function callFacts(wire: Wire | undefined): CallFacts {
  const { timeoutMs, origin, screenId, deadline } = isPlainObject(wire) ? wire : {};
  const validScreen = screenId === undefined || typeof screenId === 'string';
  const validDeadline = deadline === undefined || (typeof deadline === 'number' && Number.isFinite(deadline));
  if (typeof timeoutMs !== 'number' || typeof origin !== 'string' || !validScreen || !validDeadline) {
    throw new EngineError('ENGINE_FAILURE', `the remote extension sent a malformed ${METHOD.run} request: call is not the facts of a call`, { retryable: false });
  }
  return {
    timeoutMs,
    origin: origin as CallFacts['origin'],
    ...(screenId === undefined ? {} : { screenId }),
    ...(deadline === undefined ? {} : { deadline }),
  };
}

function hookRef(ref: Wire): HookRef {
  const { root, key, path } = isPlainObject(ref) ? ref : {};
  const named = Array.isArray(path) && path.every((part) => typeof part === 'string');
  if ((root === 'screen' || root === 'keyboard') && typeof key === 'number' && named) return { root, key, path };
  throw new EngineError('ENGINE_FAILURE', 'the runner named a hook member the host does not know', { retryable: false });
}

function bindingOf(holder: Holder): { binding?: number } {
  return holder.binding === undefined ? {} : { binding: holder.binding };
}

function holdsFunction(value: unknown, path: Set<object>): boolean {
  if (typeof value === 'function') return true;
  if (typeof value !== 'object' || value === null || path.has(value)) return false;
  if (!Array.isArray(value) && !isPlainObject(value)) return false;
  path.add(value);
  return Object.values(value).some((item) => holdsFunction(item, path));
}
