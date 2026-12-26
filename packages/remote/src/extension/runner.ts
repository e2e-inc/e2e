/**
 * The runner half of the extension proxy: rebuilds what the hosted engine's
 * `extend()` returned from its description, bound to the step factory and
 * screen core hands each `extend` and hook call (a binding). A step records
 * here, through the binding's real factory, with the label, budget, and
 * viewport the host's options give its arguments; its `EngineCall` goes to
 * the host's `run`. Each call the test makes takes its place in line when
 * the test makes it (`Ticket`), so the host starts calls in that order.
 * Sync properties read the newest state the host sent. Sync locator builders
 * run here, through the engine's own `screenQueries`.
 */

import { ConfigurationError, EngineError, isSecret, type Engine, type EngineCall, type EngineExtension, type EngineSessionHandle, type EngineStepFactory, type EngineStepOptions, type ScreenScope } from '@e2e-dev/core/engine';
import type { SessionChannel, SessionFiles } from '../channel.ts';
import { isUnsafeKey } from '../wire.ts';
import { defineField, METHOD, Peer, trailName, type DecodeContext, type Tag, type Wire } from './codec.ts';
import { fileMembers, sendArgs, type SentArgs } from './files.ts';
import type { CallFacts, StepDescriptor } from './host.ts';
import { numberingOf, type Numbering, type Ticket } from './order.ts';
import { decodeTools } from './tools.ts';

/** A locator core made, by the brand every copy of core sets on one. */
const LOCATOR_BRAND = Symbol.for('e2e.locator');

/** The step factory and the runner's own members one `extend` or hook call was given. */
interface Binding {
  readonly id: number;
  readonly step: EngineStepFactory;
  readonly screen?: object;
  readonly core?: object;
  /** The hook this binding ran, whose members the host builds for it alone. */
  readonly hook?: 'screen' | 'keyboard';
}

/** One step the host's engine built, as its description gives it. */
interface StepInfo {
  readonly id: number;
  readonly name: string;
  readonly kind?: 'resource' | 'assertion';
  readonly verifies?: boolean;
  /** The descriptor when no option reads the arguments, so a call needs no `describe`. */
  readonly fixed?: StepDescriptor;
}

/** A member of the description, before a binding gives it a step factory. */
type Template =
  | { readonly kind: 'shape'; readonly members: Readonly<Record<string, Template>> }
  | { readonly kind: 'data' }
  | { readonly kind: 'step'; readonly info: StepInfo; readonly proxy: object }
  | { readonly kind: 'fn'; readonly id: number; readonly name: string; readonly proxy: object }
  | { readonly kind: 'surface'; readonly surface: 'core' | 'screen'; readonly path: string };

/** Where a member sits: its root, the path below it, and for a hook's member, the binding the host builds the hook for. */
interface Place {
  readonly root: (typeof ROOTS)[number];
  readonly path: readonly string[];
  readonly hook?: number;
}

/** One state node: a value, the error its getter threw, or a nested object's properties. */
type StateNode = { readonly v: Wire } | { readonly e: Wire } | { readonly s: StateTree };
type StateTree = { readonly [key: string]: StateNode };

/** The state a reply carries: a revision, and each root's tree (a hook root's per binding, `''` before its hook ran). */
interface State {
  readonly rev: number;
  readonly roots: { readonly [root: string]: StateTree | { readonly [binding: string]: StateTree } };
}

const ROOTS = ['context', 'app', 'metadata', 'screen', 'keyboard'] as const;

/** The step options a descriptor gives the runner's factory, as the host's engine wrote them. */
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

/** The member at `place` as the runner names it, from the keys the test reads to reach it: `context.addInitScript`. */
function placeName(place: Place): string {
  return [place.root === 'keyboard' ? 'screen.keyboard' : place.root, ...place.path].join('.');
}

/** `object[key]` when it is an own property, so a key such as `__proto__` never reads a prototype. */
function own<T>(object: { readonly [key: string]: T } | undefined, key: string): T | undefined {
  return object !== undefined && Object.hasOwn(object, key) ? object[key] : undefined;
}

