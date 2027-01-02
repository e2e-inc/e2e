import type { LocatorExpression, SemanticNode, ViewportSize } from '@e2e-dev/core/engine';
import { keyboardShownIn, typesIntoNode } from './keyboard.ts';
import { isPicker, isScrolledAway, isScrolledOut, isWithin, keyboardBand, mayTakeText, menuTriggerOf, projectSnapshot, rectOf, type ProjectedNode, type ProjectedSnapshot } from './nodes.ts';
import { obj } from './objects.ts';
import { clipTo } from './scroll-to.ts';
import { centreOf, clearOfBackEdges, contains, sameRect, startsGesture, type HorizontalSpan } from './support.ts';
import type { NodeTarget, Point, RawSnapshot, Rect } from './wire.ts';

export interface Capture {
  readonly raw: RawSnapshot;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly action: number;
  readonly focusRead?: 'transition' | 'settled' | undefined;
}

export interface ScreenRead {
  readonly startedAt: number;
  readonly durationMs: number;
  readonly action: number;
  readonly complete: boolean;
  readonly layout: string;
  readonly cast: string;
  readonly keyboardVisible: boolean;
  readonly keyboardTop: number | undefined;
  readonly gestureTop: number | undefined;
  readonly backEdgeSpan: HorizontalSpan | undefined;
}

export interface Screen extends ProjectedSnapshot {
  readonly capture: Capture;
  readonly read: ScreenRead;
  readonly stage: Stage | undefined;
  readonly keyboard: Rect | undefined;
}

export function readScreen(capture: Capture, mintId: () => string): Screen {
  const { raw, startedAt, durationMs, action } = capture;
  const { viewport } = raw;
  const shown = raw.keyboard.state === 'visible' ? raw.keyboard.frame : undefined;
  const drawn = shown ?? keyboardBand(raw.nodes, viewport);
  const keyboard = raw.keyboard.state === 'unknown' ? drawn : shown;
  const projection = projectSnapshot(raw.nodes, { mintId, viewport, keyboard, app: raw.appBundleId, appName: raw.appName });
  return {
    ...projection,
    capture,
    keyboard,
    stage: stageOf(raw),
    read: {
      startedAt,
      durationMs,
      action,
      complete: !raw.truncated,
      ...layoutOf(projection.index),
      keyboardVisible: keyboardShownIn(raw) === true,
      keyboardTop: drawn?.y,
      gestureTop: raw.gestureTop,
      backEdgeSpan: clearOfBackEdges(projection.viewport, raw.gestureTop),
    },
  };
}

const KEYBOARD_WINDOWS: ReadonlySet<string | undefined> = new Set(['UITextEffectsWindow', 'UIRemoteKeyboardWindow']);

const DIALOGS: ReadonlySet<string> = new Set(['Sheet', 'Dialog']);

const CONTROLLER_HOLDER = 'UIViewControllerWrapperView';

export interface Stage {
  readonly controllers: string;
  readonly windows: string;
  readonly modals: string;
  readonly presented: boolean;
  readonly changing: boolean;
  readonly views?: ReadonlyMap<number, Rect>;
  readonly scrollers?: ReadonlyMap<number, Rect>;
  readonly inScrollers?: ReadonlyMap<number, number>;
}

export type StageChange = 'nothing' | 'screen' | 'unknown';

const ANDROID_SYSTEM_UI = 'com.android.systemui';

const KEPT_SHARE = 2 / 3;

const COVERING_WIDTH = 0.9;

const COVERING_HEIGHT = 0.4;
const BOX_MIN = 12;
const BOX_MAX = 48;
const PLAIN_VIEW_ROLES: ReadonlySet<string | undefined> = new Set(['other', 'group']);

export function stageChange(before: Stage | undefined, now: Stage | undefined, viewport: ViewportSize, afterGesture = false): StageChange {
  if (before === undefined || now === undefined || before.windows !== now.windows) return 'unknown';
  if (before.views !== undefined && now.views !== undefined) return keepsViews(before, before.views, now, now.views, viewport, afterGesture) ? 'nothing' : 'unknown';
  const modalChanged = afterGesture ? now.modals !== before.modals : now.presented;
  return modalChanged || now.controllers !== before.controllers ? 'screen' : 'nothing';
}

function insideStationary(view: number, inScrollers: ReadonlyMap<number, number> | undefined, stationary: ReadonlySet<number>): boolean {
  if (inScrollers === undefined) return false;
  let parent = inScrollers.get(view);
  let steps = inScrollers.size;
  while (parent !== undefined && steps > 0) {
    if (stationary.has(parent)) return true;
    parent = inScrollers.get(parent);
    steps -= 1;
  }
  return false;
}

