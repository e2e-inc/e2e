/**
 * The page-side half of a pointer action's wait, as Playwright's
 * actionability checks run it: the node is enabled and visible, scrolled into
 * view (a different way on each retry, so a sticky header that covers the
 * centre of one scroll does not cover the next), its box holds still for two
 * frames, and the topmost thing at its centre is the node. Scrolling runs in
 * its own synchronous call before the read-only stability and hit-test call
 * so the host checks cancellation before every scroll and an out-of-view
 * iframe is brought into view before stability waits for animation frames.
 * `page-lib.ts` sends each function as source text (`toString()`), so each
 * stays self-contained: no imports beyond types, nothing referenced outside
 * its body but its arguments.
 */

import type { NodeOps, Readiness } from './node-ops.ts';

/** How a probe scrolls the node: only when it is not in view, or to an edge or the centre of the viewport. */
export type ScrollMode = 'if-needed' | 'end' | 'center' | 'start';

/** The scroll of each try, in turn: Playwright's order. */
export const SCROLL_MODES: readonly ScrollMode[] = ['if-needed', 'end', 'center', 'start'];

/**
 * A probe's answer: the point to act at, in the node's own document's
 * viewport, or why there is none yet. `scrolled` marks an answer from after
 * the scroll, so the next try scrolls another way.
 */
export type PointAnswer = { readonly ok: true; readonly x: number; readonly y: number } | { readonly ok: false; readonly reason: string; readonly scrolled?: true };

/** Runs one `NodeOps` entry: `nodeOp` itself, passed in so this function stays self-contained. */
type RunOp = <K extends keyof NodeOps>(node: Node, name: K, args: Parameters<NodeOps[K]>) => ReturnType<NodeOps[K]>;

/**
 * Scrolls the node into view as `scroll` says once it is connected and
 * enabled, with no frame wait before the scroll. Runs in its own host-guarded
 * call before `actionPoint` so a cancelled step never scrolls after giving up
 * and an out-of-view iframe receives animation frames during stability.
 */
export function actionScroll(node: Node, enabled: boolean, scroll: ScrollMode, run: RunOp): Readiness {
  const owner = node instanceof Element ? node : node.parentElement;
  if (owner?.isConnected !== true) throw new Error('Node is detached: it is no longer in the document');
  const state = run(node, 'checkEnabled', [enabled]) as Readiness;
  if (!state.ok) return state;
  const doc = owner.ownerDocument;
  const hasBox = (): boolean => {
    const own = owner.getClientRects();
    if (own.length > 0) return Array.from(own).some((rect) => rect.width > 0 && rect.height > 0);
    const range = doc.createRange();
    range.selectNodeContents(owner);
    return Array.from(range.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0);
  };
  if (hasBox()) {
    const target = scrollTarget(owner);
    if (scroll === 'if-needed') {
      if (target === owner) run(node, 'scrollIntoViewIfNeeded', []);
      else target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    } else target.scrollIntoView({ block: scroll, inline: scroll, behavior: 'instant' });
  }
  return { ok: true };

  /**
   * What is scrolled for an element: itself when it draws a box; for one that
   * draws none (`display: contents`), its first descendant that does, else
   * its nearest ancestor that does.
   */
  function scrollTarget(element: Element): Element {
    if (element.getClientRects().length > 0) return element;
    for (const inner of Array.from(element.querySelectorAll('*'))) if (inner.getClientRects().length > 0) return inner;
    for (let at = element.parentElement; at !== null; at = at.parentElement) if (at.getClientRects().length > 0) return at;
    return element;
  }
}

/**
 * Read-only half of a pointer action's probe: waits two frames for the node
 * to hold still (which also ensures a preceding scroll is painted on Firefox),
 * re-checks enabled, and answers the centre of its first box clipped to the
 * viewport once a click there reaches it. A node with no box of its own
 * (`display: contents`) is measured by the boxes of its content.
 */
