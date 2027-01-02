import { EngineError, SCROLL_STEP, type EngineCall, type LocatorAction, type ScrollDirection, type ScrollEdge, type ViewportSize } from '@e2e-dev/core/engine';
import { cancelled } from './errors.ts';
import { picksByPosition, resolveExpression } from './locate.ts';
import { scrollBoxAt, scrollBoxOf, scrollerBeside, startClear, type ProjectedNode } from './nodes.ts';
import type { MobileOptions } from './options.ts';
import { bindNode, looksLike, refind, scrolledTo, type NodeBinding, type Screen, type ScreenRead } from './screen.ts';
import { above, clipTo, dragToEdge, EDGE_DIRECTION, regionSignature, showsEdge } from './scroll-to.ts';
import { centreOf, centringDrags, contains, dragWithin, measuresInDp, notActionable, sameRect, sleep, startAboveGestures, startInsideBackEdges, swipeDrags, underKeyboard, type Drag, type InputBudget } from './support.ts';
import type { SurfaceHost } from './surface-rest.ts';
import type { Point, Rect } from './wire.ts';

const LEAST_PROGRESS = 0.05;

export type SwipeAction = Extract<LocatorAction, { kind: 'swipe' }>;

interface EdgeDrag {
  readonly durationMs: number;
  readonly gapMs: number;
}

const SLOW_EDGE_DRAG: EdgeDrag = { durationMs: 300, gapMs: 0 };

const EDGE_DRAG: Readonly<Record<MobileOptions['platform'], EdgeDrag>> = {
  ios: { durationMs: 60, gapMs: 150 },
  android: { durationMs: 32, gapMs: 0 },
};

function goneFromScreen(entry: NodeBinding): EngineError {
  return new EngineError('NODE_STALE', `node ${entry.id} is gone from the screen; re-resolve`, { retryable: true });
}

function scrollRegion(bounds: Rect | undefined, viewport: ViewportSize, read: ScreenRead, target: string): Rect {
  const rect = bounds === undefined ? undefined : clipTo(bounds, viewport);
  if (rect === undefined || rect.width < 1 || rect.height < 1) throw notActionable(`${target} has no bounds on screen to scroll within`);
  const region = above(rect, read.keyboardTop);
  if (region.height < 1) throw notActionable(`the soft keyboard covers ${target}; dismiss it first`);
  return region;
}

function edgeBounds(entry: NodeBinding, { index, read }: Screen, recheck: boolean): Rect | undefined {
  const found = refind(entry, index);
  if (found === undefined) throw goneFromScreen(entry);
  const unchanged = read.complete && read.layout === entry.read.layout && read.keyboardVisible === entry.read.keyboardVisible && sameRect(found.node.rect, entry.node.rect);
  if (recheck && !unchanged) {
    throw new EngineError('NODE_STALE', 'the screen changed after the transition check; re-resolve', { retryable: true });
  }
  return found.node.rect;
}

function edgeScroller(index: readonly ProjectedNode[], region: Rect, whole: Drag, edge: ScrollEdge, direction: ScrollDirection): ProjectedNode | undefined {
  const atStart = scrollBoxAt(index, whole, direction);
  if (edge === 'left' || edge === 'right') return atStart?.entry;
  const atStartHasMore = atStart !== undefined && (edge === 'top' ? atStart.hiddenAbove : atStart.hiddenBelow);
  if (atStartHasMore) return atStart.entry;
  const atCentre = scrollBoxAt(index, centreOf(region), direction);
  if (atCentre === undefined || atCentre.height < region.height / 2) return atStart?.entry;
  const atCentreHasMore = edge === 'top' ? atCentre.hiddenAbove : atCentre.hiddenBelow;
  const wrapperToScroller = atStart !== undefined && !atStart.entry.raw.scrollable && atCentre.entry.raw.scrollable;
  return atStart === undefined || atCentreHasMore || wrapperToScroller ? atCentre.entry : atStart.entry;
}

function clearStarts(drag: Drag, region: Rect, scroller: ProjectedNode | undefined, { index, read: { gestureTop, backEdgeSpan } }: Pick<Screen, 'index' | 'read'>, what: string): Drag[] {
  const start = startInsideBackEdges(startAboveGestures(drag, region, gestureTop, what), region, backEdgeSpan);
  return scroller === undefined ? [start] : startClear(start, above(region, gestureTop), scroller, index);
}

interface Centring {
  readonly region: Rect;
  readonly drags: readonly Drag[];
  readonly covered: boolean;
}