function keepsViews(
  before: Stage,
  beforeViews: ReadonlyMap<number, Rect>,
  now: Stage,
  nowViews: ReadonlyMap<number, Rect>,
  { width, height }: ViewportSize,
  afterGesture: boolean,
): boolean {
  let stationary: Set<number> | undefined;
  if (afterGesture && before.scrollers !== undefined && now.scrollers !== undefined) {
    for (const [view, rect] of now.scrollers) {
      const was = before.scrollers.get(view);
      if (was !== undefined && sameRect(was, rect)) {
        stationary ??= new Set();
        stationary.add(view);
      }
    }
  }
  let beforeOutside = 0;
  if (stationary !== undefined) {
    for (const view of beforeViews.keys()) {
      if (!insideStationary(view, before.inScrollers, stationary)) beforeOutside += 1;
    }
  }
  const coversRect = (r: Rect): boolean => r.width >= width * COVERING_WIDTH && r.height >= height * COVERING_HEIGHT;
  let allKept = 0;
  let outsideKept = 0;
  for (const [view, rect] of nowViews) {
    const insideNow = stationary !== undefined && insideStationary(view, now.inScrollers, stationary);
    const was = beforeViews.get(view);
    if (was !== undefined) {
      allKept += 1;
      if (!insideNow && stationary !== undefined && !insideStationary(view, before.inScrollers, stationary)) outsideKept += 1;
    }
    const moved = was === undefined || was.x !== rect.x || was.y !== rect.y;
    if (coversRect(rect) && (insideNow ? was === undefined || !coversRect(was) : moved)) return false;
  }
  if (allKept >= beforeViews.size * KEPT_SHARE) return true;
  return stationary !== undefined && beforeOutside > 0 && outsideKept >= beforeOutside * KEPT_SHARE;
}

function androidStage({ nodes, keyboard }: RawSnapshot): Stage | undefined {
  const views = new Map<number, Rect>();
  const scrollers = new Map<number, Rect>();
  const inScrollers = new Map<number, number>();
  const openScrollers: { readonly depth: number; readonly viewId: number }[] = [];
  const openPagers: number[] = [];
  const windows = new Set<string>();
  for (const { depth, role, viewId, windowId, onKeyboard, invisible, bundleId, scrollable, rect } of nodes) {
    while ((openScrollers.at(-1)?.depth ?? -1) >= depth) openScrollers.pop();
    while ((openPagers.at(-1) ?? -1) >= depth) openPagers.pop();
    if (onKeyboard) continue;
    if (windowId !== undefined) windows.add(windowId);
    if (viewId !== undefined && !invisible && bundleId !== ANDROID_SYSTEM_UI) {
      views.set(viewId, rect);
      const pagerDepth = openPagers.at(-1);
      const enclosing = openScrollers.at(-1);
      const activeScroller = enclosing !== undefined && (pagerDepth === undefined || enclosing.depth > pagerDepth) ? enclosing : undefined;
      if (activeScroller === undefined) inScrollers.delete(viewId);
      else if (!openScrollers.some((ancestor) => ancestor.viewId === viewId)) inScrollers.set(viewId, activeScroller.viewId);
      if (role.includes('ViewPager')) {
        openPagers.push(depth);
      } else if (scrollable && !(pagerDepth !== undefined && depth === pagerDepth + 1 && role.includes('RecyclerView'))) {
        scrollers.set(viewId, rect);
        openScrollers.push({ depth, viewId });
      }
    }
  }
  if (views.size === 0) return undefined;
  return {
    controllers: '',
    windows: [keyboard.state, ...windows].join(' '),
    modals: '',
    presented: false,
    changing: false,
    views,
    ...(scrollers.size > 0 ? { scrollers } : {}),
    ...(inScrollers.size > 0 ? { inScrollers } : {}),
  };
}

function stageOf(raw: RawSnapshot): Stage | undefined {
  return raw.unit === 'pt' ? iosStage(raw) : androidStage(raw);
}