/** Rebuilds one session's extension on the runner. */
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
  /** The members whose first argument names a file to send to the host, as the runner's own engine lists them. */
  private readonly reads: ReadonlySet<string>;

  constructor(
    private readonly engine: Engine,
    channel: SessionChannel,
    private readonly files: SessionFiles,
    private readonly projectRoot: string,
  ) {
    this.reads = fileMembers(engine, 'reads');
    this.peer = new Peer({
      channel,
      unsupported: (message) => new EngineError('UNSUPPORTED_CAPABILITY', message, { retryable: false }),
      encodeHook: (value, name) => this.encodeHook(value, name),
      decodeHook: (tag, context) => this.decodeHook(tag, context),
      prepareInvoke: (place, args, signal) => sendArgs(this.files, this.projectRoot, this.reads, place, args, signal),
      ticket: () => this.ticket(),
      onState: (state) => this.applyState(state),
    });
    this.numbering = numberingOf(channel);
    this.numbering.nested = () => this.peer.scope.getStore() !== undefined;
    channel.closed.addEventListener('abort', () => this.bindings.clear(), { once: true });
    channel.handle(METHOD.step, async (payload, context) => {
      const { step, descriptor, args, binding } = payload as { step: Wire; descriptor: Wire; args: Wire[]; binding: number };
      const incoming = this.peer.incoming([step, ...args]);
      try {
        const bound = this.binding(binding);
        const [proxy, ...decoded] = incoming.take({ binding: bound.id }) as [object, ...unknown[]];
        const info = this.stepInfos.get(proxy);
        if (info === undefined) throw new EngineError('ENGINE_FAILURE', 'the host asked to record something that is not a step', { retryable: false });
        // Held while the step runs: its `run` names the host's step by id, and a release must not overtake it.
        return await this.peer.holding([proxy], () => this.peer.reply(`${info.name} result`, () => {
          // The host's engine called it, so a file it names is on the host already: the call has no place of the runner's.
          return bound.step(stepOptions(info, this.peer.decode(descriptor) as StepDescriptor), (call, ...rest) => this.run(info.id, info.name, rest, call, bound, undefined, undefined))(...decoded);
        }, { binding: bound.id, signal: context.signal }));
      } finally {
        incoming.drop();
      }
    });
    channel.handle(METHOD.surface, async (payload, context) => {
      const { surface, path, args, binding } = payload as { surface: 'core' | 'screen'; path: string; args: Wire[]; binding: number };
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

  /** Rebuilds the extension the host described in `reply` and resolves to the `extend` of the remote handle, or undefined when the host has none. */
  async open(reply: Wire | undefined): Promise<EngineSessionHandle['extend']> {
    if (reply === undefined) return undefined;
    const { value, error, state } = reply as { value?: Wire; error?: Wire; state?: Wire };
    if (state !== undefined) this.applyState(state);
    if (error !== undefined) {
      // As locally, an `extend` that throws throws where core calls it, not where the session opens.
      const failure = this.peer.decode(error);
      return () => {
        throw failure;
      };
    }
    const description = value as Readonly<Record<string, Wire>>;
    const templates: Partial<Record<(typeof ROOTS)[number], Template>> = {};
    for (const root of ROOTS) {
      const shape = own(description, root);
      if (shape !== undefined) templates[root] = this.template(shape as Tag);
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
          // The engine's own sync builders, where the test runs: a locator never waits for the host.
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
      return extension as EngineExtension;
    };
  }

  /** Records a new binding; the host names it in what it sends back for this call. */
  private bind(parts: Omit<Binding, 'id'>): Binding {
    const binding: Binding = { id: this.nextBinding++, ...parts };
    this.bindings.set(binding.id, new WeakRef(binding));
    this.bindingFinalizer.register(binding, { id: binding.id, hook: binding.hook !== undefined });
    this.latest = binding;
    return binding;
  }

  /** The binding `id` names, else the newest; one that was let go of fails rather than act on another screen. */
  private binding(id: number | undefined): Binding {
    if (id === undefined) {
      if (this.latest === undefined) throw new EngineError('INVALID_STATE', 'the host called back before the runner used the extension', { retryable: false });
      return this.latest;
    }
    const binding = this.bindings.get(id)?.deref();
    if (binding === undefined) throw new EngineError('INVALID_STATE', 'the host called back for a screen the test no longer holds', { retryable: false });
    return binding;
  }

  /** The place in line of a call the test makes; none for one made inside a call the host made back (a route handler). */
  private ticket(): Ticket | undefined {
    return this.numbering.ticket();
  }

  /** Tells the host one fact that needs no answer, such as a call it should not wait for. */
  private notify(method: string, value: number): void {
    if (this.peer.channel.closed.aborted) return;
    // One that cannot be sent is moot: the session is closing, and closing drops everything it names.
    this.peer.channel.request(method, [value]).catch(() => undefined);
  }

  /** Takes the state a reply carried unless a newer one already arrived: replies may arrive in any order. */
  private applyState(state: Wire): void {
    const { rev, roots } = state as { rev?: unknown; roots?: State['roots'] };
    if (typeof rev === 'number' && roots !== undefined && rev > this.state.rev) this.state = { rev, roots };
  }

  /** A member of the description as a template. */
  private template(wire: Wire): Template {
    const tag = wire as Tag;
    switch (tag.$t) {
      case 'shape': {
        const members: Record<string, Template> = {};
        for (const [key, member] of Object.entries(tag['members'] as Record<string, Wire>)) {
          if (!isUnsafeKey(key)) defineField(members, key, this.template(member));
        }
        return { kind: 'shape', members };
      }
      case 'data':
        return { kind: 'data' };
      case 'surface':
        return { kind: 'surface', surface: tag['surface'] as 'core' | 'screen', path: String(tag['path']) };
      case 'step': {
        const proxy = this.peer.decode(tag) as object;
        return { kind: 'step', info: this.stepInfos.get(proxy)!, proxy };
      }
      default: {
        const proxy = this.peer.decode(tag) as object;
        return { kind: 'fn', id: Number(tag['id']), name: String(tag['name']), proxy };
      }
    }
  }

  /** The members `template` describes, bound to `binding`; a sync property reads the newest state at its place. */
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
    return members;
  }

  /** One member of `binding`: a step, a plain call to the host, a nested object, or one of the runner's own. */
  private member(template: Template, place: Place, binding: Binding): unknown {
    const ref = (id: number): Wire => place.hook === undefined ? id : { root: place.root, key: place.hook, path: [...place.path] };
    // Where the test reaches the member, whatever the host named it.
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

  /** The runner's own member `path` of `surface` that the host's engine handed back. */
  private surfaceMember(binding: Binding, surface: 'core' | 'screen', path: string): (...args: unknown[]) => unknown {
    let owner: unknown = surface === 'core' ? binding.core : binding.screen;
    const keys = path.split('.');
    // The host names the path. `constructor.constructor` would hand it `Function`, and with it this process.
    const builtin = keys.some((key) => key in Object.prototype || key in Function.prototype);
    const last = keys.pop()!;
    for (const key of keys) owner = (owner as Record<string, unknown> | undefined)?.[key];
    const member = builtin ? undefined : (owner as Record<string, unknown> | undefined)?.[last];
    if (typeof member !== 'function') {
      return () => Promise.reject(new EngineError('UNSUPPORTED_CAPABILITY', `${surface === 'core' ? 'screen.keyboard' : 'screen'}.${path} is not available here`, { retryable: false }));
    }
    return (...args: unknown[]) => Reflect.apply(member, owner, args) as unknown;
  }

  /** The newest value of the sync property at `place`; a hook's before its first call reads what a fresh hook has. */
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

  /**
   * One call of a step the test made: its place in line first, then the
   * host's description when its options read the arguments, then the step
   * through the binding's factory. A call that never reaches the host's
   * `run` gives its place up. `reached` is the step as the runner names it,
   * from what the test called.
   */
  private async callStep(binding: Binding, info: StepInfo, ref: Wire, args: unknown[], reached: string | undefined): Promise<unknown> {
    const ticket = this.ticket();
    try {
      let descriptor = info.fixed;
      if (descriptor === undefined) {
        descriptor = (await this.peer.send(METHOD.describe, reached ?? info.name, (encode) => ({ ref, args: encode(args), binding: binding.id }), { context: { binding: binding.id }, placed: reached !== undefined })) as StepDescriptor;
      }
      return await binding.step(stepOptions(info, descriptor), (call, ...rest) => this.run(ref, info.name, rest, call, binding, ticket, reached))(...args);
    } finally {
      // A body still running (core's timeout let the step go) gives the place up itself.
      if (ticket?.fresh === true) ticket.close();
    }
  }

  /**
   * The body of a step the runner recorded: the host runs the engine's code
   * with this call's budget, screen, and origin. A call aborted before it is
   * sent never reaches the host. When it aborts later, the host hears why (a
   * timeout or a cancellation) before the request drops. With `reached`, the
   * step as the runner names it from what the test called, a file the call
   * names crosses to the host first, inside the call's budget.
   */
  private async run(ref: Wire, name: string, args: unknown[], call: EngineCall, binding: Binding, ticket: Ticket | undefined, reached: string | undefined): Promise<unknown> {
    let prepared: SentArgs | undefined;
    try {
      call.signal.throwIfAborted();
      const pending = reached === undefined ? undefined : sendArgs(this.files, this.projectRoot, this.reads, reached, args, call.signal);
      if (pending !== undefined) prepared = await pending;
      const sent = prepared?.args ?? args;
      let invocation = 0;
      const controller = new AbortController();
      const onAbort = (): void => {
        const reason: unknown = call.signal.reason;
        void this.peer.channel
          .request(METHOD.cancel, { invocation, reason: this.peer.encodeThrown(reason) })
          .catch(() => undefined)
          .finally(() => controller.abort(reason));
      };
      call.signal.addEventListener('abort', onAbort, { once: true });
      const facts: CallFacts = { timeoutMs: call.timeoutMs, origin: call.origin, ...(call.screenId === undefined ? {} : { screenId: call.screenId }) };
      try {
        return await this.peer.send(METHOD.run, reached ?? name, (encode) => {
          // Checked again before a retry: a cancel sent between two attempts names the first.
          call.signal.throwIfAborted();
          const encoded = encode(sent);
          // Numbered last, so every number is sent: the host tells a late cancel from an early one by the numbers that arrived.
          invocation = this.nextInvocation++;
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

  /** A locator by reference, so it comes back as itself; a secret never leaves the runner. */
  private encodeHook(value: object, name: string): Tag | undefined {
    // The code an engine refuses a secret with where it runs beside the test, so a test's refusal check holds here too.
    if (isSecret(value)) throw new ConfigurationError('POLICY_DENIED', `${name}: a secret cannot be sent to a remote host`);
    if ((value as Record<symbol, unknown>)[LOCATOR_BRAND] === true) return this.peer.encodeOpaque(value, name, 'locator');
    return undefined;
  }

  /**
   * A step or one of the runner's own members that a host value carries,
   * bound to the screen the host built it for, else to the call it came
   * back from. A step is one proxy per reference and binding.
   */
  private decodeHook(tag: Tag, context: DecodeContext): unknown {
    const named = typeof tag['binding'] === 'number' ? tag['binding'] : context.binding;
    if (tag.$t === 'surface') return this.surfaceMember(this.binding(named), tag['surface'] as 'core' | 'screen', String(tag['path']));
    if (tag.$t !== 'step') return undefined;
    const info: StepInfo = {
      id: Number(tag['id']),
      name: String(tag['name']),
      ...(tag['kind'] === undefined ? {} : { kind: tag['kind'] as 'resource' | 'assertion' }),
      ...(tag['verifies'] === undefined ? {} : { verifies: tag['verifies'] === true }),
      ...(tag['fixed'] === undefined ? {} : { fixed: tag['fixed'] as StepDescriptor }),
    };
    const bound = named === undefined ? undefined : this.binding(named);
    const reached = context.at === undefined ? undefined : trailName(context.at);
    return this.peer.importValue(info.id, () => {
      // Held while its call runs, which names the host's step by id only.
      const step = (...args: unknown[]): Promise<unknown> => this.peer.holding([step], () => this.callStep(bound ?? this.binding(undefined), info, info.id, args, reached));
      this.stepInfos.set(step, info);
      return step;
    }, `${String(info.id)}@${bound === undefined ? '' : String(bound.id)}${reached === undefined ? '' : `@${reached}`}`);
  }
}
