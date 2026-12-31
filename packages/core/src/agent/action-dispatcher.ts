import { appNavigation } from '../internal/app-location.ts';
import { isKeyModifier, KEY_MODIFIERS, SCROLL_STEP, type KeyModifier } from '../engine/contract.ts';
import type { LocatorAction, LocatorActionKind, SemanticNode, TargetSession, ViewportPoint, ViewportSize } from '../engine/surface.ts';
import { asEngineError, mayHaveCommitted, MAX_STALE_RELOCATIONS, TestError } from '../internal/errors.ts';
import { refuseUrlCredentials } from '../internal/urls.ts';
import { requireKey } from '../internal/keys.ts';
import { SCROLL_INTO_VIEW_LIMIT_MS, scrollIntoViewGaveUp, SWIPE } from '../internal/swipe.ts';
import { sleep } from '../internal/time.ts';
import { clampToViewport, isInViewport, requireFinitePoint, requireViewportSize, viewportShare } from '../internal/geometry.ts';
import type { ClickOptions, JsonValue, ScrollDirection, Secret } from '../types.ts';
import { isTapActionName, PROJECT_TOOL_EVENT_PREFIX, READ_ONLY_GRAMMAR, type GrammarActionName, type NodeActionName, type PointActionName, type PointPathActionName } from './action-names.ts';
import type { ActionHooks } from './action-hooks.ts';
import { actionEvent, containerKey, describeAction, type FillSource, type PlacedPoint, type Placement, type RecordableAction } from './actions.ts';
import { isUnsent } from './code-fence.ts';
import { AgentError } from './error.ts';
import type { ExecutorActions, ExecutorTarget, PointDragResult, PointHit, PointTapResult } from './executor.ts';
import type { AgentContext } from './invocation.ts';
import type { ObservationFeed, Resolved } from './observation-feed.ts';
import { resolveScrollTarget } from './scroll-target.ts';
import type { OperationQueue } from '../internal/operation-queue.ts';
import { instrumentPhase, recordPolicyEvent } from './phases.ts';
import { describePointAction, describePointDrag, describePointHit, hitTest, POINT_VERBS } from './point-tap.ts';
import { nodeReading, normalizeReading, pageLanded, pageMoved, readPage, type PageReading } from './reading.ts';
import { SETTLE_POLL_MS, type AgentObservation, type RedactedNode, type SemanticAgentObservation } from './observation.ts';
import { fillWithKeyboardRecovery } from './fill.ts';
import { authorizeSecretFill } from './secrets.ts';
import { HELD_STILL_MS, SETTLE_AFTER } from './settle-policy.ts';
import type { StepAccounting } from './step-accounting.ts';
import type { StepRecording } from './step-recording.ts';
import type { ParamTemplate } from './step-params.ts';
import type { SentToolInput } from './tool.ts';
import { authorizeUploadPaths } from './upload-paths.ts';

const ASSERTION_ACTIONS = new Set<string>(Object.values(READ_ONLY_GRAMMAR).flat());


const MAX_SCROLL_UNTIL_SCREENS = 800;
const MAX_SCROLL_UNTIL_TEXT_CHARS = 200;
const SCROLL_UNTIL_STILL_PAGES = 3;
const SCROLL_UNTIL_WRONG_LIST_PAGES = 2;

const NODE_ACTION_KINDS = {
  tap: 'tap',
  doubleTap: 'doubleTap',
  longPress: 'longPress',
  secondaryTap: 'secondaryTap',
  hover: 'hover',
  scrollTo: 'scrollIntoView',
} as const satisfies Record<NodeActionName, LocatorActionKind & GrammarActionName>;

function requireClickModifiers(value: readonly KeyModifier[], verb: NodeActionName): readonly KeyModifier[] | undefined {
  if (!Array.isArray(value) || !value.every(isKeyModifier)) {
    throw new TestError('INVALID_ARGUMENT', `${verb}() modifiers must be an array of ${KEY_MODIFIERS.join(', ')}`);
  }
  const modifiers: KeyModifier[] = [];
  for (const modifier of value) {
    if (modifiers.includes(modifier)) throw new TestError('INVALID_ARGUMENT', `${verb}() names a modifier twice`);
    modifiers.push(modifier);
  }
  return modifiers.length === 0 ? undefined : modifiers;
}

