/**
 * Touch input helpers for `web({ touchscreen: true })`: zero-input
 * actionability checks (Playwright visibility/enabledness/stability plus
 * ancestor overflow clipping, fixed-bar scroll retries, and 3D/perspective
 * ancestor-frame hit-testing), multi-tap, press-and-hold, touch drags, and
 * settled touch swipes via CDP `Input.dispatchTouchEvent`. Every gesture
 * cancels its active touch point on error/abort and turns post-dispatch
 * failures into non-retryable `ACTION_MAY_HAVE_COMMITTED`.
 */

import { setTimeout } from 'node:timers/promises';
import type { CDPSession, ElementHandle, Page } from 'playwright-core';
import {
  Deadline,
  EngineError,
  pollCondition,
  type KeyModifier,
  type Momentum,
  type ScrollDirection,
  type ViewportPoint,
} from '@e2e-dev/core/engine';
import {
  currentViewport,
  isClassified,
  isPwTimeout,
  nearestPixel,
  nextRenderedFrame,
  targetPage,
  type ActionTarget,
} from './support.ts';

/** Number of intermediate touch moves for an unpaced touch drag or swipe. */
const DEFAULT_TOUCH_STEPS = 8;

/** Minimum pixel travel needed for Chromium to recognize a pan instead of a tap. */
const MIN_TOUCH_SWIPE_PX = 16;

/** Pause at the final swipe point before lifting so Chromium does not fling after return. */
const SWIPE_SETTLE_MS = 60;

/** Scroll alignments tried when bringing a target or ancestor frame clear of a covering bar. */
type ScrollBlock = 'nearest' | 'center' | 'end' | 'start';

/** Scroll alignments tried on retries when an overlay covers the target at its initial scroll position. */
const RETRY_SCROLL_BLOCKS: readonly ScrollBlock[] = ['center', 'end', 'start'];

/** Canonical modifier names tracked across keyboard down/up/press calls matching Playwright's modifier bitmask. */
type CanonicalModifier = 'Shift' | 'Control' | 'Alt' | 'Meta';

const HELD_BY_CALLER = new WeakMap<Page, Set<CanonicalModifier>>();

function canonicalModifier(key: string): CanonicalModifier | undefined {
  switch (key) {
    case 'Shift':
    case 'ShiftLeft':
    case 'ShiftRight':
      return 'Shift';
    case 'Control':
    case 'ControlLeft':
    case 'ControlRight':
      return 'Control';
    case 'Alt':
    case 'AltLeft':
    case 'AltRight':
      return 'Alt';
    case 'Meta':
    case 'MetaLeft':
    case 'MetaRight':
      return 'Meta';
    case 'ControlOrMeta':
      return process.platform === 'darwin' ? 'Meta' : 'Control';
    default:
      return undefined;
  }
}

/** Records a caller's keyboard down, up, or press call (including chords like `Shift+a`) matching Playwright's modifier mask. */
export function noteCallerKey(page: Page, key: string, down: boolean): void {
  const tokens = !down && key.includes('+') ? key.split('+') : [key];
  let set = HELD_BY_CALLER.get(page);
  for (const token of tokens) {
    const mod = canonicalModifier(token);
    if (mod === undefined) continue;
    if (down) {
      if (set === undefined) {
        set = new Set();
        HELD_BY_CALLER.set(page, set);
      }
      set.add(mod);
    } else {
      set?.delete(mod);
    }
  }
}

/** Fraction of a box's axis extent a touch swipe travels for `momentum`. */
function touchSwipeRatio(momentum: Momentum): number {
  return momentum === 'fast' ? 0.85 : momentum === 'slow' ? 0.35 : 0.6;
}

