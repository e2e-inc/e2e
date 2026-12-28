
import { ConfigurationError, EngineError, isSecret, type Engine, type EngineCall, type EngineSessionHandle, type EngineStepFactory, type EngineStepOptions, type ScreenScope } from '@e2e-dev/core/engine';
import type { SessionChannel, SessionFiles } from '../channel.ts';
import { isUnsafeKey, wireText } from '../wire.ts';
import { defineField, METHOD, Peer, readCall, requiredNumber, trailName, type DecodeContext, type Tag, type Wire } from './codec.ts';
import { fileReads, sendArgs, type FileRead, type SentArgs } from './files.ts';
import type { CallFacts, StepDescriptor } from './host.ts';
import { numberingOf, type Numbering, type Ticket } from './order.ts';
import { decodeTools } from './tools.ts';

const LOCATOR_BRAND = Symbol.for('e2e.locator');

interface Binding {
  readonly id: number;
  readonly step: EngineStepFactory;
  readonly screen?: object;
  readonly core?: object;
  readonly hook?: 'screen' | 'keyboard';
}

interface StepInfo {
  readonly id: number;
  readonly name: string;
  readonly kind?: 'resource' | 'assertion';
  readonly verifies?: boolean;
  readonly fixed?: StepDescriptor;
}

type Template =
  | { readonly kind: 'shape'; readonly members: Readonly<Record<string, Template>>; readonly held: readonly string[] }
  | { readonly kind: 'data' }
  | { readonly kind: 'step'; readonly info: StepInfo; readonly proxy: object }
  | { readonly kind: 'fn'; readonly id: number; readonly name: string; readonly proxy: object }
  | { readonly kind: 'surface'; readonly surface: 'core' | 'screen'; readonly path: string };

interface Place {
  readonly root: (typeof ROOTS)[number];
  readonly path: readonly string[];
  readonly hook?: number;
}

type StateNode = { readonly v: Wire } | { readonly e: Wire } | { readonly s: StateTree };
type StateTree = { readonly [key: string]: StateNode };

interface State {
  readonly rev: number;
  readonly roots: { readonly [root: string]: StateTree | { readonly [binding: string]: StateTree } };
}

const ROOTS = ['context', 'app', 'metadata', 'screen', 'keyboard'] as const;

function stepOptions(info: StepInfo, descriptor: StepDescriptor): EngineStepOptions<unknown[]> {
  const { label, timeout, viewport } = descriptor;
  return {
    name: info.name,
    ...(info.kind === undefined ? {} : { kind: info.kind }),
    ...(info.verifies === undefined ? {} : { verifies: info.verifies }),
    ...(label === undefined ? {} : { label: () => label }),
    ...(timeout === undefined ? {} : { timeout }),
    ...(viewport === undefined ? {} : { viewport: () => viewport }),
  };
}

function placeName(place: Place): string {
  return [place.root === 'keyboard' ? 'screen.keyboard' : place.root, ...place.path].join('.');
}

function own<T>(object: { readonly [key: string]: T } | undefined, key: string): T | undefined {
  return object !== undefined && Object.hasOwn(object, key) ? object[key] : undefined;
}

export class RunnerExtension {
  private readonly peer: Peer;
  private readonly stepInfos = new WeakMap<object, StepInfo>();
  private readonly bindings = new Map<number, WeakRef<Binding>>();
  private readonly bindingFinalizer = new FinalizationRegistry<{ readonly id: number; readonly hook: boolean }>(({ id, hook }) => {
    this.bindings.delete(id);
    if (hook) this.notify(METHOD.drop, id);
  });
  private latest: Binding | undefined;
  private nextBinding = 1;
  private nextInvocation = 1;
  private readonly numbering: Numbering;
  private state: State = { rev: 0, roots: {} };
  private readonly reads: ReadonlyMap<string, FileRead>;