export async function actionPoint(node: Node, enabled: boolean, run: RunOp): Promise<PointAnswer> {
  const owner = node instanceof Element ? node : node.parentElement;
  if (owner?.isConnected !== true) throw new Error('Node is detached: it is no longer in the document');
  const state = run(node, 'checkEnabled', [enabled]) as Readiness;
  if (!state.ok) return state;
  const doc = owner.ownerDocument;
  const view = doc.defaultView;
  /** The boxes with an area that draw the element, its content's for an element that draws none itself. */
  const boxes = (): DOMRect[] => {
    const own = Array.from(owner.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
    if (own.length > 0 || owner.getClientRects().length > 0) return own;
    const range = doc.createRange();
    range.selectNodeContents(owner);
    return Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
  };
  const before = boxes()[0];
  // A hidden window draws no frames: its layout holds still, and nothing is waited for.
  if (before !== undefined && doc.visibilityState !== 'hidden' && view !== null) {
    // Measured again in two frames, as Playwright measures: a loaded browser can draw a frame that leaves a moving box where it was.
    // An equal box proves nothing about an element an animation is about to move, or moved without a frame in between.
    const framed = await frameOrTimeout(view);
    const between = boxes()[0];
    const framedAgain = await frameOrTimeout(view);
    const after = boxes()[0];
    const same = (one: DOMRect | undefined, other: DOMRect | undefined): boolean => one !== undefined && other !== undefined && one.x === other.x && one.y === other.y && one.width === other.width && one.height === other.height;
    if (animated(owner, framed && framedAgain) || !same(before, between) || !same(between, after)) return { ok: false, reason: 'it is not stable: it is still moving' };
    // Checked again after the frames, as Playwright checks the other states once the node is stable: a frame callback can disable it meanwhile.
    const settled = run(node, 'checkEnabled', [enabled]) as Readiness;
    if (!settled.ok) return settled;
  }
  let box: { x: number; y: number; width: number; height: number } | undefined = boxes()[0];
  if (box === undefined) {
    const label = run(node, 'labelPoint', []) as { x: number; y: number } | null;
    if (label === null) return { ok: false, reason: 'it has no box on screen (hidden, or empty)' };
    box = { x: label.x - 0.5, y: label.y - 0.5, width: 1, height: 1 };
  }
  // The viewport measured by the document rather than `innerWidth`, which a page can redefine.
  const root = doc.compatMode === 'BackCompat' && doc.body !== null ? doc.body : doc.documentElement;
  const width = root.clientWidth > 0 ? root.clientWidth : (view?.innerWidth ?? 0);
  const height = root.clientHeight > 0 ? root.clientHeight : (view?.innerHeight ?? 0);
  const left = Math.max(0, box.x);
  const top = Math.max(0, box.y);
  const right = Math.min(width, box.x + box.width);
  const bottom = Math.min(height, box.y + box.height);
  if (right <= left || bottom <= top) return { ok: false, reason: 'it is outside the viewport', scrolled: true };
  const x = inside((left + right) / 2, left, right);
  const y = inside((top + bottom) / 2, top, bottom);
  const hit = run(node, 'hitTest', [x, y]) as Readiness;
  if (!hit.ok) return { ok: false, reason: hit.reason, scrolled: true };
  return { ok: true, x, y };

  /**
   * The whole pixel nearest the centre of a span that lies inside it, as
   * Firefox rounds a point it is sent: the centre of a 1-pixel box at 8 is
   * 8.5, which it rounds out of the box. The centre itself when no whole
   * pixel is inside.
   */
  function inside(centre: number, from: number, to: number): number {
    for (const candidate of [Math.round(centre), Math.floor(centre), Math.ceil(centre)]) if (candidate >= from && candidate < to) return candidate;
    return centre;
  }

  /**
   * The next frame, or 100 ms when none comes first: a browser throttles the
   * frames of an iframe out of view, and a loaded machine delays them.
   * Answers whether a frame came. Under `browser.clock` the window's own
   * timers are fake and may be paused, so it waits on the natives the clock
   * keeps; whichever fires second resolves a settled promise, which does
   * nothing.
   */
  function frameOrTimeout(win: Window): Promise<boolean> {
    const clock = Reflect.get(win, Symbol.for('e2e.bidi.clock')) as { natives?: Pick<Window, 'requestAnimationFrame' | 'setTimeout'> } | undefined;
    const timers = clock?.natives ?? win;
    return new Promise((resolve) => {
      timers.setTimeout(() => resolve(false), 100);
      timers.requestAnimationFrame(() => resolve(true));
    });
  }

  /**
   * Whether an animation of the element or of an element above it (across
   * shadow roots) may move it while its box reads the same: one that has not
   * started yet (a transition holds its start value until the next frame),
   * or, when no frame came between the two measures, one that runs.
   */
  function animated(element: Element, framed: boolean): boolean {
    for (let at: Element | null = element; at !== null; ) {
      if (at.getAnimations?.().some((animation) => animation.pending || (!framed && animation.playState === 'running')) === true) return true;
      const scope = at.getRootNode();
      at = at.parentElement ?? (scope instanceof ShadowRoot ? scope.host : null);
    }
    return false;
  }
}

/**
 * Read-only stability check for `scrollIntoView`: waits two frames for the
 * node's box to hold still without mutating scroll position, so the host can
 * recheck cancellation before calling `scrollNodeIntoView`. Answers `'unframed'`
 * for an out-of-view subframe whose running animation received no frames while
 * its box stayed equal, so the host can bring the frame into view and recheck.
 */
export async function scrollStable(node: Node): Promise<'ready' | 'moving' | 'unframed' | 'no-box'> {
  const owner = node instanceof Element ? node : node.parentElement;
  if (owner?.isConnected !== true) throw new Error('Node is detached: it is no longer in the document');
  let target: Element | null = owner;
  if (owner.getClientRects().length === 0) {
    if (getComputedStyle(owner).display !== 'contents') return 'no-box';
    target = owner.parentElement;
    while (target !== null && target.getClientRects().length === 0) target = target.parentElement;
    if (target === null) return 'no-box';
  }
  const view = owner.ownerDocument.defaultView;
  const before = target.getBoundingClientRect();
  if (owner.ownerDocument.visibilityState !== 'hidden' && view !== null) {
    // As in `actionPoint`: measured again in two frames, and an equal box proves nothing about an element an animation is about to move.
    const framed = await frameOrTimeout(view);
    const between = target.getBoundingClientRect();
    const framedAgain = await frameOrTimeout(view);
    const after = target.getBoundingClientRect();
    const same = (one: DOMRect, other: DOMRect): boolean => one.x === other.x && one.y === other.y && one.width === other.width && one.height === other.height;
    if (!same(before, between) || !same(between, after)) return 'moving';
    if (animated(target, framed && framedAgain)) {
      if (!(framed && framedAgain) && view.top !== undefined && view !== view.top && !animated(target, true)) return 'unframed';
      return 'moving';
    }
  }
  return 'ready';

  function frameOrTimeout(win: Window): Promise<boolean> {
    const clock = Reflect.get(win, Symbol.for('e2e.bidi.clock')) as { natives?: Pick<Window, 'requestAnimationFrame' | 'setTimeout'> } | undefined;
    const timers = clock?.natives ?? win;
    return new Promise((resolve) => {
      timers.setTimeout(() => resolve(false), 100);
      timers.requestAnimationFrame(() => resolve(true));
    });
  }

  function animated(element: Element, framed: boolean): boolean {
    for (let at: Element | null = element; at !== null; ) {
      if (at.getAnimations?.().some((animation) => animation.pending || (!framed && animation.playState === 'running')) === true) return true;
      const scope = at.getRootNode();
      at = at.parentElement ?? (scope instanceof ShadowRoot ? scope.host : null);
    }
    return false;
  }
}

/**
 * Synchronously scrolls the node into view once `scrollStable` confirmed it
 * holds still: `'scrolled'`, or `'no-box'` when it lays out none. A node that
 * draws no box of its own (`display: contents`) brings its nearest ancestor
 * that does into view, as little as it takes.
 */
export function scrollNodeIntoView(node: Node, run: RunOp): 'scrolled' | 'no-box' {
  const owner = node instanceof Element ? node : node.parentElement;
  if (owner?.isConnected !== true) throw new Error('Node is detached: it is no longer in the document');
  let target: Element | null = owner;
  if (owner.getClientRects().length === 0) {
    if (getComputedStyle(owner).display !== 'contents') return 'no-box';
    target = owner.parentElement;
    while (target !== null && target.getClientRects().length === 0) target = target.parentElement;
    if (target === null) return 'no-box';
  }
  if (target === owner) return run(node, 'scrollIntoViewIfNeeded', []) ? 'scrolled' : 'no-box';
  target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  return 'scrolled';
}

/**
 * Where a point of an iframe's own viewport is in the viewport of the
 * document that holds the iframe, through the CSS transforms of the iframe
 * and every element above it (scale, rotation, skew; perspective is not
 * followed). The transforms' linear parts compose in any order of origins;
 * the translation is what puts the transformed box where the browser says
 * its bounding box is.
 */
export function framePoint(frame: Element, x: number, y: number): { readonly x: number; readonly y: number } {
  const style = getComputedStyle(frame);
  const px = (value: string): number => parseFloat(value) || 0;
  const inset = { x: px(style.borderLeftWidth) + px(style.paddingLeft), y: px(style.borderTopWidth) + px(style.paddingTop) };
  const local = { x: inset.x + x, y: inset.y + y };
  // The linear part of the transforms from the frame's border box to the viewport: [a c; b d].
  let [a, b, c, d] = [1, 0, 0, 1];
  for (let at: Element | null = frame; at !== null; ) {
    const linear = linearOf(getComputedStyle(at));
    if (linear !== null) [a, b, c, d] = [linear[0] * a + linear[2] * b, linear[1] * a + linear[3] * b, linear[0] * c + linear[2] * d, linear[1] * c + linear[3] * d];
    const root = at.getRootNode();
    at = at.assignedSlot ?? at.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
  const box = frame.getBoundingClientRect();
  if (a === 1 && b === 0 && c === 0 && d === 1) return { x: box.left + local.x, y: box.top + local.y };
  // The untransformed border box, whose transformed corners span the bounding box the browser reports.
  const sizing = style.boxSizing === 'border-box';
  const width = px(style.width) + (sizing ? 0 : px(style.paddingLeft) + px(style.paddingRight) + px(style.borderLeftWidth) + px(style.borderRightWidth));
  const height = px(style.height) + (sizing ? 0 : px(style.paddingTop) + px(style.paddingBottom) + px(style.borderTopWidth) + px(style.borderBottomWidth));
  const corners = [
    [0, 0],
    [width, 0],
    [0, height],
    [width, height],
  ].map(([cx = 0, cy = 0]) => [a * cx + c * cy, b * cx + d * cy] as const);
  const minX = Math.min(...corners.map(([cx]) => cx));
  const minY = Math.min(...corners.map(([, cy]) => cy));
  return { x: box.left - minX + a * local.x + c * local.y, y: box.top - minY + b * local.x + d * local.y };

  /** The 2D linear part of an element's own transform, its `rotate` and `scale` included; null when it has none. */
  function linearOf(computed: CSSStyleDeclaration): readonly [number, number, number, number] | null {
    const parts: string[] = [];
    const rotate = computed.rotate;
    if (rotate !== '' && rotate !== 'none' && rotate !== undefined) {
      const tokens = rotate.trim().split(/\s+/);
      if (tokens.length === 1) parts.push(`rotate(${tokens[0]})`);
      else if (tokens.length === 2) parts.push(`rotate${(tokens[0] ?? 'z').toUpperCase()}(${tokens[1]})`);
      else parts.push(`rotate3d(${tokens.join(',')})`);
    }
    const scale = computed.scale;
    if (scale !== '' && scale !== 'none' && scale !== undefined) {
      const tokens = scale.trim().split(/\s+/);
      parts.push(tokens.length === 3 ? `scale3d(${tokens.join(',')})` : `scale(${tokens[0]}, ${tokens[1] ?? tokens[0]})`);
    }
    if (computed.transform !== '' && computed.transform !== 'none') parts.push(computed.transform);
    if (parts.length === 0) return null;
    try {
      const matrix = new DOMMatrix(parts.join(' '));
      return [matrix.a, matrix.b, matrix.c, matrix.d];
    } catch {
      return null;
    }
  }
}