function isInView({ node: { rect } }: ProjectedNode, region: Rect): boolean {
  return rect !== undefined && rect.y + rect.height > region.y && rect.y < region.y + region.height;
}

function fromMiddle({ node: { rect } }: ProjectedNode, region: Rect): number {
  return rect === undefined ? Infinity : Math.abs(centreOf(rect).y - centreOf(region).y);
}

function isBehindPart(point: Point, region: Rect, scroller: ProjectedNode, index: readonly ProjectedNode[]): boolean {
  const middle = centreOf(region);
  const isModal = ({ kind, raw }: ProjectedNode): boolean =>
    MODAL_KINDS.has(kind) && !raw.onKeyboard && !raw.invisible && raw.touchable !== false && raw.rect.width > 0 && raw.rect.height > 0 && contains(raw.rect, middle);
  if (index.slice(scroller.subtreeEnd).some(isModal)) return false;
  return [-1, 1].some((dy) => startClear({ ...point, dx: 0, dy }, region, scroller, index)[0]?.y !== point.y);
}

function clearOfKeyboard(box: Rect, target: Rect, viewport: ViewportSize, keyboard: Rect | undefined, keyboardTop: number | undefined): Rect {
  const shown = clipTo(target, viewport);
  if (keyboard !== undefined && shown.width > 0) {
    if (shown.x + shown.width <= keyboard.x) {
      const width = Math.min(box.x + box.width, keyboard.x) - box.x;
      if (width >= 1) return { ...box, width };
    }
    if (keyboard.x + keyboard.width <= shown.x) {
      const left = Math.max(box.x, keyboard.x + keyboard.width);
      const width = box.x + box.width - left;
      if (width >= 1) return { ...box, x: left, width };
    }
  }
  return above(box, keyboardTop);
}

const MODAL_KINDS: ReadonlySet<string> = new Set(['window', 'alert', 'sheet', 'dialog', 'popover']);

const ANDROID_SYSTEM_UI = 'com.android.systemui';
const MODAL_MIN_SIDE = 40;
const MODAL_MAX_SHARE = 0.9;
const MODAL_INSET_WIDTH = 0.95;
const MODAL_TOP_INSET = 0.1;
const TASKBAR_MAX_SHARE = 0.2;

interface ModalWindow {
  readonly windowId: string;
  readonly rect: Rect;
}

function modalWindow(screen: Screen, platform: MobileOptions['platform']): ModalWindow | undefined {
  if (platform !== 'android') return undefined;
  const { viewport, capture: { raw } } = screen;
  const windows = new Map<string, { minX: number; minY: number; maxX: number; maxY: number; hittable: boolean; foreign: boolean }>();
  for (const node of raw.nodes) {
    if (node.onKeyboard || node.behind || node.bundleId === ANDROID_SYSTEM_UI || node.windowId === undefined) continue;
    let entry = windows.get(node.windowId);
    if (entry === undefined) {
      entry = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, hittable: false, foreign: node.bundleId !== undefined && node.bundleId !== raw.appBundleId };
      windows.set(node.windowId, entry);
    }
    if (node.invisible) continue;
    if (node.hittable) entry.hittable = true;
    const { x, y, width, height } = node.rect;
    if (width > 0 && height > 0) {
      if (x < entry.minX) entry.minX = x;
      if (y < entry.minY) entry.minY = y;
      if (x + width > entry.maxX) entry.maxX = x + width;
      if (y + height > entry.maxY) entry.maxY = y + height;
    }
  }
  const edgeX = viewport.width * TASKBAR_MAX_SHARE;
  const edgeY = viewport.height * TASKBAR_MAX_SHARE;
  for (const [id, { foreign, minX, minY, maxX }] of windows) {
    const atEdge = minY >= viewport.height - edgeY || minX >= viewport.width - edgeX || maxX <= edgeX;
    if (foreign && Number.isFinite(minX) && atEdge) windows.delete(id);
  }
  const hittable = [...windows.entries()].filter(([, w]) => w.hittable && Number.isFinite(w.minX));
  if (hittable.length !== 1) return undefined;
  const [windowId, only] = hittable[0]!;
  const rect = clipTo({ x: only.minX, y: only.minY, width: only.maxX - only.minX, height: only.maxY - only.minY }, viewport);
  if (rect.width < MODAL_MIN_SIDE || rect.height < MODAL_MIN_SIDE) return undefined;
  if (rect.width >= viewport.width * MODAL_MAX_SHARE && rect.height >= viewport.height * MODAL_MAX_SHARE) return undefined;
  const hasCoveredWindow = windows.size > 1;
  const insetLikePopup = rect.width < viewport.width * MODAL_INSET_WIDTH || rect.y > viewport.height * MODAL_TOP_INSET;
  if (!hasCoveredWindow && !insetLikePopup) return undefined;
  return { windowId, rect };
}