function iosStage({ nodes }: RawSnapshot): Stage | undefined {
  const controllers: string[] = [];
  const windows: string[] = [];
  const open: { readonly depth: number; readonly holdsControllers: boolean; readonly modalAt?: number; children: number }[] = [];
  const modals: string[] = [];
  const finishOpen = (minDepth: number): void => {
    while ((open.at(-1)?.depth ?? -1) >= minDepth) {
      const closed = open.pop();
      if (closed?.modalAt !== undefined && closed.children === 0) modals[closed.modalAt] += '\u0000empty';
    }
  };
  let identified = false;
  let changing = false;
  for (const { depth, role, subrole, label, identifier, windowId, behind } of nodes) {
    if (behind === true) break;
    finishOpen(depth);
    const parent = open.at(-1);
    const isFirst = (parent?.children ?? 0) === 0;
    if (parent !== undefined) parent.children += 1;
    identified ||= windowId !== undefined;
    let modalAt: number | undefined;
    if (DIALOGS.has(role)) modals.push([role, identifier ?? '', label ?? ''].join('\u0000'));
    if (windowId !== undefined && parent?.holdsControllers === true) {
      controllers.push(windowId);
      changing ||= !isFirst;
    } else if (role === 'Alert') {
      modals.push([role, identifier ?? '', label ?? ''].join('\u0000'));
    } else if (role === 'Window' && !KEYBOARD_WINDOWS.has(subrole)) {
      windows.push(role);
      if (windows.length > 1) modalAt = modals.push(role) - 1;
    } else if (windowId !== undefined) {
      if (isFirst) windows.push(windowId);
      else modalAt = modals.push(windowId) - 1;
    }
    open.push({ depth, holdsControllers: subrole === CONTROLLER_HOLDER, ...(modalAt !== undefined ? { modalAt } : {}), children: 0 });
  }
  finishOpen(0);
  return identified ? { controllers: controllers.join(' '), windows: windows.join(' '), modals: modals.join('\n'), presented: modals.length > 0, changing } : undefined;
}

const footprints = new WeakMap<readonly ProjectedNode[], ReadonlyMap<string, string>>();

function footprintsOf(index: readonly ProjectedNode[]): ReadonlyMap<string, string> {
  const known = footprints.get(index);
  if (known !== undefined) return known;

  const boxes = new Map<string, string>();
  const seen = new Map<string, number>();
  const print = (kind: string, box: string): void => {
    const ordinal = seen.get(kind) ?? 0;
    seen.set(kind, ordinal + 1);
    boxes.set(`${kind}\u0000${ordinal}`, box);
  };
  for (const { onKeyboard, node: { role, testId, rect } } of index) {
    if (onKeyboard) continue;

    if (role === 'text') {
      if (testId !== undefined) print(`text ${testId}`, rect === undefined ? '' : ` ${Math.round(rect.x)},${Math.round(rect.y)}`);
    } else if (rect !== undefined) {
      print(`${role ?? ''} ${testId ?? ''}`, ` ${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)},${Math.round(rect.height)}`);
    }
  }
  footprints.set(index, boxes);
  return boxes;
}

function feedString(seed: number, text: string): number {
  let h = seed;
  for (let i = 0; i < text.length; i += 1) {
    h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  }
  return Math.imul(h ^ text.length, 0x85ebca6b);
}

function feedInt(seed: number, value: number): number {
  const h = Math.imul(seed ^ (value | 0), 0xc2b2ae35);
  return h ^ (h >>> 15);
}

function feedCoord(seed: number, value: number): number {
  if (!Number.isFinite(value)) {
    if (Number.isNaN(value)) return feedInt(seed, 0x7fc00000);
    return feedInt(seed, value > 0 ? 0x7f800000 : -0x7f800000);
  }
  const rounded = Math.round(value);
  const low = rounded | 0;
  const high = Math.floor(rounded / 0x100000000) | 0;
  return high === 0 || high === -1 ? feedInt(seed, low) : feedInt(feedInt(seed, low), high);
}

function mix32(h: number): number {
  let x = h ^ (h >>> 16);
  x = Math.imul(x, 0x7feb352d);
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b);
  return (x ^ (x >>> 16)) >>> 0;
}

