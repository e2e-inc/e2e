import { AsyncLocalStorage } from 'node:async_hooks';
import type { EngineStepFactory, EngineStepOptions } from '../engine/index.ts';
import type { EngineCall, LocatorAction, NodeRef, PointerAction, SemanticNode, TargetSession, ViewportPoint, ViewportSize } from '../engine/surface.ts';
import { markAbandonedRejection } from '../internal/abandoned.ts';
import { asEngineError, classifyError, errorMessage, isE2EError, mayHaveCommitted, TestError, translateEngineError } from '../internal/errors.ts';
import { clampToViewport } from '../internal/geometry.ts';
import { timestamp } from '../internal/ids.ts';
import { refuseUrlCredentials } from '../internal/urls.ts';
import { OperationQueue } from '../internal/operation-queue.ts';
import { Deadline, isOperationTimeout, pollDelay, sleep, withTimeout } from '../internal/time.ts';
import { isMarkedUnsent } from '../internal/unsent.ts';
import { WatchedPromise } from '../internal/watched-promise.ts';
import { AttemptBudget } from '../run/budget.ts';
import type { StepRecorder } from '../run/steps.ts';
import type { ActionDetails, ActionEvent, ActionName } from '../types.ts';
import type { AlertWatch } from './alert-watch.ts';
import { AgentError } from './error.ts';
import type { AgentContext } from './invocation.ts';
import type { ReplayMachine, ReplayPort } from './replay-machine.ts';

export type CodeAccess = 'act' | 'read';

type Details = Partial<ActionDetails[keyof ActionDetails]>;

interface Dispatch {
  readonly action: ActionName | `tool:${string}`;
  readonly api?: string;
  details?: Details;
}

interface CommitOptions {
  readonly unsentOnTimeout?: boolean;
  readonly prepare?: () => Promise<void>;
}

interface Look {
  readonly action: Dispatch['action'];
  readonly reusable: Deadline;
}

interface CodeCall {
  readonly name: string;
  readonly api: string;
  readonly commits: OperationQueue;
  readonly looks: boolean;
  turn?: Promise<() => void>;
  reserved: boolean;
  looked: Look | undefined;
  sent: boolean;
  ended: boolean;
  dispatched?: Dispatch;
}

export interface CodeBlock {
  readonly access: CodeAccess;
  readonly alerts: AlertWatch | undefined;
  readonly signal: AbortSignal;
  readonly pending: Set<Promise<unknown>>;
  readonly unawaited: Set<Promise<unknown>>;
  readonly performed: string[];
  closed: boolean;
  moves: number;
  servicesUsed: boolean;
  readonly showsDone: (() => Promise<unknown>) | undefined;
  outcome: { looks: number; checks: number };
  done?: boolean;
  uncertain?: string;
}

interface Glance {
  seen: boolean;
}

export interface BlockOptions {
  readonly alerts?: AlertWatch | undefined;
  readonly showsDone?: (() => Promise<unknown>) | undefined;
}

export interface FenceHost {
  readonly signal: AbortSignal;
  readonly deadline: Deadline;
  viewport(): ViewportSize | undefined;
  reserve(): Promise<void>;
  committed(event: (fields: Pick<ActionEvent, 'index' | 'source'>) => ActionEvent): Promise<void>;
  unseal(sealed: string, node: SemanticNode | undefined): Promise<string>;
}

class Turns {
  private last: Promise<void> = Promise.resolve();

  async take(): Promise<() => void> {
    const before = this.last;
    let release: () => void = () => undefined;
    this.last = new Promise((resolve) => {
      release = resolve;
    });
    await before;
    return release;
  }
}

const UNSENT_CODES: ReadonlySet<string> = new Set([
  'NODE_STALE',
  'FRAME_NOT_FOUND',
  'FRAME_AMBIGUOUS',
  'NOT_ACTIONABLE',
  'UNSUPPORTED_CAPABILITY',
  'INVALID_STATE',
  'INVALID_ARGUMENT',
  'INVALID_CONFIG',
  'POLICY_DENIED',
  'APP_URL_REQUIRED',
]);