interface ClipBox {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

type FramePointResult =
  | {
      readonly ok: true;
      readonly x: number;
      readonly y: number;
      readonly rect?: ClipBox;
      readonly endX?: number;
      readonly endY?: number;
    }
  | { readonly ok: false; readonly reason: string; readonly detached?: boolean; readonly intercepted?: boolean };

/**
 * Page-side: optionally scrolls `element` to clear a covering bar, clips its
 * visible box against every ancestor overflow container and the viewport,
 * picks one visible point (or the swipe start/end points), and hit-tests
 * through open and recorded closed shadow roots and slots. Sends no input.
 */
function visiblePointInFrame(
  element: Element,
  args: {
    readonly position: { readonly x: number; readonly y: number } | null;
    readonly scrollBlock: 'nearest' | 'center' | 'end' | 'start' | null;
    readonly swipe: { readonly direction: ScrollDirection; readonly ratio: number; readonly minPx: number } | null;
  },
): FramePointResult {
  if (!element.isConnected) return { ok: false, reason: 'element is detached', detached: true };

  if (args.scrollBlock !== null) {
    element.scrollIntoView({ block: args.scrollBlock, inline: args.scrollBlock, behavior: 'instant' });
  }

  const parentStep = (node: Node): Node | null =>
    (node instanceof Element ? node.assignedSlot : null) ??
    node.parentNode ??
    (node instanceof ShadowRoot ? node.host : null);

  // Intersect the viewport with every ancestor container that clips overflow.
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let clipLeft = 0;
  let clipTop = 0;
  let clipRight = vw;
  let clipBottom = vh;
  let curPos = getComputedStyle(element).position;
  for (let node: Node | null = parentStep(element); node !== null && curPos !== 'fixed'; node = parentStep(node)) {
    if (!(node instanceof Element)) continue;
    const cs = getComputedStyle(node);
    if (curPos !== 'absolute' || cs.position !== 'static') {
      if (node !== document.documentElement && node !== document.body) {
        const inner = node.getBoundingClientRect();
        if (cs.overflowX !== 'visible') {
          clipLeft = Math.max(clipLeft, inner.left + node.clientLeft);
          clipRight = Math.min(clipRight, inner.left + node.clientLeft + node.clientWidth);
        }
        if (cs.overflowY !== 'visible') {
          clipTop = Math.max(clipTop, inner.top + node.clientTop);
          clipBottom = Math.min(clipBottom, inner.top + node.clientTop + node.clientHeight);
        }
      }
      curPos = cs.position;
    }
  }

  const box = element.getBoundingClientRect();
  let x: number | undefined;
  let y: number | undefined;
  let chosenRect: ClipBox | undefined;
  let endX: number | undefined;
  let endY: number | undefined;

  if (args.swipe !== null) {
    const left = Math.max(clipLeft, box.left);
    const top = Math.max(clipTop, box.top);
    const right = Math.min(clipRight, box.right);
    const bottom = Math.min(clipBottom, box.bottom);
    const width = Math.max(0, right - left);
    const height = Math.max(0, bottom - top);
    const vertical = args.swipe.direction === 'up' || args.swipe.direction === 'down';
    const span = Math.round((vertical ? height : width) * args.swipe.ratio);
    if (width < 2 || height < 2 || span < args.swipe.minPx) {
      return { ok: false, reason: 'not enough visible room in the element for a touch swipe' };
    }
    const cx = left + width / 2;
    const cy = top + height / 2;
    const half = span / 2;
    switch (args.swipe.direction) {
      case 'down':
        x = cx;
        y = cy + half;
        endX = cx;
        endY = cy - half;
        break;
      case 'up':
        x = cx;
        y = cy - half;
        endX = cx;
        endY = cy + half;
        break;
      case 'right':
        x = cx + half;
        y = cy;
        endX = cx - half;
        endY = cy;
        break;
      case 'left':
        x = cx - half;
        y = cy;
        endX = cx + half;
        endY = cy;
        break;
    }
  } else if (args.position !== null) {
    const px = Math.floor(box.left + args.position.x);
    const py = Math.floor(box.top + args.position.y);
    if (px >= clipLeft && px < clipRight && py >= clipTop && py < clipBottom) {
      x = px;
      y = py;
    }
  } else {
    let rects = [...element.getClientRects()];
    if (rects.length === 0 && getComputedStyle(element).display === 'contents') {
      const descendants: DOMRect[] = [];
      for (const child of element.querySelectorAll('*')) {
        const childStyle = getComputedStyle(child);
        if (childStyle.visibility === 'hidden' || childStyle.display === 'none') continue;
        descendants.push(...child.getClientRects());
      }
      rects = descendants;
    }
    if (rects.length === 0) return { ok: false, reason: 'element is not visible' };
    for (const rect of rects) {
      const left = Math.max(clipLeft, rect.left);
      const top = Math.max(clipTop, rect.top);
      const right = Math.min(clipRight, rect.right);
      const bottom = Math.min(clipBottom, rect.bottom);
      if (right - left >= 1 && bottom - top >= 1) {
        // Floor rather than round so a 1 px target at [99, 100) stays at 99 instead of spilling onto 100.
        x = Math.floor((left + right) / 2);
        y = Math.floor((top + bottom) / 2);
        chosenRect = { left, top, right, bottom };
        break;
      }
    }
  }

  if (x === undefined || y === undefined) {
    return { ok: false, reason: 'element is outside of the viewport', intercepted: true };
  }

  const closed: WeakMap<Element, ShadowRoot> | undefined = Reflect.get(globalThis, Symbol.for('e2e.closedShadowRoots'));
  let hit: Element | null = document.elementFromPoint(x, y);
  while (hit !== null) {
    const root = hit.shadowRoot ?? closed?.get(hit);
    if (root == null) break;
    const inner = root.elementFromPoint(x, y);
    if (inner === null || inner === hit) break;
    hit = inner;
  }
  let cur: Node | null = hit;
  while (cur !== null) {
    if (cur === element) {
      return {
        ok: true,
        x,
        y,
        ...(chosenRect === undefined ? {} : { rect: chosenRect }),
        ...(endX !== undefined && endY !== undefined ? { endX, endY } : {}),
      };
    }
    cur = parentStep(cur);
  }
  const blocker = hit === null ? 'another element' : `<${hit.tagName.toLowerCase()}>`;
  return { ok: false, reason: `${blocker} intercepts pointer events`, intercepted: true };
}

/**
 * Page-side: maps a point or clipped target rect (and optional swipe end point)
 * from an `<iframe>`'s content viewport into its parent frame's viewport —
 * accounting for ancestor `perspective`, CSS `zoom`, `rotate`, `scale`, and
 * `transform` across shadow/slot boundaries with homogeneous `/ w` projection —
 * clips projected target rects to the parent viewport, and verifies no overlay
 * in the parent document intercepts the mapped point.
 */
function hitTestFrameInParent(
  frameElement: Element,
  args: {
    readonly x: number;
    readonly y: number;
    readonly rect?: ClipBox;
    readonly endX?: number;
    readonly endY?: number;
    readonly scrollBlock: 'nearest' | 'center' | 'end' | 'start' | null;
  },
): FramePointResult {
  if (!frameElement.isConnected) return { ok: false, reason: 'frame is detached', detached: true };
  if (args.scrollBlock !== null) {
    frameElement.scrollIntoView({ block: args.scrollBlock, inline: args.scrollBlock, behavior: 'instant' });
  }
  const parentStep = (node: Node): Node | null =>
    (node instanceof Element ? node.assignedSlot : null) ??
    node.parentNode ??
    (node instanceof ShadowRoot ? node.host : null);

  const parseOrigin = (str: string, refW: number, refH: number): [number, number, number] => {
    const parts = str.trim().split(/\s+/);
    const parse = (tok: string | undefined, ref: number): number => {
      if (tok === undefined || tok === '') return 0;
      return tok.endsWith('%') ? (Number.parseFloat(tok) / 100) * ref : Number.parseFloat(tok) || 0;
    };
    return [parse(parts[0], refW), parse(parts[1], refH), parse(parts[2], 0)];
  };

  const style = getComputedStyle(frameElement);
  const offsetX = frameElement.clientLeft + (Number.parseFloat(style.paddingLeft) || 0);
  const offsetY = frameElement.clientTop + (Number.parseFloat(style.paddingTop) || 0);

  // Build the cumulative 3D transform/zoom/perspective matrix from outermost
  // ancestor down to `frameElement`, crossing slots and shadow hosts.
  const chain: Element[] = [];
  for (let node: Node | null = frameElement; node !== null; node = parentStep(node)) {
    if (node instanceof Element) chain.push(node);
  }
  let matrix = new DOMMatrix();
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const el = chain[i]!;
    const elHtml = el as HTMLElement;
    const cs = getComputedStyle(el);
    const parent = i + 1 < chain.length ? chain[i + 1]! : null;
    if (parent !== null) {
      const pcs = getComputedStyle(parent);
      if (pcs.perspective && pcs.perspective !== 'none') {
        const pVal = Number.parseFloat(pcs.perspective);
        if (Number.isFinite(pVal) && pVal > 0) {
          const parentHtml = parent as HTMLElement;
          const [pox, poy] = parseOrigin(pcs.perspectiveOrigin, parentHtml.offsetWidth || 0, parentHtml.offsetHeight || 0);
          const relLeft = elHtml.offsetParent === parent ? elHtml.offsetLeft : elHtml.offsetLeft - parentHtml.offsetLeft;
          const relTop = elHtml.offsetParent === parent ? elHtml.offsetTop : elHtml.offsetTop - parentHtml.offsetTop;
          const ox = pox - relLeft;
          const oy = poy - relTop;
          const pm = new DOMMatrix()
            .translate(ox, oy)
            .multiply(new DOMMatrix(`perspective(${pVal}px)`))
            .translate(-ox, -oy);
          matrix = matrix.multiply(pm);
        }
      }
    }
    const zoom = Number.parseFloat(cs.zoom);
    if (Number.isFinite(zoom) && zoom > 0 && zoom !== 1) matrix = matrix.scale(zoom, zoom);
    const parts: string[] = [];
    if (cs.rotate && cs.rotate !== 'none') {
      const vals = cs.rotate.trim().split(/\s+/);
      if (vals.length === 1) parts.push(`rotate(${vals[0]})`);
      else if (vals.length === 2 && vals[0] === 'x') parts.push(`rotate3d(1, 0, 0, ${vals[1]})`);
      else if (vals.length === 2 && vals[0] === 'y') parts.push(`rotate3d(0, 1, 0, ${vals[1]})`);
      else if (vals.length === 2 && vals[0] === 'z') parts.push(`rotate3d(0, 0, 1, ${vals[1]})`);
      else if (vals.length === 4) parts.push(`rotate3d(${vals.join(', ')})`);
    }
    if (cs.scale && cs.scale !== 'none') {
      const vals = cs.scale.trim().split(/\s+/);
      parts.push(vals.length === 3 ? `scale3d(${vals.join(', ')})` : `scale(${vals.join(', ')})`);
    }
    if (cs.transform && cs.transform !== 'none') parts.push(cs.transform);
    if (parts.length > 0) {
      const [tox, toy, toz] = parseOrigin(cs.transformOrigin, elHtml.offsetWidth || 0, elHtml.offsetHeight || 0);
      const lm = new DOMMatrix()
        .translate(tox, toy, toz)
        .multiply(new DOMMatrix(parts.join(' ')))
        .translate(-tox, -toy, -toz);
      matrix = matrix.multiply(lm);
    }
  }