function windowIndex(index: readonly ProjectedNode[], windowId: string | undefined): readonly ProjectedNode[] {
  return windowId === undefined ? index : index.filter((entry) => entry.raw.windowId === windowId);
}

export class SurfaceScroll {
  constructor(private readonly host: SurfaceHost) {}

  async fullScreen(operation: EngineCall, input: InputBudget): Promise<Screen> {
    const latest = this.host.settings.interactiveSnapshots ? undefined : this.host.rest.reusable;
    return latest ?? this.host.readScreen(operation, input);
  }

  screenDrags(screen: Screen, action: SwipeAction): Drag[] {
    const modal = modalWindow(screen, this.host.options.platform);
    const bounds = modal?.rect ?? { x: 0, y: 0, ...screen.viewport };
    const scoped = windowIndex(screen.index, modal?.windowId);
    const container = scrollBoxAt(scoped, centreOf(bounds), action.direction);
    const region = scrollRegion(container ?? bounds, screen.viewport, screen.read, 'the screen');
    const drags = swipeDrags(region, action.direction, action.distance);
    return drags.flatMap((drag) => clearStarts(drag, region, drag.dy === 0 ? undefined : container?.entry, { index: scoped, read: screen.read }, 'the screen'));
  }

  async swipeNode(target: NodeBinding, action: SwipeAction, input: InputBudget, signal: AbortSignal): Promise<void> {
    const { rect } = target.node;
    if (rect === undefined) throw notActionable(`node ${target.id} has no bounds to swipe within`);
    const region = scrollRegion(rect, target.viewport, target.read, `node ${target.id}`);
    const index = this.host.rest.reusable?.index ?? [];
    const scroller = refind(target, index);
    const drags = swipeDrags(region, action.direction, action.distance);
    const clear = drags.flatMap((drag) => clearStarts(drag, region, scroller, { index, read: target.read }, `node ${target.id}`));
    await this.pan(clear, action.durationMs, input, signal);
  }

  async pan(drags: readonly Drag[], durationMs: number, input: InputBudget, signal: AbortSignal): Promise<void> {
    const driver = this.host.link.requireDriver();
    const needed = drags.length * durationMs;
    const remaining = input.remainingMs();
    if (!input.hasSent && needed >= remaining) {
      const short = new EngineError('OPERATION_TIMEOUT', `the swipe's drags take ${needed} ms, but only ${Math.max(0, Math.floor(remaining))} ms of its timeout remain`, { retryable: false });
      throw new EngineError('OPERATION_TIMEOUT', `${short.message}. Nothing was sent.`, { retryable: false, cause: short });
    }
    for (const { x, y, dx, dy } of drags) {
      if (signal.aborted) throw cancelled('swipe cancelled');
      await input.swipe((call) => driver.swipe({ from: { x, y }, to: { x: x + dx, y: y + dy }, durationMs }, call), durationMs);
    }
  }

  async centre(target: NodeBinding, operation: EngineCall, input: InputBudget, clearCover = true): Promise<void> {
    await this.centreDown(target, operation, input, clearCover);
    await this.centreAcross(target, operation, input);
  }

  private async centreAcross(target: NodeBinding, operation: EngineCall, input: InputBudget): Promise<void> {
    const { rest } = this.host;
    let last = Infinity;
    for (;;) {
      const screen = await this.fullScreen(operation, input);
      const [found] = this.placesOf(target, screen);
      if (found?.node.rect === undefined) return;
      const point = centreOf(found.node.rect);
      const scroller = scrollerBeside(point, found, screen.viewport.width, screen.keyboard);
      if (scroller !== undefined && bindNode(scroller, screen).aim?.blocked === 'covered') return;
      const box = scroller?.node.rect;
      const region = box === undefined ? undefined : above(clipTo(box, screen.viewport), screen.read.keyboardTop);
      if (region === undefined || region.width < 1 || region.height < 1) return;
      const offset = point.x - (region.x + region.width / 2);
      if (last - Math.abs(offset) < region.width * LEAST_PROGRESS) return;
      last = Math.abs(offset);
      const drags = swipeDrags(region, offset > 0 ? 'right' : 'left', Math.min(last / region.width, 1))
        .map((drag) => startInsideBackEdges(startAboveGestures(drag, region, screen.read.gestureTop, `the container of node ${target.id}`), region, screen.read.backEdgeSpan));
      await this.pan(drags, SCROLL_STEP.durationMs, input, operation.signal);
      rest.noteGesture(operation);
      await rest.settleScreen(input, operation.signal, target.inWebPage);
    }
  }