function layoutOf(index: readonly ProjectedNode[]): Pick<ScreenRead, 'layout' | 'cast'> {
  let count = 0;
  let c0 = 0;
  let c1 = 0;
  let c2 = 0;
  let c3 = 0;
  let l0 = 0;
  let l1 = 0;
  let l2 = 0;
  let l3 = 0;
  for (const { onKeyboard, node: { role, testId, rect } } of index) {
    if (onKeyboard) continue;
    let k0: number;
    let k1: number;
    let k2: number;
    let k3: number;
    if (role === 'text') {
      if (testId === undefined) continue;
      k0 = feedString(0x811c9dc5 ^ 1, testId);
      k1 = feedString(0x9e3779b1 ^ 1, testId);
      k2 = feedString(0x85ebca77 ^ 1, testId);
      k3 = feedString(0xc2b2ae3d ^ 1, testId);
      count += 1;
      c0 = (c0 + mix32(k0)) | 0;
      c1 = (c1 + mix32(k1)) | 0;
      c2 = (c2 + mix32(k2)) | 0;
      c3 = (c3 + mix32(k3)) | 0;
      if (rect !== undefined) {
        k0 = feedCoord(feedCoord(k0, rect.x), rect.y);
        k1 = feedCoord(feedCoord(k1, rect.x), rect.y);
        k2 = feedCoord(feedCoord(k2, rect.x), rect.y);
        k3 = feedCoord(feedCoord(k3, rect.x), rect.y);
      } else {
        k0 = feedInt(k0, 0x55aa55aa);
        k1 = feedInt(k1, 0x55aa55aa);
        k2 = feedInt(k2, 0x55aa55aa);
        k3 = feedInt(k3, 0x55aa55aa);
      }
      l0 = (l0 + mix32(k0)) | 0;
      l1 = (l1 + mix32(k1)) | 0;
      l2 = (l2 + mix32(k2)) | 0;
      l3 = (l3 + mix32(k3)) | 0;
    } else if (rect !== undefined) {
      const roleKey = role ?? '';
      const idKey = testId ?? '';
      k0 = feedString(feedString(0x811c9dc5 ^ 2, roleKey), idKey);
      k1 = feedString(feedString(0x9e3779b1 ^ 2, roleKey), idKey);
      k2 = feedString(feedString(0x85ebca77 ^ 2, roleKey), idKey);
      k3 = feedString(feedString(0xc2b2ae3d ^ 2, roleKey), idKey);
      count += 1;
      c0 = (c0 + mix32(k0)) | 0;
      c1 = (c1 + mix32(k1)) | 0;
      c2 = (c2 + mix32(k2)) | 0;
      c3 = (c3 + mix32(k3)) | 0;
      k0 = feedCoord(feedCoord(feedCoord(feedCoord(k0, rect.x), rect.y), rect.width), rect.height);
      k1 = feedCoord(feedCoord(feedCoord(feedCoord(k1, rect.x), rect.y), rect.width), rect.height);
      k2 = feedCoord(feedCoord(feedCoord(feedCoord(k2, rect.x), rect.y), rect.width), rect.height);
      k3 = feedCoord(feedCoord(feedCoord(feedCoord(k3, rect.x), rect.y), rect.width), rect.height);
      l0 = (l0 + mix32(k0)) | 0;
      l1 = (l1 + mix32(k1)) | 0;
      l2 = (l2 + mix32(k2)) | 0;
      l3 = (l3 + mix32(k3)) | 0;
    }
  }
  return {
    layout: `${count}:${l0 >>> 0}:${l1 >>> 0}:${l2 >>> 0}:${l3 >>> 0}`,
    cast: `${count}:${c0 >>> 0}:${c1 >>> 0}:${c2 >>> 0}:${c3 >>> 0}`,
  };
}

function sameStage(before: Stage | undefined, now: Stage | undefined): boolean {
  if (before === undefined || now === undefined) return before === now;
  return before.windows === now.windows && before.controllers === now.controllers && before.presented === now.presented && !before.changing && !now.changing;
}

export function movedBetween(before: Screen, now: Screen): readonly string[] | undefined {
  if (!before.read.complete || !now.read.complete || before.read.cast !== now.read.cast || !sameStage(before.stage, now.stage)) return undefined;
  const was = footprintsOf(before.index);
  const moved: string[] = [];
  for (const [key, box] of footprintsOf(now.index)) {
    if (was.get(key) !== box) moved.push(key);
  }
  return moved;
}

export interface Aim {
  readonly point: Point;
  readonly target: NodeTarget;
  readonly blocked: 'covered' | 'off screen' | 'scrolled away' | 'under the keyboard' | undefined;
  readonly underAlert?: { readonly title: string | undefined };
  readonly inGestureStrip?: true;
  readonly cutOff?: true;
}

const IOS_SYSTEM = 'com.apple.springboard';

export interface SystemAlert {
  readonly entry: ProjectedNode;
  readonly title: string | undefined;
}

const systemAlerts = new WeakMap<readonly ProjectedNode[], SystemAlert | null>();

export function systemAlert(index: readonly ProjectedNode[]): SystemAlert | undefined {
  const cached = systemAlerts.get(index);
  if (cached !== undefined) return cached ?? undefined;
  let alertPos = -1;
  for (let i = index.length - 1; i >= 0; i -= 1) {
    const node = index[i]!;
    if (node.app === IOS_SYSTEM && node.node.role === 'alert' && rectOf(node.raw) !== undefined) {
      alertPos = i;
      break;
    }
  }
  if (alertPos === -1) {
    systemAlerts.set(index, null);
    return undefined;
  }
  const entry = index[alertPos]!;
  let title = entry.node.name?.trim();
  if (title === undefined || title === '') {
    title = undefined;
    const rootDepth = entry.raw.depth;
    for (let i = alertPos + 1; i < index.length; i += 1) {
      const candidate = index[i]!;
      if (candidate.raw.depth <= rootDepth) break;
      if (!isWithin(candidate, entry)) continue;
      const trimmed = candidate.node.name?.trim();
      if (trimmed !== undefined && trimmed !== '') {
        title = trimmed;
        break;
      }
    }
  }
  const found: SystemAlert = { entry, title };
  systemAlerts.set(index, found);
  return found;
}