const LOCATOR_ACTIONS: Readonly<Record<LocatorAction['kind'], ActionName>> = {
  tap: 'tap',
  multiTap: 'tap',
  doubleTap: 'doubleTap',
  secondaryTap: 'secondaryTap',
  longPress: 'longPress',
  fill: 'type',
  clear: 'type',
  press: 'press',
  check: 'check',
  uncheck: 'check',
  focus: 'focus',
  blur: 'focus',
  hover: 'hover',
  scrollIntoView: 'scrollTo',
  scrollTo: 'scrollTo',
  swipe: 'scroll',
  selectOption: 'select',
  setInputFiles: 'upload',
  setInputFilePayloads: 'upload',
  dragTo: 'drag',
};

function pointDispatch(point: ViewportPoint, action: PointerAction): Dispatch {
  if (action.kind === 'swipe') return { action: 'scroll' };
  if (action.kind === 'hover') return { action: 'hoverAt', details: { point } };
  if (action.kind !== 'dragTo' && action.kind !== 'swipeTo') return { action: 'tapAt', details: { point } };
  return { action: action.kind === 'dragTo' ? 'dragAt' : 'swipeAt', details: { from: point, to: action.target } };
}

function mapPoints(action: PointerAction, map: (point: ViewportPoint) => ViewportPoint): PointerAction {
  return 'target' in action ? { ...action, target: map(action.target) } : action;
}

const rounded = ({ x, y }: ViewportPoint): ViewportPoint => ({ x: Math.round(x), y: Math.round(y) });

function isWithin({ x, y }: ViewportPoint, viewport: ViewportSize): boolean {
  const shown = clampToViewport({ x, y }, viewport);
  return shown.x === Math.round(x) && shown.y === Math.round(y);
}

export function isUnsent(cause: unknown, unsentOnTimeout: boolean): boolean {
  if (isMarkedUnsent(cause)) return true;
  const code = asEngineError(cause)?.code ?? (isE2EError(cause) ? cause.code : undefined);
  return code !== undefined && !mayHaveCommitted(cause) && (UNSENT_CODES.has(code) || (unsentOnTimeout && code === 'OPERATION_TIMEOUT'));
}

const SEARCHES_BY_SCROLLING = 'screen.scrollUntilVisible';
const TAB_WAIT_SHARE = 0.8;
const TOOL_LOOK_MS = 10_000;
const LOOK_REUSE_MS = 2_000;
const MAX_GLANCE_MS = 3_000;

export class CodeFence {
  readonly session: TargetSession;
  readonly steps: StepRecorder;
  readonly budget: AttemptBudget;

  private readonly turns = new Turns();
  private readonly blocks = new AsyncLocalStorage<CodeBlock>();
  private readonly calls = new AsyncLocalStorage<CodeCall>();
  private readonly committing = new AsyncLocalStorage<true>();
  private readonly reading = new AsyncLocalStorage<true>();
  private readonly glances = new AsyncLocalStorage<Glance>();
  private readonly located = new Map<string, SemanticNode>();
  private block: CodeBlock | undefined;

  constructor(
    private readonly runtime: Pick<AgentContext, 'engine' | 'steps' | 'redact'>,
    private readonly host: FenceHost,
    private readonly machine: ReplayMachine,
  ) {
    this.session = this.fencedSession(runtime.engine.session);
    this.steps = fencedSteps(runtime.steps, this.runCall.bind(this));
    this.budget = new AttemptBudget(host.signal, host.deadline);
    this.budget.end();
  }

  open(access: CodeAccess, timeoutMs: number, { alerts, showsDone }: BlockOptions = {}): { readonly block: CodeBlock; readonly abort: AbortController } {
    if (this.block !== undefined) throw new TestError('INVALID_ARGUMENT', 'step code is already running');
    const abort = this.budget.enter(this.host.signal, Math.min(timeoutMs, this.host.deadline.remaining()));
    const block: CodeBlock = {
      access, alerts, showsDone, signal: this.budget.signal, pending: new Set(), unawaited: new Set(), performed: [], closed: false, moves: 0, servicesUsed: false, outcome: { looks: 0, checks: 0 },
    };
    this.block = block;
    return { block, abort };
  }