  constructor(
    private readonly engine: Engine,
    channel: SessionChannel,
    private readonly files: SessionFiles,
    private readonly projectRoot: string,
    clean?: (text: string) => string,
  ) {
    this.reads = fileReads(engine);
    this.peer = new Peer({
      channel,
      unsupported: (message) => new EngineError('UNSUPPORTED_CAPABILITY', message, { retryable: false }),
      clean,
      encodeHook: (value, name) => this.encodeHook(value, name),
      decodeHook: (tag, context) => this.decodeHook(tag, context),
      prepareInvoke: (place, args, signal) => sendArgs(this.files, this.projectRoot, this.reads, place, args, signal),
      ticket: () => this.ticket(),
      sendsSource: true,
      onState: (state) => this.applyState(state),
    });
    this.numbering = numberingOf(channel);
    this.numbering.nested = () => this.peer.scope.getStore() !== undefined;
    channel.closed.addEventListener('abort', () => this.bindings.clear(), { once: true });
    channel.handle(METHOD.step, async (payload, context) => {
      const { fields, args } = readCall(payload, METHOD.step);
      const binding = requiredNumber(fields, 'binding', METHOD.step);
      const { step = null, descriptor = null } = fields;
      const incoming = this.peer.incoming([step, ...args]);
      try {
        const bound = this.binding(binding);
        const [proxy, ...decoded] = incoming.take({ binding: bound.id }) as [object, ...unknown[]];
        const info = this.stepInfos.get(proxy);
        if (info === undefined) throw new EngineError('ENGINE_FAILURE', 'the host asked to record something that is not a step', { retryable: false });
        return await this.peer.holding([proxy], () => this.peer.reply(`${info.name} result`, () => {
          return bound.step(stepOptions(info, this.peer.decode(descriptor) as StepDescriptor), (call, ...rest) => this.run(info.id, info.name, rest, call, bound, undefined, undefined))(...decoded);
        }, { binding: bound.id, signal: context.signal }));
      } finally {
        incoming.drop();
      }
    });
    channel.handle(METHOD.state, async (payload) => {
      this.applyState(payload);
      return null;
    });
    channel.handle(METHOD.surface, async (payload, context) => {
      const { fields, args } = readCall(payload, METHOD.surface);
      const binding = requiredNumber(fields, 'binding', METHOD.surface);
      const surface = fields['surface'] === 'core' ? 'core' : 'screen';
      const path = wireText(fields['path']);
      const incoming = this.peer.incoming(args);
      try {
        const bound = this.binding(binding);
        return await this.peer.reply(`${path} result`, () => {
          const member = this.surfaceMember(bound, surface, path);
          return member(...incoming.take({ binding: bound.id }));
        }, { binding: bound.id, signal: context.signal });
      } finally {
        incoming.drop();
      }
    });
  }

  async open(reply: Wire | undefined): Promise<EngineSessionHandle['extend']> {
    if (reply === undefined) return undefined;
    const { value, error, state } = reply as { value?: Wire; error?: Wire; state?: Wire };
    if (state !== undefined) this.applyState(state);
    if (error !== undefined) {
      const failure = this.peer.decode(error);
      return () => {
        throw failure;
      };
    }
    const description = value as Readonly<Record<string, Wire>>;
    const templates: Partial<Record<(typeof ROOTS)[number], Template>> = {};
    for (const root of ROOTS) {
      const shape = own(description, root);
      if (shape !== undefined) templates[root] = this.template(shape);
    }
    const toolsWire = own(description, 'agentTools');
    const tools = toolsWire === undefined ? undefined : await decodeTools(this.peer, toolsWire);
    return (step, screen) => {
      const binding = this.bind({ step, screen });
      const extension: Record<string, unknown> = {};
      for (const root of ['context', 'app', 'metadata'] as const) {
        const template = templates[root];
        if (template !== undefined) extension[root] = this.build(template, { root, path: [] }, binding);
      }
      const screenTemplate = templates.screen;
      if (screenTemplate !== undefined) {
        extension['screen'] = (ownScreen: ScreenScope, screenStep: EngineStepFactory) => {
          const bound = this.bind({ step: screenStep, screen: ownScreen, hook: 'screen' });
          const members = this.build(screenTemplate, { root: 'screen', path: [], hook: bound.id }, bound);
          const queries = this.engine.screenQueries?.(ownScreen);
          if (queries !== undefined) {
            for (const key of Reflect.ownKeys(queries)) Object.defineProperty(members, key, Object.getOwnPropertyDescriptor(queries, key)!);
          }
          return members;
        };
      }
      const keyboardTemplate = templates.keyboard;
      if (keyboardTemplate !== undefined) {
        extension['keyboard'] = (core: object, screenStep: EngineStepFactory) => {
          const bound = this.bind({ step: screenStep, core, hook: 'keyboard' });
          return this.build(keyboardTemplate, { root: 'keyboard', path: [], hook: bound.id }, bound);
        };
      }
      if (tools !== undefined) extension['agentTools'] = tools;
      return extension;
    };
  }

  private bind(parts: Omit<Binding, 'id'>): Binding {
    const binding: Binding = { id: this.nextBinding++, ...parts };
    this.bindings.set(binding.id, new WeakRef(binding));
    this.bindingFinalizer.register(binding, { id: binding.id, hook: binding.hook !== undefined });
    this.latest = binding;
    return binding;
  }

  private binding(id: number | undefined): Binding {
    if (id === undefined) {
      if (this.latest === undefined) throw new EngineError('INVALID_STATE', 'the host called back before the runner used the extension', { retryable: false });
      return this.latest;
    }
    const binding = this.bindings.get(id)?.deref();
    if (binding === undefined) throw new EngineError('INVALID_STATE', 'the host called back for a screen the test no longer holds', { retryable: false });
    return binding;
  }