  private async centreDown(target: NodeBinding, operation: EngineCall, input: InputBudget, clearCover: boolean): Promise<void> {
    const { rest } = this.host;
    let screen = await this.fullScreen(operation, input);
    let found = refind(target, screen.index);
    if (found === undefined) throw goneFromScreen(target);
    const entry = bindNode(found, screen, target.locatedBy);
    let centring = this.centring(found, screen);
    if (centring === undefined) {
      if (this.host.options.platform === 'ios' && found.behindKeyboard) throw notActionable(underKeyboard(`node ${target.id}`));
      return;
    }
    if (centring.drags.length === 0 && isInView(found, centring.region)) return;
    let left = isInView(found, centring.region) ? fromMiddle(found, centring.region) : Infinity;
    let finishing = false;
    for (;;) {
      const current: Centring = centring;
      const { region, drags } = current;
      const before = regionSignature(screen.index, region);
      if (drags.length > 0) {
        await this.pan(drags, SCROLL_STEP.durationMs, input, operation.signal);
        rest.noteGesture(operation);
        await rest.settleScreen(input, operation.signal, entry.inWebPage);
        screen = await this.fullScreen(operation, input);
      }
      const places = this.placesOf(entry, screen);
      const shown = places.filter((place) => isInView(place, region));
      if (shown[0] !== undefined) {
        if (clearCover) {
          const last = left;
          left = fromMiddle(shown[0], region);
          const next: Centring | undefined = last - left < region.height * LEAST_PROGRESS ? undefined : this.uncovering(shown, screen);
          if (next !== undefined) {
            centring = next;
            continue;
          }
        }
        if (finishing || drags.length === 0 || regionSignature(screen.index, region) === before) return;
        const more = this.centring(shown[0], screen);
        const neededMs = more === undefined ? 0 : more.drags.length * SCROLL_STEP.durationMs + 500;
        if (more === undefined || more.covered || more.drags.length === 0 || input.remainingMs() <= neededMs) return;
        finishing = true;
        centring = more;
        continue;
      }
      [found] = places;
      if (found === undefined && !screen.read.complete) return;
      centring = found === undefined ? undefined : this.centring(found, screen);
      if (centring === undefined && found?.node.rect !== undefined && scrollBoxOf(found, screen.viewport.height, screen.keyboard) === undefined) {
        if (this.host.options.platform === 'ios' && found.behindKeyboard) throw notActionable(underKeyboard(`node ${target.id}`));
        return;
      }
      if (centring === undefined || regionSignature(screen.index, region) === before) {
        throw notActionable(`node ${target.id} is still out of view after its container was scrolled`);
      }
    }
  }

  onlyPlaceOf(entry: NodeBinding, index: readonly ProjectedNode[]): ProjectedNode | undefined {
    const places = this.placesOf(entry, { index });
    const views = entry.viewId === undefined ? places : index.filter((candidate) => candidate.raw.viewId === entry.viewId && looksLike(entry, candidate));
    return places.length === 1 && views.length === 1 && views[0] === places[0] ? places[0] : undefined;
  }

  private placesOf(entry: NodeBinding, { index }: Pick<Screen, 'index'>): readonly ProjectedNode[] {
    const { locatedBy } = entry;
    if (locatedBy === undefined || picksByPosition(locatedBy)) return scrolledTo(entry, index, () => true);
    const matches = resolveExpression(locatedBy, index, this.host.options.platform);
    const [match] = matches.length === 1 ? matches : [];
    if (match !== undefined && looksLike(entry, match)) return matches;
    const places = scrolledTo(entry, index, (survivor) => matches.includes(survivor));
    return places.length === 0 && match !== undefined ? matches : places;
  }

  private centring(found: ProjectedNode, screen: Screen): Centring | undefined {
    const { options } = this.host;
    const { rect } = found.node;
    if (rect === undefined) return undefined;
    const container = scrollBoxOf(found, screen.viewport.height, screen.keyboard);
    if (container === undefined) return undefined;
    const region = clearOfKeyboard(clipTo(container, screen.viewport), rect, screen.viewport, screen.keyboard, screen.read.keyboardTop);
    if (region.width < 1 || region.height < 1) return undefined;
    const visible = {
      ...region,
      hiddenAbove: container.hiddenAbove || region.y > container.y + 1,
      hiddenBelow: container.hiddenBelow || region.y + region.height < container.y + container.height - 1,
    };
    const androidUnit = measuresInDp(options) ? 'dp' : 'px';
    const covered = container.hittable && this.isCovered(found, region, container.entry, screen);
    const drags = centringDrags(rect, visible, options.platform === 'ios' ? 'points' : androidUnit, covered);
    return { region, covered, drags: drags.flatMap((drag) => clearStarts(drag, region, container.entry, screen, 'the container of the node')) };
  }