  within<T>(block: CodeBlock, body: () => Promise<T>): Promise<T> {
    return this.blocks.run(block, body);
  }

  close(block: CodeBlock): void {
    if (this.block !== block) return;
    if (this.machine.state.pending === 'sent' && this.machine.send(['result', false])) block.uncertain ??= 'an action still running when the code ended';
    block.closed = true;
    this.block = undefined;
    this.located.clear();
    this.budget.end();
  }

  async drain(block: CodeBlock): Promise<number> {
    const unawaited = new Set([...block.pending, ...block.unawaited]).size;
    while (block.pending.size > 0) await Promise.allSettled(block.pending);
    return unawaited;
  }

  stepFactory(build: EngineStepFactory): EngineStepFactory {
    return <Args extends unknown[], Result>(options: EngineStepOptions<Args>, run: (call: EngineCall, ...args: Args) => Promise<Result>) => {
      const reads = options.reads ?? options.verifies ?? options.kind === 'assertion';
      const built = build(options, (call, ...args: Args) =>
        (reads ? this.look(call, () => run(call, ...args)) : this.commit('screen', { action: 'script' }, call, (left) => run(left, ...args))));
      return reads ? (...args: Args) => this.read(() => built(...args)) : built;
    };
  }

  checked(): void {
    const block = this.blocks.getStore();
    if (block === undefined || block.closed) return;
    block.outcome.checks += 1;
  }

  servicesUsed(): void {
    this.active.servicesUsed = true;
  }

  read<T>(body: () => Promise<T>): Promise<T> {
    if (this.reading.getStore() === true) return body();
    let block: CodeBlock;
    try {
      block = this.active;
    } catch (cause) {
      markAbandonedRejection(cause);
      return Promise.reject(cause);
    }
    const running = this.reading.run(true, body).catch((cause: unknown) => {
      markAbandonedRejection(cause);
      throw cause;
    });
    block.unawaited.add(running);
    keepUntilSettled(block.pending, running);
    return WatchedPromise.of(running, () => void block.unawaited.delete(running));
  }

  tool<T>(name: string, mutates: boolean, body: () => Promise<T>): Promise<T> {
    const reported = (): Promise<T> => this.reported(`tool:${name}`, body);
    return this.runCall('agent', `tools.${name}`, '', () =>
      (mutates ? this.commit('tools', { action: `tool:${name}` }, { signal: this.active.signal, timeoutMs: TOOL_LOOK_MS, origin: 'agent' }, reported) : reported()));
  }

  private get searching(): boolean {
    return this.calls.getStore()?.api === SEARCHES_BY_SCROLLING;
  }

  private get active(): CodeBlock {
    const block = this.blocks.getStore();
    if (block === undefined || block.closed) throw new TestError('CANCELLED', 'the step code that made this call has ended; await every call before it returns');
    return block;
  }

  private runCall<T>(_kind: string, api: string, label: string, body: () => Promise<T>, options: { readonly verifies?: boolean } = {}): Promise<T> {
    if (this.glances.getStore() !== undefined) return this.glances.run({ seen: false }, body);
    let block: CodeBlock;
    try {
      block = this.active;
    } catch (cause) {
      markAbandonedRejection(cause);
      return Promise.reject(cause);
    }
    const around = this.calls.getStore();
    if (around?.ended === false && (around.turn !== undefined || this.committing.getStore() === true)) return body();
    const name = this.runtime.redact(label === '' ? api : `${api} ${label}`);
    const looks = options.verifies === true || this.reading.getStore() === true;
    const call: CodeCall = { api, name, looks, commits: new OperationQueue(), reserved: false, looked: undefined, sent: false, ended: false };
    const running = this.calls.run(call, async () => {
      try {
        const value = await body();
        if (options.verifies === true) this.checked();
        if (api === SEARCHES_BY_SCROLLING) block.moves += 1;
        await this.report(call, block);
        return value;
      } catch (cause) {
        const error = asEngineError(cause) === undefined ? cause : classifyError(cause);
        markAbandonedRejection(error);
        await this.report(call, block);
        throw error;
      } finally {
        call.ended = true;
        void call.turn?.then((release) => call.commits.run(() => Promise.resolve(release())));
      }
    });
    if (this.reading.getStore() !== true) keepUntilSettled(block.pending, running);
    return running;
  }