function requireScrollDirection(direction: unknown): asserts direction is ScrollDirection {
  if (direction !== 'up' && direction !== 'down' && direction !== 'left' && direction !== 'right') {
    const received = typeof direction === 'string' ? `"${direction}"` : typeof direction;
    throw new TestError('INVALID_ARGUMENT', `invalid scroll direction ${received}`);
  }
}

type PagedList = Pick<Extract<RecordableAction, { name: 'scrollUntil' }>, 'node' | 'spans' | 'locator' | 'within'>;

export interface ActionDispatcherOptions {
  readonly readOnly?: boolean;
  readonly instruction: string;
  readonly params: Readonly<Record<string, JsonValue>> | undefined;
  readonly secrets: ReadonlyMap<string, Secret>;
  readonly templates?: readonly ParamTemplate[];
  readonly locked?: () => boolean;
  readonly recording?: () => StepRecording;
}

export interface ProjectToolCall {
  readonly name: string;
  readonly mutates: boolean;
  readonly input?: unknown;
  readonly sent?: SentToolInput | undefined;
}

export class ActionDispatcher {
  readonly actions: ExecutorActions;
  private uncertain = false;

  constructor(
    private readonly runtime: AgentContext,
    private readonly accounting: StepAccounting,
    private readonly feed: ObservationFeed,
    private readonly queue: OperationQueue,
    private readonly hooks: ActionHooks,
    private readonly options: ActionDispatcherOptions,
  ) {
    this.actions = {
      tap: (target, click) => this.nodeVerb('tap', target, click),
      doubleTap: (target, click) => this.nodeVerb('doubleTap', target, click),
      longPress: (target) => this.nodeVerb('longPress', target),
      secondaryTap: (target, click) => this.nodeVerb('secondaryTap', target, click),
      hover: (target) => this.nodeVerb('hover', target),
      type: (target, value) => this.fill(target, { kind: 'literal', value }),
      typeParam: (target, path) => this.typeParam(target, path),
      typeSecret: async (target, name) => this.fill(target, { kind: 'secret', secret: this.declaredSecret(name) }),
      press: (target, key) => this.press(target, key),
      select: (target, value) => this.select(target, value),
      check: (target, checked) => this.check(target, checked),
      drag: (source, destination) => this.drag(source, destination),
      scrollTo: (target) => this.nodeVerb('scrollTo', target),
      upload: (target, paths) => this.upload(target, paths),
      scroll: (direction, target) => this.scroll(direction, target),
      scrollUntil: (text, direction, list) => this.scrollUntil(text, direction, list),
      navigate: (url) => this.navigate(url),
      back: () => this.back(),
      resize: (size) => this.resize(size),
      switchTab: (tab) => this.switchTab(tab),
      closeTab: (tab) => this.closeTab(tab),
      tapAt: (point) => this.pointVerb('tapAt', point),
      hoverAt: (point) => this.pointVerb('hoverAt', point),
      dragAt: (from, to) => this.pointPath('dragAt', from, to),
      swipeAt: (from, to) => this.pointPath('swipeAt', from, to),
      hitTest: (point) => this.hitTest(point),
      typeText: (value, typing) => this.typeText({ kind: 'literal', value }, typing?.replace === true),
      pressKey: (key) => this.pressKey(key),
      dismissKeyboard: () => this.dismissKeyboard(),
    };
  }

  private typeText(source: Exclude<FillSource, { readonly kind: 'secret' }>, replace: boolean): Promise<void> {
    const { value } = source;
    if (typeof value !== 'string') {
      throw new TestError('INVALID_ARGUMENT', 'typeText value must be a string');
    }
    return this.runAction('typeText', async () => {
      await this.send((session) => session.keyboard.type(value, { replace }, this.accounting.actionOperation()));
      return { name: 'typeText', source, replace };
    });
  }

  private pressKey(key: string): Promise<void> {
    requireKey(key);
    return this.runAction('pressKey', async () => {
      await this.send((session) => session.keyboard.press(key, this.accounting.actionOperation()));
      return { name: 'pressKey', key };
    });
  }

  private dismissKeyboard(): Promise<void> {
    return this.runAction('dismissKeyboard', async () => {
      await this.send((session) => session.keyboard.dismiss(this.accounting.actionOperation()));
      return { name: 'dismissKeyboard' };
    });
  }