export interface NodeBinding {
  readonly id: string;
  readonly app: string | undefined;
  readonly behind: boolean;
  readonly scrolledOut: boolean;
  readonly node: SemanticNode;
  readonly aim: Aim | undefined;
  readonly controlAim: Aim | undefined;
  readonly viewport: ViewportSize;
  readonly takesText: boolean;
  readonly hidesText: boolean;
  readonly inDialog: boolean;
  readonly inWebPage: boolean;
  readonly ordinal: number;
  readonly lookalikes: number;
  readonly unnamed: { readonly ordinal: number; readonly lookalikes: number };
  readonly content: string[] | undefined;
  readonly viewId: number | undefined;
  readonly read: ScreenRead;
  readonly locatedBy: LocatorExpression | undefined;
  readonly byTestId: boolean;
}

const DIALOG_ROLES: ReadonlySet<string | undefined> = new Set(['alert', 'alertdialog', 'dialog']);

function isInDialog(entry: ProjectedNode): boolean {
  for (let container = entry.parent; container !== undefined; container = container.parent) {
    if (DIALOG_ROLES.has(container.node.role)) return true;
  }
  return false;
}

function isInWebPage(entry: ProjectedNode): boolean {
  for (let container = entry.parent; container !== undefined; container = container.parent) {
    if (container.raw.role === 'android.webkit.WebView') return true;
  }
  return false;
}

export function bindNode(entry: ProjectedNode, screen: Screen, locatedBy?: LocatorExpression): NodeBinding {
  const { children: _children, ...node } = entry.node;
  const place = lookalikesIn(screen.index).places.get(entry);
  const unnamed = unnamedIn(screen.index).places.get(entry);
  const byTestId = locatedBy?.kind === 'query' && locatedBy.query.kind === 'testId' && named(entry, screen.index).length === 1;
  const box = boxOf(entry, screen.index);
  const content = hasOwnTestId(entry, screen.index) ? undefined : entry.content;
  const aim = box === undefined ? aimAt(entry, screen, undefined, byTestId) : aimAt(box, screen, obj({ ...targetIdentity(entry), byIdentifier: byTestId || undefined, content }));
  const trigger = menuTriggerOf(entry, screen.index);
  const control = trigger ?? controlOf(entry, screen.index);
  return {
    id: entry.id,
    app: entry.app,
    behind: entry.raw.behind === true,
    scrolledOut: isScrolledOut(entry),
    node,
    aim,
    controlAim: control === entry ? aim : aimAt(control, screen, trigger === undefined ? undefined : targetIdentity(entry)),
    viewport: screen.viewport,
    takesText: mayTakeText(entry.node) && !isPicker(entry),
    hidesText: entry.raw.secure,
    inDialog: isInDialog(entry),
    inWebPage: isInWebPage(entry),
    ordinal: place?.ordinal ?? -1,
    lookalikes: place?.group.length ?? 0,
    unnamed: { ordinal: unnamed?.ordinal ?? -1, lookalikes: unnamed?.group.length ?? 0 },
    content: entry.content,
    viewId: entry.raw.viewId,
    read: screen.read,
    locatedBy,
    byTestId,
  };
}

export function shownOnScreen(node: SemanticNode, viewport: ViewportSize): SemanticNode {
  const { rect } = node;
  if (rect === undefined) return node;
  const shown = clipTo(rect, viewport);
  if (shown.width <= 0 || shown.height <= 0) return node;
  return shown.x === rect.x && shown.y === rect.y ? { ...node, rect: shown } : { ...node, rect: shown, origin: { x: rect.x, y: rect.y } };
}

function targetIdentity({ raw: { role, identifier, label } }: ProjectedNode): Pick<NodeTarget, 'role' | 'identifier' | 'label'> {
  return obj({ role, identifier, label });
}