  const project = (px: number, py: number): { readonly x: number; readonly y: number } => {
    const p = matrix.transformPoint(new DOMPoint(px, py, 0, 1));
    return p.w !== 0 ? { x: p.x / p.w, y: p.y / p.w } : { x: p.x, y: p.y };
  };

  const frameHtml = frameElement as HTMLElement;
  const w = frameHtml.offsetWidth;
  const h = frameHtml.offsetHeight;
  const corners = [project(0, 0), project(w, 0), project(0, h), project(w, h)];
  const minX = Math.min(...corners.map((c) => c.x));
  const minY = Math.min(...corners.map((c) => c.y));
  const rect = frameElement.getBoundingClientRect();
  const mapPoint = (cx: number, cy: number): { readonly x: number; readonly y: number } => {
    const mapped = project(offsetX + cx, offsetY + cy);
    return { x: rect.left + (mapped.x - minX), y: rect.top + (mapped.y - minY) };
  };

  let px: number;
  let py: number;
  let nextRect: ClipBox | undefined;
  let mappedEnd: { readonly x: number; readonly y: number } | undefined;

  if (args.rect !== undefined) {
    // Project the target's 4 corners and clip the quad to the parent viewport
    // (Sutherland-Hodgman), so perspective-rotated targets whose unclipped
    // center falls off-screen still resolve to their visible on-screen center.
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    type Pt = { readonly x: number; readonly y: number };
    const clipEdge = (poly: readonly Pt[], inside: (p: Pt) => boolean, intersect: (a: Pt, b: Pt) => Pt): Pt[] => {
      const out: Pt[] = [];
      for (let i = 0; i < poly.length; i += 1) {
        const a = poly[i]!;
        const b = poly[(i + 1) % poly.length]!;
        const aIn = inside(a);
        const bIn = inside(b);
        if (aIn) out.push(a);
        if (aIn !== bIn) out.push(intersect(a, b));
      }
      return out;
    };
    let poly: Pt[] = [
      mapPoint(args.rect.left, args.rect.top),
      mapPoint(args.rect.right, args.rect.top),
      mapPoint(args.rect.right, args.rect.bottom),
      mapPoint(args.rect.left, args.rect.bottom),
    ];
    poly = clipEdge(poly, (p) => p.x >= 0, (a, b) => ({ x: 0, y: a.y + ((b.y - a.y) * (0 - a.x)) / (b.x - a.x) }));
    poly = clipEdge(poly, (p) => p.x <= vw, (a, b) => ({ x: vw, y: a.y + ((b.y - a.y) * (vw - a.x)) / (b.x - a.x) }));
    poly = clipEdge(poly, (p) => p.y >= 0, (a, b) => ({ x: a.x + ((b.x - a.x) * (0 - a.y)) / (b.y - a.y), y: 0 }));
    poly = clipEdge(poly, (p) => p.y <= vh, (a, b) => ({ x: a.x + ((b.x - a.x) * (vh - a.y)) / (b.y - a.y), y: vh }));
    if (poly.length < 3) return { ok: false, reason: 'element is outside of the viewport', intercepted: true };
    const cx = poly.reduce((sum, p) => sum + p.x, 0) / poly.length;
    const cy = poly.reduce((sum, p) => sum + p.y, 0) / poly.length;
    px = Math.floor(cx);
    py = Math.floor(cy);
    nextRect = {
      left: Math.min(...poly.map((p) => p.x)),
      top: Math.min(...poly.map((p) => p.y)),
      right: Math.max(...poly.map((p) => p.x)),
      bottom: Math.max(...poly.map((p) => p.y)),
    };
  } else {
    const mappedStart = mapPoint(args.x, args.y);
    mappedEnd = args.endX !== undefined && args.endY !== undefined ? mapPoint(args.endX, args.endY) : undefined;
    px = Math.floor(mappedStart.x);
    py = Math.floor(mappedStart.y);
  }