  private async report(call: CodeCall, block: CodeBlock): Promise<void> {
    const { dispatched } = call;
    if (dispatched === undefined) return;
    delete call.dispatched;
    block.performed.push(call.name);
    await this.host.committed((fields) => ({ ...fields, action: dispatched.action, summary: call.name, ...dispatched.details }) as ActionEvent);
  }

  private async look<T>({ timeoutMs }: Pick<EngineCall, 'timeoutMs'>, body: () => Promise<T>): Promise<T> {
    const block = this.active;
    const glance = this.glances.getStore();
    if (glance !== undefined) {
      if (glance.seen) throw new TestError('ASSERTION_FAILED', 'the check does not hold yet');
      const seen = await body();
      glance.seen = true;
      return seen;
    }
    block.outcome.looks += 1;
    const startedMs = Date.now();
    const seen = await body();
    if (this.reading.getStore() === true || this.calls.getStore()?.looks === true) await block.alerts?.whileWaiting(block.signal, timeoutMs - (Date.now() - startedMs));
    return seen;
  }

  private async inTurn<T>(dispatch: Dispatch, body: (block: CodeBlock, call: CodeCall, queuedMs: number) => Promise<T>, nested: () => Promise<T>, changes = false): Promise<T> {
    const block = this.active;
    if (this.committing.getStore() === true) return nested();
    const call = this.calls.getStore();
    if (call === undefined) throw new AgentError('POLICY_DENIED', `${dispatch.action} was refused: step code acts only through the members of screen, app, context, and tools`);
    const askedMs = Date.now();
    call.turn ??= this.turns.take();
    await call.turn;
    return call.commits.run(async () => {
      if (call.ended || block.closed) throw new TestError('CANCELLED', `${call.name} ended before it acted`);
      this.requireAccess(block, call.name);
      if (block.unawaited.size > 0) throw new TestError('INVALID_ARGUMENT', `${call.name} was not sent: a read before it was not awaited; await every call so they run in order`);
      if (changes) await this.refuseDone(block);
      const queuedMs = Date.now() - askedMs;
      if (!call.reserved) {
        call.reserved = true;
        await this.host.reserve();
      }
      requireSendable(block);
      try {
        const value = await this.committing.run(true, () => body(block, call, queuedMs));
        block.outcome = { looks: 0, checks: 0 };
        call.dispatched = dispatch;
        call.sent = true;
        return value;
      } catch (cause) {
        if (!isStale(cause)) call.looked = undefined;
        if (this.machine.state.effect === 'unknown') delete call.dispatched;
        throw cause;
      }
    });
  }

  private async lookedFirst(block: CodeBlock, call: CodeCall, action: Dispatch['action'], operation: EngineCall, queuedMs: number): Promise<EngineCall> {
    if (block.alerts === undefined || call.sent) return operation;
    const late = (): TestError => new TestError('ACTION_FAILED', `operation timed out before ${call.name} was sent: waiting for its turn and looking for alerts took the time it had left`);
    const deadline = new Deadline(operation.timeoutMs - queuedMs);
    if (deadline.expired()) throw late();
    const { looked } = call;
    call.looked = undefined;
    if (looked?.action === action && !looked.reusable.expired()) return { ...operation, timeoutMs: deadline.remaining() };
    try {
      await block.alerts.lookWithin(AbortSignal.any([block.signal, operation.signal]), deadline.remaining());
    } catch (cause) {
      requireSendable(block);
      throw deadline.expired() || operation.signal.aborted ? late() : cause;
    }
    block.alerts.refuse();
    if (deadline.expired()) throw late();
    call.looked = { action, reusable: new Deadline(LOOK_REUSE_MS) };
    return { ...operation, timeoutMs: deadline.remaining() };
  }