  private ticket(): Ticket | undefined {
    return this.numbering.ticket();
  }

  private notify(method: string, value: number): void {
    if (this.peer.channel.closed.aborted) return;
    this.peer.channel.request(method, [value]).catch(() => undefined);
  }

  private applyState(state: Wire): void {
    const { rev, roots } = (typeof state === 'object' && state !== null && !Array.isArray(state) ? state : {}) as { rev?: unknown; roots?: State['roots'] };
    if (typeof rev === 'number' && typeof roots === 'object' && roots !== null && rev > this.state.rev) this.state = { rev, roots };
  }

  private template(wire: Wire): Template {
    const tag = wire as Tag;
    switch (tag.$t) {
      case 'shape': {
        const members: Record<string, Template> = {};
        for (const [key, member] of Object.entries(tag['members'] as Record<string, Wire>)) {
          if (!isUnsafeKey(key)) defineField(members, key, this.template(member));
        }
        const held = Array.isArray(tag['held']) ? tag['held'].filter((key) => typeof key === 'string') : [];
        return { kind: 'shape', members, held };
      }
      case 'data':
        return { kind: 'data' };
      case 'surface':
        return { kind: 'surface', surface: tag['surface'] as 'core' | 'screen', path: wireText(tag['path']) };
      case 'step': {
        const proxy = this.peer.decode(tag) as object;
        return { kind: 'step', info: this.stepInfos.get(proxy)!, proxy };
      }
      default: {
        const proxy = this.peer.decode(tag) as object;
        return { kind: 'fn', id: Number(tag['id']), name: wireText(tag['name']), proxy };
      }
    }
  }

  private build(template: Template, place: Place, binding: Binding): object {
    if (template.kind !== 'shape') throw new EngineError('ENGINE_FAILURE', `${[place.root, ...place.path].join('.')} is not an object of members`, { retryable: false });
    const members: Record<string, unknown> = {};
    for (const [key, member] of Object.entries(template.members)) {
      const at: Place = { ...place, path: [...place.path, key] };
      if (member.kind === 'data') {
        Object.defineProperty(members, key, { get: () => this.read(at), enumerable: true, configurable: true });
        continue;
      }
      defineField(members, key, this.member(member, at, binding));
    }
    for (const key of template.held) {
      Object.defineProperty(members, Symbol.for(key), {
        get: () => {
          throw new EngineError('UNSUPPORTED_CAPABILITY', `${placeName(place)} holds ${key}, a live value of the engine that stays on the host, so a remote target cannot read it`, { retryable: false });
        },
        configurable: true,
      });
    }
    return members;
  }

  private member(template: Template, place: Place, binding: Binding): unknown {
    const ref = (id: number): Wire => place.hook === undefined ? id : { root: place.root, key: place.hook, path: [...place.path] };
    const reached = placeName(place);
    switch (template.kind) {
      case 'shape':
        return this.build(template, place, binding);
      case 'step': {
        const { info } = template;
        const target = ref(info.id);
        return (...args: unknown[]) => this.callStep(binding, info, target, args, reached);
      }
      case 'fn': {
        const { name } = template;
        const target = ref(template.id);
        return (...args: unknown[]) => this.peer.invoke(target, name, args, binding.id, undefined, reached);
      }
      case 'surface':
        return this.surfaceMember(binding, template.surface, template.path);
      case 'data':
        return this.read(place);
    }
  }

  private surfaceMember(binding: Binding, surface: 'core' | 'screen', path: string): (...args: unknown[]) => unknown {
    let owner: unknown = surface === 'core' ? binding.core : binding.screen;
    const keys = path.split('.');
    const builtin = keys.some((key) => key in Object.prototype || key in Function.prototype);
    const last = keys.pop()!;
    for (const key of keys) owner = (owner as Record<string, unknown> | undefined)?.[key];
    const member = builtin ? undefined : (owner as Record<string, unknown> | undefined)?.[last];
    if (typeof member !== 'function') {
      return () => Promise.reject(new EngineError('UNSUPPORTED_CAPABILITY', `${surface === 'core' ? 'screen.keyboard' : 'screen'}.${path} is not available here`, { retryable: false }));
    }
    return (...args: unknown[]) => Reflect.apply(member, owner, args) as unknown;
  }

  private read(place: Place): unknown {
    const root = own(this.state.roots, place.root);
    const screens = root as { readonly [binding: string]: StateTree } | undefined;
    let tree: StateTree | undefined = place.hook === undefined ? (root as StateTree | undefined) : (own(screens, String(place.hook)) ?? own(screens, ''));
    let node: StateNode | undefined;
    for (const key of place.path) {
      node = own(tree, key);
      tree = node !== undefined && 's' in node ? node.s : undefined;
    }
    if (node === undefined) return undefined;
    if ('e' in node) throw this.peer.decode(node.e);
    if ('v' in node) return this.peer.decode(node.v);
    return undefined;
  }