  hitTest(point: ViewportPoint): Promise<PointHit> {
    requireFinitePoint(point, 'hitTest');
    return this.queue.run(() => {
      const observation = this.feed.requireLatest();
      const clamped = clampToViewport(point, observation.viewport);
      const hit = hitTest(observation, clamped);
      return Promise.resolve({
        point: clamped,
        ...(hit.control === undefined ? {} : { control: { id: hit.control.ref.id } }),
        ...(hit.under === undefined ? {} : { under: { id: hit.under.ref.id } }),
        summary: describePointHit({ point: clamped, control: hit.control, under: hit.under, observation }),
      });
    });
  }

  private nodeVerb(name: NodeActionName, target: ExecutorTarget, options?: Pick<ClickOptions, 'modifiers'>): Promise<void> {
    const modifiers = options?.modifiers === undefined ? undefined : requireClickModifiers(options.modifiers, name);
    return this.commitTargeted(NODE_ACTION_KINDS[name], target, (node) => this.performNode(name, node, modifiers));
  }

  private pointVerb(verb: PointActionName, point: ViewportPoint): Promise<PointTapResult> {
    requireFinitePoint(point, verb);
    const nodeVerb = POINT_VERBS[verb].node;
    return this.queue.run(async () => {
      const observation = this.feed.requireLatest();
      const clamped = clampToViewport(point, observation.viewport);
      const hit = hitTest(observation, clamped);
      const control = hit.control !== undefined && !this.verbs.has(verb) && this.verbs.has(nodeVerb) ? hit.control : undefined;
      const summary = describePointAction({
        verb,
        point: clamped,
        control: hit.control,
        under: hit.under,
        byId: control !== undefined,
        observation,
      });
      if (control !== undefined) {
        const target = { id: control.ref.id };
        await this.runActionNow(nodeVerb, () => this.targeted(target, (node) => this.performNode(nodeVerb, node)));
        return { point: clamped, target, summary };
      }
      if (!this.verbs.has(verb)) {
        throw new TestError(
          'UNSUPPORTED_CAPABILITY',
          `the point (${String(clamped.x)}, ${String(clamped.y)}) is on nothing the screen lists and this engine ${nodeVerb}s listed nodes only; ${nodeVerb} a node by id instead`,
        );
      }
      const handle = this.pointHandle(observation, hit.under);
      await this.runActionNow(verb, async () => {
        await this.send((session) => session.performAt(clamped, { kind: nodeVerb }, this.accounting.actionOperation()));
        return {
          name: verb,
          point: clamped,
          viewport: { width: observation.viewport.width, height: observation.viewport.height },
          ...handle,
        };
      });
      return { point: clamped, ...(hit.control === undefined ? {} : { target: { id: hit.control.ref.id } }), summary };
    });
  }

  private pointPath(verb: PointPathActionName, from: ViewportPoint, to: ViewportPoint): Promise<PointDragResult> {
    requireFinitePoint(from, verb);
    requireFinitePoint(to, verb);
    return this.queue.run(async () => {
      const observation = this.feed.requireLatest();
      const start = clampToViewport(from, observation.viewport);
      const end = clampToViewport(to, observation.viewport);
      const fromHit = hitTest(observation, start);
      const toHit = hitTest(observation, end);
      const byId =
        verb === 'dragAt' &&
        !this.verbs.has('dragAt') &&
        this.verbs.has('drag') &&
        fromHit.control !== undefined &&
        toHit.control !== undefined &&
        fromHit.control.ref.id !== toHit.control.ref.id;
      const summary = describePointDrag({
        did: verb === 'dragAt' ? 'Dragged' : 'Swiped',
        from: start,
        to: end,
        source: fromHit.control,
        destination: toHit.control,
        fromUnder: fromHit.under,
        toUnder: toHit.under,
        byId,
        observation,
      });
      if (byId) {
        const source = { id: fromHit.control.ref.id };
        const destination = { id: toHit.control.ref.id };
        await this.runActionNow('dragTo', () => this.targeted(source, (node) => this.dragOnto(node, destination)));
        return { from: start, to: end, source, destination, summary };
      }
      if (!this.verbs.has(verb)) {
        const path = `from (${String(start.x)}, ${String(start.y)}) to (${String(end.x)}, ${String(end.y)})`;
        throw new TestError(
          'UNSUPPORTED_CAPABILITY',
          verb === 'dragAt'
            ? `the drag ${path} does not join two different controls the screen lists and this engine drags listed nodes only; drag a node onto another by id instead`
            : `this engine takes no swipe between two points, so the swipe ${path} was not sent; scroll the viewport or a listed node instead`,
        );
      }
      const fromHandle = this.pointHandle(observation, fromHit.under);
      const toHandle = this.pointHandle(observation, toHit.under);
      await this.runActionNow(verb, async () => {
        await this.send((session) => session.performAt(start, { kind: verb === 'dragAt' ? 'dragTo' : 'swipeTo', target: end }, this.accounting.actionOperation()));
        return {
          name: verb,
          from: { point: start, ...fromHandle },
          to: { point: end, ...toHandle },
          viewport: { width: observation.viewport.width, height: observation.viewport.height },
        };
      });
      return {
        from: start,
        to: end,
        ...(fromHit.control === undefined ? {} : { source: { id: fromHit.control.ref.id } }),
        ...(toHit.control === undefined ? {} : { destination: { id: toHit.control.ref.id } }),
        summary,
      };
    });
  }