  private uncovering(places: readonly ProjectedNode[], screen: Screen): Centring | undefined {
    const centrings = places.map((place) => this.centring(place, screen));
    return centrings.every((centring) => centring?.covered === true && centring.drags.length > 0) ? centrings[0] : undefined;
  }

  private isCovered(found: ProjectedNode, region: Rect, scroller: ProjectedNode, screen: Screen): boolean {
    const { aim } = bindNode(found, screen);
    if (aim === undefined || aim.blocked !== undefined) return aim?.blocked === 'covered';
    const { kind, platform } = this.host.link.requireDriver().session.device;
    return platform === 'ios' && kind === 'device' && contains(region, aim.point) && isBehindPart(aim.point, region, scroller, screen.index);
  }

  async toEdge(entry: NodeBinding | undefined, edge: ScrollEdge, operation: EngineCall, input: InputBudget, recheck = false): Promise<void> {
    const { options: { platform }, link, rest } = this.host;
    const { signal } = operation;
    const driver = link.requireDriver();
    const first = await this.host.readScreen(operation, input);
    const modal = entry === undefined ? modalWindow(first, platform) : undefined;
    const label = entry === undefined ? 'the screen' : `node ${entry.id}`;
    const bounds = entry === undefined ? (modal?.rect ?? { x: 0, y: 0, ...first.viewport }) : edgeBounds(entry, first, recheck);
    const direction = EDGE_DIRECTION[edge];
    const { seesFrames } = link;
    const { durationMs, gapMs } = seesFrames ? EDGE_DRAG[platform] : SLOW_EDGE_DRAG;
    const planFor = (screen: Screen) => {
      const nextRegion = scrollRegion(bounds, screen.viewport, screen.read, label);
      const whole = dragWithin(nextRegion, direction, 0.5);
      const scoped = windowIndex(screen.index, modal?.windowId);
      const scroller = entry === undefined ? edgeScroller(scoped, nextRegion, whole, edge, direction) : refind(entry, screen.index);
      const shownPart = scroller?.node.rect === undefined ? nextRegion : above(clipTo(scroller.node.rect, screen.viewport), screen.read.keyboardTop);
      const drag = entry === undefined && !contains(shownPart, whole) && shownPart.width >= 1 && shownPart.height >= 1
        ? dragWithin(shownPart, direction, 0.5)
        : whole;
      const [clear = drag] = clearStarts(drag, shownPart, scroller, { index: scoped, read: screen.read }, label);
      const { x, y, dx, dy } = clear;
      return { region: nextRegion, swipe: { from: { x, y }, to: { x: x + dx, y: y + dy }, durationMs }, dx, dy };
    };
    let plan = planFor(first);
    let lastKeyboardTop = first.read.keyboardTop;
    const signature = ({ index, read }: Screen): string | undefined => (read.complete ? regionSignature(windowIndex(index, modal?.windowId), plan.region) : undefined);
    let shown = first;
    const frames = { cameToRest: (limitMs: number) => rest.cameToRestAtEdge(limitMs, input) };
    await dragToEdge({
      holdMs: durationMs + gapMs,
      dragLength: Math.max(Math.abs(plan.dx), Math.abs(plan.dy)),
      along: plan.dy === 0 ? 'x' : 'y',
      springs: platform === 'ios',
      drag: async (count) => {
        for (let sent = 0; sent < count; sent += 1) {
          if (signal.aborted) throw cancelled('scrollTo cancelled');
          await input.swipe((call) => driver.swipe(plan.swipe, call), durationMs);
          if (gapMs > 0) await sleep(gapMs, signal);
        }
      },
      read: async () => {
        shown = await this.host.readScreen(operation, input);
        if (shown.read.keyboardTop !== lastKeyboardTop) {
          lastKeyboardTop = shown.read.keyboardTop;
          plan = planFor(shown);
        }
        return signature(shown);
      },
      showsEdge: () => showsEdge(windowIndex(shown.index, modal?.windowId), plan.region, edge),
      ...(seesFrames ? { frames } : {}),
      remainingMs: () => input.remainingMs(),
      wait: (ms) => sleep(ms, signal),
    }, signature(first));
  }
}