function aimAt(entry: ProjectedNode, { index, viewport, keyboard, read: { gestureTop } }: Screen, parent?: NodeTarget['parent'], byIdentifier = false): Aim | undefined {
  const { raw } = entry;
  const rect = rectOf(raw);
  if (rect === undefined) return undefined;
  const shown = clipTo(rect, viewport);
  const point = centreOf(shown.width > 0 && shown.height > 0 ? shown : rect);
  const blocked = blockedAt(point, entry, index, viewport, keyboard);
  const alert = blocked === 'covered' ? systemAlert(index) : undefined;
  const under = alert !== undefined && alert.entry !== entry && !isWithin(entry, alert.entry);
  return {
    point,
    target: obj({ ...targetIdentity(entry), rect: { ...rect }, parent, bundleId: entry.app, content: hasOwnTestId(entry, index) ? undefined : entry.content, byIdentifier: byIdentifier || undefined }),
    blocked,
    ...(under ? { underAlert: { title: alert.title } } : {}),
    ...(blocked === 'covered' && !under && isScrolledAway(centreOf(rect), entry) ? { cutOff: true } : {}),
    ...(blocked === 'covered' && raw.underGestures === true && startsGesture(point, gestureTop) ? { inGestureStrip: true } : {}),
  };
}

function blockedAt(point: Point, entry: ProjectedNode, index: readonly ProjectedNode[], viewport: ViewportSize, keyboard: Rect | undefined): Aim['blocked'] {
  const screen = { x: 0, y: 0, ...viewport };
  const outside = (at: Point): Aim['blocked'] => (isScrolledAway(at, entry) ? 'scrolled away' : 'off screen');
  if (!contains(screen, point)) return outside(point);
  const { raw } = entry;
  if (raw.hittable || !raw.enabled || raw.invisible) return undefined;
  if (isScrolledOut(entry)) return 'scrolled away';
  const centre = centreOf(raw.rect);
  if (!contains(screen, centre)) return outside(centre);
  const position = lookalikesIn(index).places.get(entry)?.position ?? index.length;
  for (let at = position + 1; at < index.length; at += 1) {
    const inside = (index[at] as ProjectedNode).raw;
    if (inside.depth <= raw.depth) break;
    if (inside.hittable && contains(inside.rect, point)) return undefined;
  }
  return !entry.onKeyboard && keyboard !== undefined && contains(keyboard, point) ? 'under the keyboard' : 'covered';
}

function depthBelow(entry: ProjectedNode, ancestor: ProjectedNode): number {
  let hops = 0;
  for (let current = entry.parent; current !== undefined; current = current.parent) {
    hops += 1;
    if (current === ancestor) return hops;
  }
  return hops;
}

function controlOf(entry: ProjectedNode, index: readonly ProjectedNode[]): ProjectedNode {
  const { role } = entry.node;
  if (role !== 'switch' && role !== 'checkbox') return entry;
  const position = lookalikesIn(index).places.get(entry)?.position;
  if (position === undefined) return entry;
  let control = entry;
  let depth = 0;
  const rootDepth = entry.raw.depth;
  for (let at = position + 1; at < index.length; at += 1) {
    const candidate = index[at]!;
    if (candidate.raw.depth <= rootDepth) break;
    if (candidate.node.role !== role || candidate.node.rect === undefined || !isWithin(candidate, entry)) continue;
    const candidateDepth = depthBelow(candidate, entry);
    if (candidateDepth > depth) {
      control = candidate;
      depth = candidateDepth;
    }
  }
  return control;
}

function boxOf(entry: ProjectedNode, index: readonly ProjectedNode[]): ProjectedNode | undefined {
  const row = rectOf(entry.raw);
  if (entry.node.role !== 'checkbox' || row === undefined) return undefined;
  const position = lookalikesIn(index).places.get(entry)?.position;
  if (position === undefined) return undefined;
  const rootDepth = entry.raw.depth;
  let found: ProjectedNode | undefined;
  for (let at = position + 1; at < index.length; at += 1) {
    const candidate = index[at]!;
    if (candidate.raw.depth <= rootDepth) break;
    if (candidate.parent === entry && isBox(candidate, row)) {
      if (found !== undefined) return undefined;
      found = candidate;
    }
  }
  return found;
}

function isBox({ raw, node }: ProjectedNode, row: Rect): boolean {
  if (raw.invisible || node.name !== undefined || node.testId !== undefined) return false;
  if (!PLAIN_VIEW_ROLES.has(node.role) || raw.touchable === true) return false;
  const { x, width, height } = raw.rect;
  const square = Math.abs(width - height) <= Math.max(width, height) / 4;
  const small = Math.min(width, height) >= BOX_MIN && Math.max(width, height) <= BOX_MAX && width * 2 <= row.width;
  const atAnEnd = x - row.x <= width || row.x + row.width - (x + width) <= width;
  return square && small && atAnEnd;
}

export function sameInputPolicy(before: SemanticNode, after: SemanticNode): boolean {
  return before.inputPurpose === after.inputPurpose &&
    before.states?.disabled === after.states?.disabled &&
    before.states?.secure === after.states?.secure &&
    before.states?.hidden === after.states?.hidden;
}