  runTool<T>(call: ProjectToolCall, body: () => Promise<T>): Promise<T> {
    const name = `${PROJECT_TOOL_EVENT_PREFIX}${call.name}` as const;
    const run = async (): Promise<T> => {
      this.accounting.checkpoint();
      if (this.accounting.closed) throw new AgentError('CANCELLED', 'the step has ended');
      if (call.mutates) await this.admit('tool');
      const recording = this.options.recording?.();
      const given = await recording?.takeInput(call);
      const instrumented = () => instrumentPhase(this.runtime, { api: this.accounting.api, kind: 'engine', phase: 'agent.action', name }, body);
      let value: T;
      try {
        value = call.mutates && recording !== undefined ? await recording.dispatch('tools', call.name, instrumented, () => false) : await instrumented();
      } catch (cause) {
        recording?.toolFailed(cause);
        throw cause;
      }
      recording?.ranTool(call, given, value);
      if (call.mutates) {
        this.feed.armChange(SETTLE_AFTER.tool.changeWaitMs);
        await this.hooks.after(() => this.feed.settleNow(SETTLE_AFTER.tool.look), (fields) => ({ ...fields, action: name, summary: `ran ${call.name}` }));
      }
      return value;
    };
    return call.mutates ? this.queue.run(run) : run();
  }

  private get session() {
    this.assertMutable('input');
    return this.runtime.engine.session;
  }

  private async send(run: (session: TargetSession) => Promise<void>, unsentOnTimeout = true): Promise<void> {
    const { session } = this;
    const recording = this.options.recording?.();
    if (recording === undefined) return this.watched(() => run(session), unsentOnTimeout);
    return recording.dispatch('screen', 'input', () => run(session), (cause) => isUnsent(cause, unsentOnTimeout));
  }

  private async watched(run: () => Promise<void>, unsentOnTimeout: boolean): Promise<void> {
    try {
      await run();
    } catch (cause) {
      if (!isUnsent(cause, unsentOnTimeout)) this.doubt();
      throw cause;
    }
  }

  private doubt(): void {
    this.uncertain = true;
    this.options.recording?.().unconfirmed();
  }

  private get verbs() {
    return this.runtime.target.verbs;
  }

  private async performNode(name: NodeActionName, node: RedactedNode, modifiers?: readonly KeyModifier[]): Promise<RecordableAction> {
    const kind = NODE_ACTION_KINDS[name];
    const action: LocatorAction = modifiers !== undefined && isTapActionName(kind) ? { kind, modifiers } : { kind };
    const perform = (session: TargetSession): Promise<void> => session.perform(node.ref, action, this.accounting.actionOperation());
    await (kind === 'scrollIntoView' ? perform(this.session) : this.send(perform));
    return { name, node, ...(modifiers === undefined ? {} : { modifiers }) };
  }