  private move<T>(dispatch: Dispatch, operation: EngineCall, body: (operation: EngineCall) => Promise<T>): Promise<T> {
    return this.inTurn(dispatch, async (block, call, queuedMs) => {
      this.requireOpenGate(call.name);
      const left = await this.lookedFirst(block, call, dispatch.action, operation, queuedMs);
      requireSendable(block);
      try {
        const value = await body(left);
        block.moves += 1;
        return value;
      } catch (cause) {
        if (mayHaveCommitted(cause) || (dispatch.action === 'scroll' && !isUnsent(cause, true))) this.scrolledBlindly(block, call.name);
        throw cause;
      }
    }, () => body(operation));
  }

  private scrolledBlindly(block: CodeBlock, name: string): void {
    if (!this.machine.send(['arm', 'screen'])) return;
    this.machine.send(['dispatch', 'screen']);
    this.machine.send(['result', false]);
    block.uncertain = name;
  }

  private commit<T>(port: ReplayPort, dispatch: Dispatch, operation: EngineCall, body: (operation: EngineCall) => Promise<T>, { unsentOnTimeout = false, prepare }: CommitOptions = {}): Promise<T> {
    return this.inTurn(dispatch, async (block, call, queuedMs) => {
      if (prepare !== undefined) {
        await prepare();
        requireSendable(block);
      }
      const left = await this.lookedFirst(block, call, dispatch.action, operation, port === 'tools' ? 0 : queuedMs);
      requireSendable(block);
      if (!this.machine.send(['arm', port])) this.requireOpenGate(call.name, true);
      this.machine.send(['dispatch', port]);
      try {
        const value = await body(left);
        this.machine.send(['result', true]);
        return value;
      } catch (cause) {
        if (port === 'screen' && isUnsent(cause, unsentOnTimeout)) {
          this.machine.send(['reject']);
        } else if (this.machine.send(['result', false])) {
          block.uncertain = call.name;
        }
        throw cause;
      }
    }, async () => {
      await prepare?.();
      return body(operation);
    }, true);
  }

  private async refuseDone(block: CodeBlock): Promise<void> {
    requireSendable(block);
    block.done ??= await this.isDone(block);
    requireSendable(block);
    if (block.done) throw new TestError('ACTION_FAILED', 'the outcome this recording checks for was already on the screen before its first action, so it sent nothing');
  }

  private async isDone({ showsDone }: CodeBlock): Promise<boolean> {
    if (showsDone === undefined) return false;
    const timeoutMs = Math.min(MAX_GLANCE_MS, this.host.deadline.remaining() / 2);
    try {
      await withTimeout(this.glances.run({ seen: false }, showsDone), timeoutMs, () => new TestError('ASSERTION_FAILED', 'the look for the outcome took too long'));
      return true;
    } catch (cause) {
      if (isUnmet(cause)) return false;
      throw cause;
    }
  }

  private requireAccess(block: CodeBlock, name: string): void {
    if (block.access === 'read') throw new AgentError('POLICY_DENIED', `${name} changes or moves the app, and this code may only read the screen`);
    this.requireOpenGate(name);
  }

  private requireOpenGate(name: string, refused = this.machine.state.phase !== 'executing'): void {
    if (refused) throw new AgentError('POLICY_DENIED', `${name} was refused: an earlier action may already have gone through, so this step can only look now`);
  }

  private async reported<T>(name: string, body: () => Promise<T>): Promise<T> {
    const startedAt = timestamp();
    const startedMs = Date.now();
    const record = (status: 'passed' | 'failed', cause?: unknown): void =>
      this.runtime.steps.recordEvent({
        kind: 'engine',
        name,
        startedAt,
        durationMs: Date.now() - startedMs,
        status,
        ...(cause === undefined ? this.described() : { code: classifyError(cause).code, detail: this.runtime.redact(errorMessage(cause)).split('\n')[0]!.trim() }),
      });
    this.runtime.steps.activity('action');
    try {
      const value = await body();
      record('passed');
      return value;
    } catch (cause) {
      record('failed', cause);
      throw cause;
    }
  }

  private described(): { readonly detail?: string } {
    const call = this.calls.getStore();
    return call === undefined ? {} : { detail: call.name };
  }

  private async viewportFor(points: readonly ViewportPoint[], operation: EngineCall): Promise<ViewportSize | undefined> {
    const known = operation.screenId === undefined ? this.host.viewport() : undefined;
    if (known !== undefined && points.every((point) => isWithin(point, known))) return known;
    return (await this.runtime.engine.session.observe(operation).catch(() => undefined))?.viewport;
  }