interface Place {
  readonly position: number;
  readonly ordinal: number;
  readonly group: readonly ProjectedNode[];
}

interface Lookalikes {
  readonly groups: ReadonlyMap<string, readonly ProjectedNode[]>;
  readonly places: ReadonlyMap<ProjectedNode, Place>;
}

function keyPart(value: string | undefined): string {
  return value === undefined ? '-' : `${value.length}:${value}`;
}

function lookalikeKey({ app, node: { role, testId, name, text } }: Pick<ProjectedNode, 'app' | 'node'>): string {
  return `${keyPart(app)}|${keyPart(role)}|${keyPart(testId)}|${keyPart(name)}|${keyPart(text)}`;
}

function groupEntries(index: readonly ProjectedNode[], keyOf: (entry: Pick<ProjectedNode, 'app' | 'node' | 'content'>) => string): Lookalikes {
  const groups = new Map<string, ProjectedNode[]>();
  const places = new Map<ProjectedNode, Place>();
  for (let position = 0; position < index.length; position += 1) {
    const entry = index[position]!;
    const key = keyOf(entry);
    let group = groups.get(key);
    if (group === undefined) {
      group = [];
      groups.set(key, group);
    }
    places.set(entry, { position, ordinal: group.length, group });
    group.push(entry);
  }
  return { groups, places };
}

const lookalikesByIndex = new WeakMap<readonly ProjectedNode[], Lookalikes>();

function lookalikesIn(index: readonly ProjectedNode[]): Lookalikes {
  const known = lookalikesByIndex.get(index);
  if (known !== undefined) return known;
  const grouped = groupEntries(index, lookalikeKey);
  lookalikesByIndex.set(index, grouped);
  return grouped;
}

function unnamedKey({ app, node, content }: Pick<ProjectedNode, 'app' | 'node' | 'content'>): string {
  return content === undefined ? lookalikeKey({ app, node }) : `u|${keyPart(app)}|${keyPart(node.role)}|${keyPart(node.testId)}`;
}

const unnamedByIndex = new WeakMap<readonly ProjectedNode[], Lookalikes>();

function unnamedIn(index: readonly ProjectedNode[]): Lookalikes {
  const known = unnamedByIndex.get(index);
  if (known !== undefined) return known;
  let hasContent = false;
  for (let i = 0; i < index.length; i += 1) {
    if (index[i]!.content !== undefined) {
      hasContent = true;
      break;
    }
  }
  const grouped = hasContent ? groupEntries(index, unnamedKey) : lookalikesIn(index);
  unnamedByIndex.set(index, grouped);
  return grouped;
}

function hasOwnTestId(entry: ProjectedNode, index: readonly ProjectedNode[]): boolean {
  return entry.node.testId !== undefined && unnamedIn(index).places.get(entry)?.group.length === 1;
}

export function wasOn(entry: ProjectedNode, { index }: ProjectedSnapshot): boolean {
  return lookalikesIn(index).groups.has(lookalikeKey(entry));
}

export function looksLike(entry: NodeBinding, candidate: ProjectedNode): boolean {
  return unnamedKey(candidate) === unnamedKey(entry);
}

function alikeButForContent(entry: NodeBinding, index: readonly ProjectedNode[]): readonly ProjectedNode[] {
  return unnamedIn(index).groups.get(unnamedKey(entry)) ?? [];
}

function alike(entry: NodeBinding, index: readonly ProjectedNode[]): readonly ProjectedNode[] {
  const same = lookalikesIn(index).groups.get(lookalikeKey(entry)) ?? [];
  if (same.length > 0 || entry.node.testId === undefined || (!entry.byTestId && entry.unnamed.lookalikes !== 1)) return same;
  const now = entry.byTestId ? named(entry, index) : alikeButForContent(entry, index);
  return now.length === 1 ? now : same;
}

function namedPart(value: string | undefined): string {
  return value === undefined ? '-' : `+${value.length}:${value}`;
}

function namedKey({ app, node: { role, testId } }: Pick<ProjectedNode, 'app' | 'node'>): string {
  return `${namedPart(app)}${namedPart(role)}${namedPart(testId)}`;
}

const namedByIndex = new WeakMap<readonly ProjectedNode[], ReadonlyMap<string, readonly ProjectedNode[]>>();