  private check(target: ExecutorTarget, checked: boolean): Promise<void> {
    if (typeof checked !== 'boolean') {
      throw new TestError('INVALID_ARGUMENT', 'check requires checked to be a boolean');
    }
    const kind = checked ? 'check' : 'uncheck';
    return this.commitTargeted(kind, target, async (node) => {
      await this.send((session) => session.perform(node.ref, { kind }, this.accounting.actionOperation()));
      return { name: 'check', node, checked };
    });
  }

  private drag(source: ExecutorTarget, destination: ExecutorTarget): Promise<void> {
    return this.commitTargeted('dragTo', source, (node) => this.dragOnto(node, destination));
  }

  private async dragOnto(node: RedactedNode, destination: ExecutorTarget): Promise<RecordableAction> {
    const dropped = this.feed.resolve(destination);
    const placed = await this.placementOf(dropped);
    await this.send((session) => session.perform(node.ref, { kind: 'dragTo', target: dropped.node.ref }, this.accounting.actionOperation()));
    return { name: 'drag', node, destination: { node: dropped.node, ...placed } };
  }

  private upload(target: ExecutorTarget, paths: readonly string[]): Promise<void> {
    const authorized = authorizeUploadPaths(this.policyHost(), paths, this.runtime.config.projectRoot);
    return this.commitTargeted('setInputFiles', target, async (node) => {
      await this.send((session) => session.perform(node.ref, { kind: 'setInputFiles', paths: authorized.resolved }, this.accounting.actionOperation()));
      return { name: 'upload', node, paths: authorized.given };
    });
  }

  private back(): Promise<void> {
    return this.runAction('back', async () => {
      await this.send((session) => session.app.back(this.accounting.operation()), false);
      return { name: 'back' };
    });
  }

  private async resize(size: ViewportSize): Promise<void> {
    const { width, height } = requireViewportSize(size);
    await this.runAction('resize', async () => {
      await this.send((session) => session.app.resize({ width, height }, this.accounting.operation()), false);
      this.runtime.steps.attachViewport({ width, height, scale: 1 });
      return { name: 'resize', size: { width, height } };
    });
  }

  private async switchTab(tab: number): Promise<void> {
    if (!Number.isSafeInteger(tab) || tab < 1) {
      throw new TestError('INVALID_ARGUMENT', 'switchTab requires a tab number from 1');
    }
    await this.runAction('switchTab', async () => {
      await this.send((session) => session.app.switchTab(tab - 1, this.accounting.operation()), false);
      return { name: 'switchTab', tab: tab - 1 };
    });
  }

  private async closeTab(tab: number): Promise<void> {
    if (!Number.isSafeInteger(tab) || tab < 1) {
      throw new TestError('INVALID_ARGUMENT', 'closeTab requires a tab number from 1');
    }
    await this.runAction('closeTab', async () => {
      await this.send((session) => session.app.closeTab(tab - 1, this.accounting.operation()), false);
      return { name: 'closeTab', tab: tab - 1 };
    });
  }

  private typeParam(target: ExecutorTarget, path: string): Promise<'filled' | 'keyboard'> {
    const input = this.options.templates?.find(({ pointer }) => pointer === path);
    if (input === undefined) throw new TestError('INVALID_ARGUMENT', 'typeParam requires a JSON Pointer listed in step.inputParams');
    const source = { kind: 'param', ...input } as const;
    const actions = { ...this.actions, typeText: () => this.typeText(source, false) };
    return fillWithKeyboardRecovery(() => this.fill(target, source), actions, target, input.value, this.verbs.has('typeText'));
  }

  private fill(target: ExecutorTarget, source: FillSource): Promise<void> {
    if (source.kind === 'literal' && typeof source.value !== 'string') {
      throw new TestError('INVALID_ARGUMENT', 'type value must be a string');
    }
    const name = source.kind === 'secret' ? 'typeSecret' : 'type';
    return this.commitTargeted(name, target, async (node) => {
      const value = source.kind === 'secret' ? await authorizeSecretFill(this.policyHost(), this.runtime, this.options.secrets, source.secret, node) : source.value;
      await this.send((session) => session.perform(node.ref, { kind: 'fill', value, sensitive: source.kind === 'secret' }, this.accounting.actionOperation()));
      return source.kind === 'secret' ? { name: 'typeSecret', node, secret: source.secret.name } : { name: 'type', node, source };
    });
  }