  if (px < 0 || px >= window.innerWidth || py < 0 || py >= window.innerHeight) {
    return { ok: false, reason: 'element is outside of the viewport', intercepted: true };
  }
  const closed: WeakMap<Element, ShadowRoot> | undefined = Reflect.get(globalThis, Symbol.for('e2e.closedShadowRoots'));
  let hit: Element | null = document.elementFromPoint(px, py);
  while (hit !== null) {
    const root = hit.shadowRoot ?? closed?.get(hit);
    if (root == null) break;
    const inner = root.elementFromPoint(px, py);
    if (inner === null || inner === hit) break;
    hit = inner;
  }
  let cur: Node | null = hit;
  while (cur !== null) {
    if (cur === frameElement) {
      return {
        ok: true,
        x: px,
        y: py,
        ...(nextRect === undefined ? {} : { rect: nextRect }),
        ...(mappedEnd === undefined ? {} : { endX: mappedEnd.x, endY: mappedEnd.y }),
      };
    }
    cur = parentStep(cur);
  }
  const blocker = hit === null ? 'another element' : `<${hit.tagName.toLowerCase()}>`;
  return { ok: false, reason: `${blocker} intercepts pointer events`, intercepted: true };
}

/** Scrolls every ancestor `<iframe>` of `handle` into view (outermost first) so off-screen cross-origin frames unthrottle before stability checks. */
async function scrollAncestorFramesIntoView(handle: ElementHandle<Element>): Promise<void> {
  const frames: ElementHandle<Node>[] = [];
  try {
    let frame = await handle.ownerFrame();
    while (frame !== null && frame.parentFrame() !== null) {
      frames.push(await frame.frameElement());
      frame = frame.parentFrame();
    }
    for (let i = frames.length - 1; i >= 0; i -= 1) {
      await frames[i]!.evaluate((node) => {
        if (node instanceof Element) node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      }).catch(() => undefined);
    }
  } finally {
    for (const fe of frames) void fe.dispose().catch(() => undefined);
  }
}