  private async tabOpened(index: number, operation: EngineCall): Promise<void> {
    if (!Number.isSafeInteger(index) || index < 0) return;
    const { windows } = this.runtime.engine.session;
    const startedMs = Date.now();
    const deadline = Deadline.min(new Deadline(operation.timeoutMs * TAB_WAIT_SHARE, startedMs), this.host.deadline);
    while (!deadline.expired()) {
      const { screens } = await windows.list({ ...operation, timeoutMs: Math.max(1, deadline.remaining()) });
      if (screens.length > index) return;
      await sleep(Math.min(pollDelay(Date.now() - startedMs), deadline.remaining()), operation.signal);
    }
  }

  private fencedSession(session: TargetSession): TargetSession {
    type Send<T> = (operation: EngineCall) => Promise<T>;
    const input = <T>(dispatch: Dispatch, operation: EngineCall, send: Send<T>, prepare?: () => Promise<void>): Promise<T> =>
      this.commit('screen', dispatch, operation, send, { unsentOnTimeout: true, ...(prepare === undefined ? {} : { prepare }) });
    const typed = <T>(dispatch: Dispatch, operation: EngineCall, send: Send<T>): Promise<T> => input(dispatch, operation, (left) => this.reported(dispatch.action, () => send(left)));
    const outward = <T>(dispatch: Dispatch, operation: EngineCall, send: Send<T>, prepare?: () => Promise<void>): Promise<T> =>
      this.commit('screen', dispatch, operation, (left) => this.reported(dispatch.action, () => send(left)), prepare === undefined ? {} : { prepare });
    const overrides: Partial<TargetSession> = {
      observe: (operation, options) => this.look(operation, () => session.observe(operation, options)),
      locateNodes: (expression, operation) => this.look(operation, async () => {
        const call = this.calls.getStore();
        const looked = call?.looked;
        if (call !== undefined) call.looked = undefined;
        const nodes = await session.locateNodes(expression, operation);
        if (call !== undefined && nodes.length > 0) call.looked = looked;
        for (const node of nodes) this.located.set(nodeKey(node.ref, operation), { ref: node.ref, ...(node.role === undefined ? {} : { role: node.role }), ...(node.inputPurpose === undefined ? {} : { inputPurpose: node.inputPurpose }), states: { ...node.states } });
        return nodes;
      }),
      perform: (ref, action, operation) => {
        if (action.kind === 'fill' && action.sensitive) {
          let { value } = action;
          return input({ action: 'typeSecret' }, operation, (left) => session.perform(ref, { ...action, value }, left), async () => {
            value = await this.host.unseal(action.value, this.located.get(nodeKey(ref, operation)));
          });
        }
        const dispatch: Dispatch = { action: LOCATOR_ACTIONS[action.kind] };
        const run: Send<void> = (left) => session.perform(ref, action, left);
        const scrolls = action.kind === 'scrollIntoView' || action.kind === 'scrollTo' || (action.kind === 'swipe' && this.searching);
        return scrolls ? this.move(dispatch, operation, run) : input(dispatch, operation, run);
      },
      swipe: (action, operation) => {
        const run: Send<void> = (left) => this.reported('scroll', () => session.swipe(action, left));
        return this.searching ? this.move({ action: 'scroll' }, operation, run) : input({ action: 'scroll' }, operation, run);
      },
      performAt: (point, action, operation) => {
        const dispatch: Dispatch = pointDispatch(rounded(point), mapPoints(action, rounded));
        if (this.calls.getStore()?.api.startsWith('screen.') !== true) return input(dispatch, operation, (left) => session.performAt(point, action, left));
        let at = point;
        let clamped = action;
        return input(dispatch, operation, (left) => session.performAt(at, clamped, left), async () => {
          const viewport = await this.viewportFor('target' in action ? [point, action.target] : [point], operation);
          const clamp = (each: ViewportPoint): ViewportPoint => (viewport === undefined ? each : clampToViewport(each, viewport));
          at = clamp(point);
          clamped = mapPoints(action, clamp);
          Object.assign(dispatch, pointDispatch(rounded(at), mapPoints(clamped, rounded)));
        });
      },
      keyboard: {
        type: (text, options, operation) => typed({ action: 'typeText' }, operation, (left) => session.keyboard.type(text, options, left)),
        press: (key, operation) => typed({ action: 'pressKey' }, operation, (left) => session.keyboard.press(key, left)),
        dismiss: (operation) => typed({ action: 'dismissKeyboard' }, operation, (left) => session.keyboard.dismiss(left)),
      },
      app: {
        hasOpen: session.app.hasOpen,
        navigate: async (url, operation, options) => {
          refuseUrlCredentials(url);
          return outward({ action: 'navigate' }, operation, (left) => session.app.navigate(url, { ...left, origin: 'agent' }, options));
        },
        back: (operation) => outward({ action: 'back' }, operation, (left) => session.app.back(left)),
        resize: (size, operation) => outward({ action: 'resize' }, operation, (left) => session.app.resize(size, left)),
        switchTab: (index, operation) => outward({ action: 'switchTab' }, operation, (left) => session.app.switchTab(index, left), () => this.tabOpened(index, operation)),
        closeTab: (index, operation) => outward({ action: 'closeTab' }, operation, (left) => session.app.closeTab(index, left), () => this.tabOpened(index, operation)),
        open: (operation, options) => outward({ action: 'script' }, operation, (left) => session.app.open(left, options)),
        close: (operation) => outward({ action: 'script' }, operation, (left) => session.app.close(left)),
        reset: (operation) => outward({ action: 'script' }, operation, (left) => session.app.reset(left)),
      },
      windows: {
        ...session.windows,
        list: (operation) => this.look(operation, () => session.windows.list(operation)),
        url: (operation) => this.look(operation, () => session.windows.url(operation)),
        title: (operation) => this.look(operation, () => session.windows.title(operation)),
        focus: (id, operation) => outward({ action: 'switchTab' }, operation, (left) => session.windows.focus(id, left)),
        close: (id, operation) => outward({ action: 'closeTab' }, operation, (left) => session.windows.close(id, left)),
        open: (operation) => outward({ action: 'script' }, operation, (left) => session.windows.open(left)),
      },
      extend: () => undefined,
      close: () => Promise.reject(new AgentError('POLICY_DENIED', 'step code cannot close the session')),
      captureState: session.captureState === undefined ? undefined : (operation) => this.look(operation, () => session.captureState!(operation)),
      restoreState: session.restoreState === undefined ? undefined : (state, operation) => outward({ action: 'script' }, operation, (left) => session.restoreState!(state, left)),
    };
    return new Proxy(session, {
      get: (target, key) => {
        if (Object.hasOwn(overrides, key)) return overrides[key as keyof TargetSession];
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? (value.bind(target) as unknown) : value;
      },
    });
  }
}