  private press(target: ExecutorTarget, key: string): Promise<void> {
    requireKey(key);
    return this.commitTargeted('press', target, async (node) => {
      await this.send((session) => session.perform(node.ref, { kind: 'press', key }, this.accounting.actionOperation()));
      return { name: 'press', node, key };
    });
  }

  private select(target: ExecutorTarget, value: string): Promise<void> {
    if (typeof value !== 'string' || value === '') {
      throw new TestError('INVALID_ARGUMENT', 'select value must be a non-empty option label');
    }
    return this.commitTargeted('selectOption', target, async (node) => {
      await this.send((session) => session.perform(node.ref, { kind: 'selectOption', value }, this.accounting.actionOperation()));
      return { name: 'select', node, value };
    });
  }

  private async scroll(direction: unknown, target: ExecutorTarget | undefined): Promise<void> {
    requireScrollDirection(direction);
    const viewport = async (): Promise<RecordableAction> => {
      await this.send((session) => session.swipe({ kind: 'swipe', direction, ...SWIPE }, this.accounting.actionOperation()));
      return { name: 'scroll', direction };
    };
    if (target === undefined) return this.runAction('scroll', viewport);
    await this.runAction('scroll', async () => {
      const resolved = resolveScrollTarget(this.feed, target);
      if (resolved === undefined) return viewport();
      return this.targeted(target, async (node, observation) => {
        await this.send((session) => session.perform(node.ref, { kind: 'swipe', direction, ...SWIPE }, this.accounting.actionOperation()));
        return {
          name: 'scroll',
          direction,
          node,
          ...(node.rect === undefined ? {} : { spans: viewportShare(node.rect, observation.viewport) }),
        };
      }, resolved);
    });
  }