/**
 * Waits until `target` (or `label` when provided) is visible, stable, enabled
 * (when required), and unobstructed in its own document and every ancestor
 * document, then returns the verified top-page viewport point without sending
 * any mouse or touch input.
 */
export async function resolveActionableTouchPoint(
  target: ActionTarget,
  verb: string,
  deadline: Deadline,
  signal: AbortSignal,
  options: {
    readonly label?: ElementHandle<HTMLLabelElement>;
    readonly position?: { readonly x: number; readonly y: number } | null;
    readonly requireEnabled?: boolean;
    readonly scroll?: boolean;
    readonly swipe?: { readonly direction: ScrollDirection; readonly momentum: Momentum };
  } = {},
): Promise<{ readonly page: Page; readonly point: ViewportPoint; readonly end?: ViewportPoint }> {
  const remaining = (): number => Math.max(1, deadline.remaining());
  const requireEnabled = options.requireEnabled ?? true;
  const allowScroll = options.scroll ?? true;
  const swipeArg = options.swipe === undefined
    ? null
    : { direction: options.swipe.direction, ratio: touchSwipeRatio(options.swipe.momentum), minPx: MIN_TOUCH_SWIPE_PX };
  let lastReason = 'element is not actionable';
  let resolvedPoint: ViewportPoint | undefined;
  let resolvedEnd: ViewportPoint | undefined;
  let attempt = 0;
  let needsRetryScroll = false;
  let retryScrollIndex = 0;
  await pollCondition({
    deadline,
    signal,
    negated: false,
    evaluate: async () => {
      const first = attempt === 0;
      attempt += 1;
      let ownedHandle: ElementHandle<Element> | undefined;
      try {
        const handle: ElementHandle<Element> =
          options.label !== undefined
            ? options.label
            : target.kind === 'element'
              ? target.element
              : (ownedHandle = await target.locator.elementHandle({ timeout: remaining() }));
        // Scroll ancestor iframes into view before waiting for stability so
        // Chromium unthrottles animation frames in off-screen cross-origin frames.
        if (allowScroll && first) {
          await scrollAncestorFramesIntoView(handle);
        }
        if (!(await handle.isVisible())) {
          lastReason = 'element is not visible';
          return undefined;
        }
        await handle.waitForElementState('stable', { timeout: remaining() });
        if (!(await handle.isVisible())) {
          lastReason = 'element is not visible';
          return undefined;
        }
        if (requireEnabled && !(await handle.isEnabled())) {
          lastReason = 'element is not enabled';
          return undefined;
        }
        const scrollBlock: ScrollBlock | null =
          !allowScroll
            ? null
            : needsRetryScroll
              ? RETRY_SCROLL_BLOCKS[retryScrollIndex++ % RETRY_SCROLL_BLOCKS.length]!
              : 'nearest';
        const result = await handle.evaluate(visiblePointInFrame, {
          position: options.position ?? null,
          scrollBlock,
          swipe: swipeArg,
        });
        if (!result.ok) {
          if (result.detached === true) throw new EngineError('NODE_STALE', result.reason, { retryable: true });
          needsRetryScroll = result.intercepted === true;
          lastReason = result.reason;
          return undefined;
        }
        let x = result.x;
        let y = result.y;
        let activeRect = result.rect;
        let endX = result.endX;
        let endY = result.endY;
        let frame = await handle.ownerFrame();
        while (frame !== null && frame.parentFrame() !== null) {
          const iframeEl = await frame.frameElement();
          try {
            const parentHit = await iframeEl.evaluate(hitTestFrameInParent, {
              x,
              y,
              ...(activeRect === undefined ? {} : { rect: activeRect }),
              ...(endX === undefined || endY === undefined ? {} : { endX, endY }),
              scrollBlock,
            });
            if (!parentHit.ok) {
              if (parentHit.detached === true) throw new EngineError('NODE_STALE', parentHit.reason, { retryable: true });
              needsRetryScroll = parentHit.intercepted === true;
              lastReason = parentHit.reason;
              return undefined;
            }
            x = parentHit.x;
            y = parentHit.y;
            activeRect = parentHit.rect;
            endX = parentHit.endX;
            endY = parentHit.endY;
          } finally {
            void iframeEl.dispose().catch(() => undefined);
          }
          frame = frame.parentFrame();
        }
        resolvedPoint = { x: Math.floor(x), y: Math.floor(y) };
        if (endX !== undefined && endY !== undefined) {
          resolvedEnd = nearestPixel({ x: endX, y: endY });
        }
        return true;
      } catch (cause) {
        if (!first && isPwTimeout(cause)) return undefined;
        throw cause;
      } finally {
        void ownedHandle?.dispose().catch(() => undefined);
      }
    },
    onTimeout: () =>
      new EngineError('NOT_ACTIONABLE', `${verb} did not become actionable in time: ${lastReason}`, { retryable: false }),
  });
  signal.throwIfAborted();
  if (resolvedPoint === undefined) {
    throw new EngineError('NOT_ACTIONABLE', `${verb} target has no visible bounding box`, { retryable: false });
  }
  const page = await targetPage(target);
  return resolvedEnd === undefined ? { page, point: resolvedPoint } : { page, point: resolvedPoint, end: resolvedEnd };
}