  private async callStep(binding: Binding, info: StepInfo, ref: Wire, args: unknown[], reached: string | undefined): Promise<unknown> {
    const reserved = this.ticket();
    try {
      let descriptor = info.fixed;
      if (descriptor === undefined) {
        descriptor = (await this.peer.send(METHOD.describe, reached ?? info.name, (encode) => ({ ref, args: encode(args), binding: binding.id }), { context: { binding: binding.id }, placed: reached !== undefined })) as StepDescriptor;
      }
      if (reserved !== undefined) this.numbering.park(reserved);
      return await binding.step(stepOptions(info, descriptor), (call, ...rest) => this.run(ref, info.name, rest, call, binding, this.numbering.claim(reserved), reached))(...args);
    } finally {
      if (reserved?.fresh === true) reserved.close();
    }
  }

  private async run(ref: Wire, name: string, args: unknown[], call: EngineCall, binding: Binding, ticket: Ticket | undefined, reached: string | undefined): Promise<unknown> {
    let prepared: SentArgs | undefined;
    try {
      call.signal.throwIfAborted();
      const pending = reached === undefined ? undefined : sendArgs(this.files, this.projectRoot, this.reads, reached, args, call.signal);
      if (pending !== undefined) prepared = await pending;
      const sent = prepared?.args ?? args;
      call.signal.throwIfAborted();
      const invocation = this.nextInvocation++;
      const controller = new AbortController();
      const onAbort = (): void => {
        const reason: unknown = call.signal.reason;
        if (!this.peer.channel.closed.aborted) {
          void this.peer.channel
            .request(METHOD.cancel, { invocation, reason: this.peer.encodeThrown(reason) })
            .catch(() => undefined);
        }
        controller.abort(reason);
      };
      call.signal.addEventListener('abort', onAbort, { once: true });
      const deadline = this.peer.channel.deadline?.(call.timeoutMs);
      const facts: CallFacts = {
        timeoutMs: call.timeoutMs,
        origin: call.origin,
        ...(call.screenId === undefined ? {} : { screenId: call.screenId }),
        ...(deadline === undefined ? {} : { deadline }),
      };
      try {
        return await this.peer.send(METHOD.run, reached ?? name, (encode) => {
          call.signal.throwIfAborted();
          const encoded = encode(sent);
          return { ref, args: encoded, call: { ...facts }, binding: binding.id, invocation };
        }, { signal: controller.signal, ticket, context: { binding: binding.id, at: reached === undefined ? undefined : `${reached} result` }, placed: reached !== undefined });
      } finally {
        call.signal.removeEventListener('abort', onAbort);
      }
    } catch (cause) {
      throw prepared === undefined ? cause : prepared.restore(cause);
    } finally {
      ticket?.close();
    }
  }

  private encodeHook(value: object, name: string): Tag | undefined {
    if (isSecret(value)) throw new ConfigurationError('POLICY_DENIED', `${name}: a secret cannot be sent to a remote host`);
    if ((value as Record<symbol, unknown>)[LOCATOR_BRAND] === true) return this.peer.encodeOpaque(value, name, 'locator');
    return undefined;
  }

  private decodeHook(tag: Tag, context: DecodeContext): unknown {
    const named = typeof tag['binding'] === 'number' ? tag['binding'] : context.binding;
    if (tag.$t === 'surface') return this.surfaceMember(this.binding(named), tag['surface'] as 'core' | 'screen', wireText(tag['path']));
    if (tag.$t !== 'step') return undefined;
    const info: StepInfo = {
      id: Number(tag['id']),
      name: wireText(tag['name']),
      ...(tag['kind'] === undefined ? {} : { kind: tag['kind'] as 'resource' | 'assertion' }),
      ...(tag['verifies'] === undefined ? {} : { verifies: tag['verifies'] === true }),
      ...(tag['fixed'] === undefined ? {} : { fixed: tag['fixed'] as StepDescriptor }),
    };
    const bound = named === undefined ? undefined : this.binding(named);
    const reached = context.at === undefined ? undefined : trailName(context.at);
    return this.peer.importValue(info.id, () => {
      const step = (...args: unknown[]): Promise<unknown> => this.peer.holding([step], () => this.callStep(bound ?? this.binding(undefined), info, info.id, args, reached));
      this.stepInfos.set(step, info);
      return step;
    }, `${String(info.id)}@${bound === undefined ? '' : String(bound.id)}${reached === undefined ? '' : `@${reached}`}`);
  }
}