  private async scrollUntil(text: string, direction: unknown, list: ExecutorTarget | undefined): Promise<void> {
    if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_SCROLL_UNTIL_TEXT_CHARS) {
      throw new TestError('INVALID_ARGUMENT', `scroll to a text requires the text to reach, up to ${String(MAX_SCROLL_UNTIL_TEXT_CHARS)} characters`);
    }
    requireScrollDirection(direction);
    const needle = normalizeReading(text);
    const notFound = (why: string) => new TestError('LOCATOR_NOT_FOUND', `nothing reading ${JSON.stringify(text)} came into view ${why}`);
    const recording = this.options.recording?.();
    await this.runAction('scrollUntil', async () => {
      let observation = this.feed.requireLatest();
      const startedAt = Date.now();
      let paged: PagedList = {};
      let previous: PageReading | undefined;
      let still = 0;
      let stale = 0;
      let intoViewGaveUp = false;
      let within = list;
      let screens = 0;
      const reached = async ({ ref }: SemanticNode, seen: AgentObservation): Promise<RecordableAction> => {
        const node = seen.kind === 'semantic' ? seen.nodes.get(ref.id) : undefined;
        const found = node === undefined || seen.kind !== 'semantic' ? undefined : await recording?.locate({ node, observation: seen });
        return { name: 'scrollUntil', text, direction, screens, durationMs: Date.now() - startedAt, ...paged, found };
      };
      const readFound = (seen: AgentObservation) => {
        if (seen.kind !== 'semantic') return undefined;
        const scope = within === undefined ? undefined : this.scrollTargetOrLost(within)?.node;
        return nodeReading(seen, needle, scope);
      };
      for (;;) {
        const found = readFound(observation);
        if (found !== undefined) {
          if (!this.verbs.has('scrollTo') || intoViewGaveUp) {
            if (isInViewport(found.rect, observation.viewport)) return reached(found, observation);
          } else {
            const operation = this.accounting.actionOperation();
            try {
              await this.session.perform(found.ref, { kind: 'scrollIntoView' }, { ...operation, timeoutMs: Math.min(operation.timeoutMs, SCROLL_INTO_VIEW_LIMIT_MS) });
            } catch (cause) {
              this.accounting.checkpoint(cause);
              const engineError = asEngineError(cause);
              if (engineError?.code === 'NODE_STALE' && engineError.retryable && stale < MAX_STALE_RELOCATIONS) {
                stale += 1;
                observation = await this.feed.look('raw');
                continue;
              }
              if (mayHaveCommitted(cause) || !scrollIntoViewGaveUp(cause)) throw cause;
              intoViewGaveUp = true;
              observation = await this.feed.look('raw');
              this.accounting.checkpoint();
              continue;
            }
            if (isInViewport(found.rect, observation.viewport)) return reached(found, observation);
            observation = await this.feed.look('raw');
            const again = readFound(observation);
            if (again !== undefined && isInViewport(again.rect, observation.viewport)) return reached(again, observation);
          }
        }
        if (screens >= MAX_SCROLL_UNTIL_SCREENS) throw notFound(`within ${String(MAX_SCROLL_UNTIL_SCREENS)} screens ${direction}`);
        const reading = observation.kind === 'semantic' ? readPage(observation) : undefined;
        still = reading !== undefined && previous !== undefined && !pageMoved(previous, reading) ? still + 1 : 0;
        if (still >= SCROLL_UNTIL_STILL_PAGES) throw notFound(`before the screen stopped moving ${direction}, after ${String(screens)} screens`);
        if (still >= SCROLL_UNTIL_WRONG_LIST_PAGES && within !== undefined) {
          within = undefined;
          still = 0;
        }
        previous = reading;
        const turned = await this.page(direction, within);
        paged = turned.paged;
        within = turned.within;
        observation = await this.readScrolledPage(previous);
        screens += 1;
      }
    });
  }

  private async readScrolledPage(previous: PageReading | undefined): Promise<AgentObservation> {
    const landed = (seen: AgentObservation): boolean =>
      previous !== undefined && seen.kind === 'semantic' && pageLanded(previous, readPage(seen));
    const stillThere = (seen: AgentObservation): boolean =>
      previous !== undefined && seen.kind === 'semantic' && !pageMoved(previous, readPage(seen));
    let observation = await this.feed.look('held-still', landed);
    const beatEnds = Date.now() + HELD_STILL_MS;
    while (stillThere(observation) && this.accounting.remainingMs() > SETTLE_POLL_MS) {
      const pause = Math.min(SETTLE_POLL_MS, beatEnds - Date.now());
      if (pause <= 0) break;
      await sleep(pause, this.accounting.signal);
      observation = await this.feed.look('raw');
    }
    return observation;
  }

  private async page(
    direction: ScrollDirection,
    list: ExecutorTarget | undefined,
  ): Promise<{ paged: PagedList; within: ExecutorTarget | undefined }> {
    const resolved = list === undefined ? undefined : this.scrollTargetOrLost(list);
    const swipe = { kind: 'swipe', direction, ...SCROLL_STEP } as const;
    if (resolved === undefined) {
      const { session } = this;
      await this.watched(() => session.swipe(swipe, this.accounting.actionOperation()), true);
      return { paged: {}, within: undefined };
    }
    const { node, observation } = resolved;
    const placed = await this.placementOf(resolved);
    const { session } = this;
    await this.watched(() => session.perform(node.ref, swipe, this.accounting.actionOperation()), true);
    return { paged: { node, ...placed, ...(node.rect === undefined ? {} : { spans: viewportShare(node.rect, observation.viewport) }) }, within: list };
  }

  private scrollTargetOrLost(list: ExecutorTarget): Resolved | undefined {
    try {
      return resolveScrollTarget(this.feed, list);
    } catch (cause) {
      if (cause instanceof AgentError && cause.code === 'LOCATOR_NOT_FOUND') return undefined;
      throw cause;
    }
  }

  private async navigate(url: string): Promise<void> {
    if (typeof url !== 'string' || url.trim() === '') {
      throw new TestError('INVALID_ARGUMENT', 'navigate requires a URL');
    }
    const trimmed = url.trim();
    refuseUrlCredentials(trimmed);
    await this.runAction('navigate', async () => {
      await this.send((session) => session.app.navigate(trimmed, this.accounting.operation()), false);
      return { name: 'navigate', url: appNavigation(trimmed, this.runtime.engine.session.baseUrl?.origin) };
    });
  }

  private declaredSecret(name: string): Secret {
    const secret = this.options.secrets.get(name);
    if (secret === undefined) {
      const declared = [...this.options.secrets.keys()].map((known) => `"${known}"`).join(', ');
      throw new AgentError(
        'POLICY_DENIED',
        `secret "${name}" was not declared in this step's params, which declare ${declared === '' ? 'no secrets' : declared}; ` +
          'type a value the step gives in plain text as ordinary text',
      );
    }
    return secret;
  }

  private runAction(name: GrammarActionName, body: () => Promise<RecordableAction>): Promise<void> {
    return this.queue.run(() => this.runActionNow(name, body));
  }

  private assertMutable(name: string): void {
    if (this.uncertain || this.options.locked?.() === true) {
      throw new AgentError('POLICY_DENIED', `${name} was refused: this step's actions may already have gone through, so it can only look now`);
    }
  }

  private assertAllowed(name: string): void {
    this.assertMutable(name);
    if (this.options.readOnly === true && !ASSERTION_ACTIONS.has(name)) {
      throw this.accounting.fatalize(new AgentError('POLICY_DENIED', `agent.assert cannot perform ${name}`));
    }
  }

  private async admit(name: string): Promise<void> {
    this.assertAllowed(name);
    this.accounting.reserveAction();
    await this.hooks.before();
    this.assertAllowed(name);
    this.options.recording?.().starts();
  }

  private async runActionNow(name: GrammarActionName, body: () => Promise<RecordableAction>): Promise<void> {
    await this.admit(name);
    const { redact } = this.runtime;
    let action: RecordableAction;
    try {
      action = await instrumentPhase(
        this.runtime,
        { api: this.accounting.api, kind: 'engine', phase: 'agent.action', name },
        body,
        (committed) => ({ detail: describeAction(committed, redact) }),
      );
    } catch (cause) {
      if (mayHaveCommitted(cause)) this.doubt();
      this.accounting.checkpoint(cause);
      throw cause;
    }
    this.options.recording?.().acted(action);
    const { changeWaitMs, look } = SETTLE_AFTER[action.name];
    if (action.name !== 'scrollUntil' || this.verbs.has('scrollTo')) this.feed.armChange(changeWaitMs);
    await this.hooks.after(() => this.feed.settleNow(look), (fields) => actionEvent(action, { ...fields, summary: describeAction(action, redact) }));
  }

  private commitTargeted(
    name: GrammarActionName,
    target: ExecutorTarget,
    perform: (node: RedactedNode) => Promise<RecordableAction>,
  ): Promise<void> {
    return this.runAction(name, () => this.targeted(target, perform));
  }

  private async targeted(
    target: ExecutorTarget,
    perform: (node: RedactedNode, observation: SemanticAgentObservation) => Promise<RecordableAction>,
    resolved = this.feed.resolve(target),
  ): Promise<RecordableAction> {
    let { node, observation } = resolved;
    const sightings: [Resolved, ...Resolved[]] = [resolved];
    for (let relocations = 0; ; relocations += 1) {
      try {
        const placed = await this.placementOf({ node, observation });
        return { ...(await perform(node, observation)), ...placed };
      } catch (cause) {
        const engineError = asEngineError(cause);
        if (engineError?.code !== 'NODE_STALE' || !engineError.retryable) throw cause;
        const relocated = relocations < MAX_STALE_RELOCATIONS ? await this.feed.relocate(sightings) : undefined;
        if (relocated === undefined) {
          throw new AgentError('LOCATOR_NOT_FOUND', 'the target node left the screen before the action reached it', { cause });
        }
        sightings.push(relocated);
        ({ node, observation } = relocated);
      }
    }
  }

  private async placementOf(resolved: Resolved): Promise<Placement> {
    const { node, observation } = resolved;
    const within = containerKey(node.ref.id, observation.nodes, observation.parents);
    const locator = await this.options.recording?.().locate(resolved);
    return { ...(within === undefined ? {} : { within }), ...(locator === undefined ? {} : { locator }) };
  }

  private pointHandle(observation: AgentObservation, under: RedactedNode | undefined): Omit<PlacedPoint, 'point'> {
    if (under === undefined || observation.kind !== 'semantic' || under.ref.id === observation.tree.ref.id) return {};
    const within = containerKey(under.ref.id, observation.nodes, observation.parents);
    return { under, ...(within === undefined ? {} : { within }) };
  }

  private policyHost() {
    return { recordPolicy: (policy: string, decision: 'allowed' | 'denied', code?: string) => recordPolicyEvent(this.runtime.steps, policy, decision, code) };
  }

}