/** Opens a CDP session on `page`, runs `fn`, and detaches in `finally`. Throws `UNSUPPORTED_CAPABILITY` on non-chromium browsers. */
async function withTouchCdp<T>(page: Page, verb: string, signal: AbortSignal | undefined, fn: (cdp: CDPSession) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const browserName = page.context().browser?.()?.browserType?.().name();
  if (browserName !== undefined && browserName !== 'chromium') {
    throw new EngineError(
      'UNSUPPORTED_CAPABILITY',
      `touch ${verb} is not supported on ${browserName}; only chromium supports touch hold and drag gestures`,
      { retryable: false },
    );
  }
  const cdp = await page.context().newCDPSession(page);
  try {
    return await fn(cdp);
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

/** CDP Input modifier bitmask (Alt=1, Control=2, Meta=4, Shift=8) for keys currently held on `page`. */
function cdpModifiers(page: Page): number {
  const held = HELD_BY_CALLER.get(page);
  if (held === undefined || held.size === 0) return 0;
  return (
    (held.has('Alt') ? 1 : 0) |
    (held.has('Control') ? 2 : 0) |
    (held.has('Meta') ? 4 : 0) |
    (held.has('Shift') ? 8 : 0)
  );
}

/** Dispatches one CDP touch event; `touchEnd` and `touchCancel` carry no active touch points. */
async function sendTouch(
  cdp: CDPSession,
  type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel',
  point?: ViewportPoint,
  modifiers = 0,
): Promise<void> {
  await cdp.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: point === undefined ? [] : [point],
    ...(modifiers === 0 ? {} : { modifiers }),
  });
}