function fencedSteps(steps: StepRecorder, run: StepRecorder['run']): StepRecorder {
  return new Proxy(steps, {
    get: (target, key) => {
      if (key === 'run') return run;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? (value.bind(target) as unknown) : value;
    },
  });
}

const UNMET_CODES: ReadonlySet<string> = new Set(['APP_NOT_OPEN', 'ASSERTION_FAILED', 'LOCATOR_NOT_FOUND', 'LOCATOR_AMBIGUOUS']);

function isUnmet(cause: unknown): boolean {
  return UNMET_CODES.has(translateEngineError(cause).code) || isOperationTimeout(cause);
}

function isStale(cause: unknown): boolean {
  const engineError = asEngineError(cause);
  return engineError?.code === 'NODE_STALE' && engineError.retryable;
}

function requireSendable(block: CodeBlock): void {
  if (block.signal.aborted) throw block.signal.reason;
  block.alerts?.refuse();
}

function keepUntilSettled(pending: Set<Promise<unknown>>, running: Promise<unknown>): void {
  pending.add(running);
  const ended = (): void => void pending.delete(running);
  running.then(ended, ended);
}

function nodeKey(ref: NodeRef, { screenId }: EngineCall): string {
  return `${screenId ?? ''}\n${ref.id}`;
}