function named(entry: Pick<ProjectedNode, 'app' | 'node'>, index: readonly ProjectedNode[]): readonly ProjectedNode[] {
  if (entry.node.testId === undefined) {
    return index.filter((candidate) => candidate.app === entry.app && candidate.node.role === entry.node.role && candidate.node.testId === undefined);
  }
  let groups = namedByIndex.get(index);
  if (groups === undefined) {
    const map = new Map<string, ProjectedNode[]>();
    for (let at = 0; at < index.length; at += 1) {
      const candidate = index[at]!;
      if (candidate.node.testId === undefined) continue;
      const key = namedKey(candidate);
      const group = map.get(key);
      if (group === undefined) map.set(key, [candidate]);
      else group.push(candidate);
    }
    groups = map;
    namedByIndex.set(index, groups);
  }
  return groups.get(namedKey(entry)) ?? [];
}

export function standsAlone(entry: NodeBinding, before: readonly ProjectedNode[]): boolean {
  return (entry.node.testId !== undefined && named(entry, before).length === 1) || alike(entry, before).length === 1;
}

export function findTapped(entry: NodeBinding, index: readonly ProjectedNode[], before: readonly ProjectedNode[]): ProjectedNode | undefined {
  const { testId, rect } = entry.node;
  if (testId !== undefined && named(entry, before).length === 1) {
    const now = named(entry, index);
    return now.length === 1 ? now[0] : undefined;
  }
  const here = alike(entry, index);
  if (alike(entry, before).length !== 1 || here.length !== 1) return undefined;
  return sameRect(here[0]?.node.rect, rect) ? here[0] : undefined;
}

export function refind(entry: NodeBinding, index: readonly ProjectedNode[]): ProjectedNode | undefined {
  const candidates = alike(entry, index);
  if (candidates.length <= 1 || entry.node.rect === undefined) return candidates[0];
  const was = centreOf(entry.node.rect);
  let best = candidates[0];
  let bestDistance = Number.POSITIVE_INFINITY;
  const ordered = candidates.length === entry.lookalikes;
  for (const [position, candidate] of candidates.entries()) {
    if (candidate.node.rect === undefined) continue;
    const at = centreOf(candidate.node.rect);
    const distance = Math.hypot(at.x - was.x, at.y - was.y);
    if (distance < bestDistance || (distance === bestDistance && ordered && position === entry.ordinal)) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

export function focusAfterTap(entry: NodeBinding, index: readonly ProjectedNode[]): 'here' | 'elsewhere' | 'unreported' {
  const byId = entry.node.testId === undefined ? [] : named(entry, index);
  const here = alike(entry, index);
  let field = refind(entry, index);
  if (byId.length === 1) [field] = byId;
  else if (here.length === entry.lookalikes) field = here[entry.ordinal];
  const focused = index.filter((candidate) => candidate.node.states?.focused === true && typesIntoNode({ node: candidate.node, takesText: mayTakeText(candidate.node) }));
  if (field?.node.states?.focused === true) return 'here';
  if (focused.length === 0) return 'unreported';
  const isField = (candidate: ProjectedNode): boolean =>
    field === undefined ? candidate.app === entry.app && candidate.node.role === entry.node.role && sameRect(candidate.node.rect, entry.node.rect) : isWithin(candidate, field) || isWithin(field, candidate);
  return focused.some(isField) ? 'here' : 'elsewhere';
}

function sharesContent({ content: before = [] }: NodeBinding, { content: now = [] }: ProjectedNode): boolean {
  return before.every((text) => now.includes(text)) || now.every((text) => before.includes(text));
}

export function scrolledTo(entry: NodeBinding, index: readonly ProjectedNode[], isTarget: (survivor: ProjectedNode) => boolean): readonly ProjectedNode[] {
  const inPlace = (candidates: readonly ProjectedNode[], ordinal: number, count: number): readonly ProjectedNode[] => {
    if (candidates.length === count) return candidates.slice(ordinal, ordinal + 1);
    return candidates.length === 1 ? candidates.filter(isTarget) : [];
  };
  const others = alikeButForContent(entry, index);
  const views = entry.viewId === undefined ? [] : others.filter(({ raw }) => raw.viewId === entry.viewId);
  const view = views.length === 1 ? views[0] : undefined;
  if (view !== undefined && sharesContent(entry, view)) return [view];
  const candidates = entry.node.name === undefined ? [] : alike(entry, index);
  if (candidates.length > 0) return inPlace(candidates, entry.ordinal, entry.lookalikes);
  if (view !== undefined) return [];
  return inPlace(others, entry.unnamed.ordinal, entry.unnamed.lookalikes).filter((candidate) => sharesContent(entry, candidate));
}

export function samePlace(entry: NodeBinding, index: readonly ProjectedNode[]): ProjectedNode | undefined {
  const found = refind(entry, index);
  return found !== undefined && sameRect(found.node.rect, entry.node.rect) ? found : undefined;
}