/** Wraps a failure that happened after touch input was already sent, leaving aborts and already-classified errors intact. */
function postDispatchError(verb: string, cause: unknown, signal?: AbortSignal): unknown {
  if (signal?.aborted === true) return cause;
  if (isClassified(cause)) return cause;
  return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${verb} failed after touch input was dispatched`, {
    retryable: false,
    cause,
  });
}

/** Waits one frame after a swipe finishes, reporting any post-dispatch failure (such as navigation) as `ACTION_MAY_HAVE_COMMITTED`. */
async function awaitSwipeFrame(page: Page, signal?: AbortSignal): Promise<void> {
  await page.evaluate(nextRenderedFrame).catch((cause: unknown) => {
    throw postDispatchError('swipe', cause, signal);
  });
}

/**
 * Matches Playwright's `keyboard.ensureModifiers(modifiers)`: while `fn` runs,
 * holds exactly `modifiers` by temporarily lifting any unrelated caller-held
 * modifiers and pressing any missing requested modifiers, then restores the
 * caller's modifier state afterward.
 */
export async function withHeldModifiers<T>(
  page: Page,
  modifiers: readonly KeyModifier[] | undefined,
  verb: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  if (modifiers === undefined || modifiers.length === 0) return fn();
  const alreadyHeld = HELD_BY_CALLER.get(page);
  const wantedCanonical = new Set<CanonicalModifier>();
  for (const modifier of modifiers) {
    const canonical = canonicalModifier(modifier);
    if (canonical !== undefined) wantedCanonical.add(canonical);
  }
  const toRelease = alreadyHeld === undefined ? [] : [...alreadyHeld].filter((mod) => !wantedCanonical.has(mod));
  const toPress = modifiers.filter((modifier) => {
    const canonical = canonicalModifier(modifier);
    return canonical === undefined || !(alreadyHeld?.has(canonical) ?? false);
  });
  if (toRelease.length === 0 && toPress.length === 0) return fn();
  const released: CanonicalModifier[] = [];
  const pressed: KeyModifier[] = [];
  let result: T;
  try {
    for (const modifier of toRelease) {
      await page.keyboard.up(modifier);
      released.push(modifier);
    }
    for (const modifier of toPress) {
      await page.keyboard.down(modifier);
      pressed.push(modifier);
    }
    result = await fn();
  } catch (cause) {
    for (const modifier of pressed.toReversed()) await page.keyboard.up(modifier).catch(() => undefined);
    for (const modifier of released) await page.keyboard.down(modifier).catch(() => undefined);
    throw cause;
  }
  const failures: unknown[] = [];
  for (const modifier of pressed.toReversed()) {
    await page.keyboard.up(modifier).catch((cause: unknown) => { failures.push(cause); });
  }
  for (const modifier of released) {
    await page.keyboard.down(modifier).catch((cause: unknown) => { failures.push(cause); });
  }
  if (failures.length > 0) throw postDispatchError(verb, failures[0], signal);
  return result;
}

/**
 * Sends `count` touch taps at one fixed viewport point. Any failure inside
 * `touchscreen.tap` surfaces as non-retryable `ACTION_MAY_HAVE_COMMITTED` so
 * the runner never replays a committed touch and closing tabs succeed cleanly.
 */
export async function tapTouchPoints(
  page: Page,
  at: ViewportPoint,
  count: number,
  verb: string,
  options: { signal?: AbortSignal; modifiers?: readonly KeyModifier[] } = {},
): Promise<void> {
  const point = nearestPixel(at);
  await withHeldModifiers(page, options.modifiers, verb, options.signal, async () => {
    for (let i = 0; i < count; i += 1) {
      options.signal?.throwIfAborted();
      try {
        await page.touchscreen.tap(point.x, point.y);
      } catch (cause) {
        throw postDispatchError(verb, cause, options.signal);
      }
    }
  });
}

/** Holds a single touch point at `at` for `durationMs` and then releases it. */
export async function performTouchLongPress(
  page: Page,
  at: ViewportPoint,
  durationMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const point = nearestPixel(at);
  const modifiers = cdpModifiers(page);
  await withTouchCdp(page, 'longPress', signal, async (cdp) => {
    signal?.throwIfAborted();
    let down = false;
    try {
      await sendTouch(cdp, 'touchStart', point, modifiers);
      down = true;
      await setTimeout(durationMs, undefined, { signal });
      signal?.throwIfAborted();
      await sendTouch(cdp, 'touchEnd', undefined, modifiers);
      down = false;
    } catch (cause) {
      if (down) await sendTouch(cdp, 'touchCancel', undefined, modifiers).catch(() => undefined);
      if (down) throw postDispatchError('longPress', cause, signal);
      throw cause;
    }
  });
}

/**
 * Drags a single touch point from `start` to `end`, paced over `durationMs`
 * when given. When `settleMs` is set, holds at `end` and repeats the final
 * `touchMove` before lifting so Chromium does not add fling momentum.
 */
export async function performTouchDrag(
  page: Page,
  start: ViewportPoint,
  end: ViewportPoint,
  options: { readonly durationMs?: number; readonly settleMs?: number; readonly signal?: AbortSignal } = {},
): Promise<void> {
  const from = nearestPixel(start);
  const to = nearestPixel(end);
  const { durationMs, settleMs, signal } = options;
  const modifiers = cdpModifiers(page);
  await withTouchCdp(page, 'drag', signal, async (cdp) => {
    signal?.throwIfAborted();
    let down = false;
    try {
      await sendTouch(cdp, 'touchStart', from, modifiers);
      down = true;
      const steps = durationMs === undefined ? DEFAULT_TOUCH_STEPS : Math.max(2, Math.round(durationMs / 16));
      const startedAt = performance.now();
      for (let step = 1; step <= steps; step += 1) {
        if (durationMs !== undefined) {
          const due = startedAt + (durationMs * step) / steps;
          await setTimeout(Math.max(0, due - performance.now()), undefined, { signal });
        } else {
          signal?.throwIfAborted();
        }
        await sendTouch(cdp, 'touchMove', nearestPixel({
          x: from.x + ((to.x - from.x) * step) / steps,
          y: from.y + ((to.y - from.y) * step) / steps,
        }), modifiers);
      }
      if (settleMs !== undefined) {
        await setTimeout(settleMs, undefined, { signal });
        signal?.throwIfAborted();
        await sendTouch(cdp, 'touchMove', to, modifiers);
      }
      signal?.throwIfAborted();
      await sendTouch(cdp, 'touchEnd', undefined, modifiers);
      down = false;
    } catch (cause) {
      if (down) await sendTouch(cdp, 'touchCancel', undefined, modifiers).catch(() => undefined);
      if (down) throw postDispatchError('drag', cause, signal);
      throw cause;
    }
  });
}

/** Swipes along an explicit path from `start` to `end`, refusing paths shorter than `MIN_TOUCH_SWIPE_PX` before touching down. */
export async function performTouchPathSwipe(
  page: Page,
  start: ViewportPoint,
  end: ViewportPoint,
  options: { readonly durationMs?: number; readonly signal?: AbortSignal } = {},
): Promise<void> {
  const from = nearestPixel(start);
  const to = nearestPixel(end);
  if (Math.hypot(to.x - from.x, to.y - from.y) < MIN_TOUCH_SWIPE_PX) {
    throw new EngineError('NOT_ACTIONABLE', 'the requested touch swipe path is too short for the browser to read as a pan', {
      retryable: false,
    });
  }
  await performTouchDrag(page, from, to, options);
}

/**
 * Drags one target onto another with a touch gesture: scrolls both endpoints
 * into view as needed, then validates and dispatches between the exact points
 * that passed hit-testing in the final layout without moving the mouse.
 */
export async function performTouchElementDrag(
  source: ActionTarget,
  destination: ActionTarget,
  timeout: number,
  signal: AbortSignal,
): Promise<void> {
  const deadline = new Deadline(timeout);
  await resolveActionableTouchPoint(destination, 'dragTo', deadline, signal, { requireEnabled: false });
  const src = await resolveActionableTouchPoint(source, 'dragTo', deadline, signal);
  const dest = await resolveActionableTouchPoint(destination, 'dragTo', deadline, signal, {
    requireEnabled: false,
    scroll: false,
  });
  signal.throwIfAborted();
  await performTouchDrag(src.page, src.point, dest.point, { signal });
}

/** Swipes the viewport so content scrolls in `direction` (finger moves opposite of `direction`). */
export async function performTouchViewportSwipe(
  page: Page,
  direction: ScrollDirection,
  momentum: Momentum,
  signal?: AbortSignal,
): Promise<void> {
  const viewport = await currentViewport(page);
  const vertical = direction === 'up' || direction === 'down';
  const span = Math.round((vertical ? viewport.height : viewport.width) * touchSwipeRatio(momentum));
  if (viewport.width < 2 || viewport.height < 2 || span < MIN_TOUCH_SWIPE_PX) {
    throw new EngineError('NOT_ACTIONABLE', 'not enough visible room in the viewport for a touch swipe', { retryable: false });
  }
  const cx = viewport.width / 2;
  const cy = viewport.height / 2;
  const half = span / 2;
  let start: ViewportPoint;
  let end: ViewportPoint;
  switch (direction) {
    case 'down':
      start = { x: cx, y: cy + half };
      end = { x: cx, y: cy - half };
      break;
    case 'up':
      start = { x: cx, y: cy - half };
      end = { x: cx, y: cy + half };
      break;
    case 'right':
      start = { x: cx + half, y: cy };
      end = { x: cx - half, y: cy };
      break;
    case 'left':
      start = { x: cx - half, y: cy };
      end = { x: cx + half, y: cy };
      break;
  }
  await performTouchDrag(page, start, end, {
    ...(momentum === 'fast' ? {} : { settleMs: SWIPE_SETTLE_MS }),
    ...(signal === undefined ? {} : { signal }),
  });
  await awaitSwipeFrame(page, signal);
}

/** Swipes starting at `at` so content under `at` scrolls in `direction`. */
export async function performTouchPointSwipe(
  page: Page,
  at: ViewportPoint,
  direction: ScrollDirection,
  momentum: Momentum,
  signal?: AbortSignal,
): Promise<void> {
  const viewport = await currentViewport(page);
  const start = nearestPixel(at);
  const extent = direction === 'up' || direction === 'down' ? viewport.height : viewport.width;
  const distance = Math.max(1, Math.round(extent * touchSwipeRatio(momentum)));
  const clampX = (x: number): number => Math.min(viewport.width - 1, Math.max(1, x));
  const clampY = (y: number): number => Math.min(viewport.height - 1, Math.max(1, y));
  let end: ViewportPoint;
  switch (direction) {
    case 'down':
      end = { x: start.x, y: clampY(start.y - distance) };
      break;
    case 'up':
      end = { x: start.x, y: clampY(start.y + distance) };
      break;
    case 'right':
      end = { x: clampX(start.x - distance), y: start.y };
      break;
    case 'left':
      end = { x: clampX(start.x + distance), y: start.y };
      break;
  }
  if (Math.hypot(end.x - start.x, end.y - start.y) < MIN_TOUCH_SWIPE_PX) {
    throw new EngineError('NOT_ACTIONABLE', 'not enough room from the starting point to pan in that direction', {
      retryable: false,
    });
  }
  await performTouchDrag(page, start, end, {
    ...(momentum === 'fast' ? {} : { settleMs: SWIPE_SETTLE_MS }),
    ...(signal === undefined ? {} : { signal }),
  });
  await awaitSwipeFrame(page, signal);
}

/** Verifies the swipe's actual start point on `target` is visible and unobstructed without moving the mouse, then swipes. */
export async function performTouchElementSwipe(
  target: ActionTarget,
  direction: ScrollDirection,
  momentum: Momentum,
  timeout: number,
  signal: AbortSignal,
): Promise<void> {
  const deadline = new Deadline(timeout);
  const { page, point: start, end } = await resolveActionableTouchPoint(target, 'swipe', deadline, signal, {
    requireEnabled: false,
    swipe: { direction, momentum },
  });
  if (end === undefined || Math.hypot(end.x - start.x, end.y - start.y) < MIN_TOUCH_SWIPE_PX) {
    throw new EngineError('NOT_ACTIONABLE', 'not enough visible room in the element for a touch swipe', { retryable: false });
  }
  await performTouchDrag(page, start, end, {
    ...(momentum === 'fast' ? {} : { settleMs: SWIPE_SETTLE_MS }),
    signal,
  });
  await awaitSwipeFrame(page, signal);
}
