/**
 * Touch input helpers for `web({ touchscreen: true })`: zero-input
 * visible-point actionability checks (including ARIA disabled, slotted and
 * recorded closed shadow DOM, and transformed ancestor-frame overlays),
 * multi-tap at one resolved point, press-and-hold, touch drags, and settled
 * touch swipes via CDP `Input.dispatchTouchEvent`. Every gesture cancels its
 * active touch point on error/abort and turns post-dispatch failures into
 * non-retryable `ACTION_MAY_HAVE_COMMITTED` so the runner never replays
 * committed touches.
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
const MIN_TOUCH_SWIPE_PX = 12;

/** Pause at the final swipe point before lifting so Chromium does not fling after return. */
const SWIPE_SETTLE_MS = 60;

/** Canonical modifier names tracked across `context.keyboard.down` / `up` / `press` matching Playwright's modifier bitmask so gesture modifiers preserve caller-held keys. */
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

/** Records a caller's `context.keyboard.down`, `up`, or `press` call (including chords like `Shift+a`) matching Playwright's modifier mask. */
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

type FramePointResult =
  | {
      readonly ok: true;
      readonly x: number;
      readonly y: number;
      readonly endX?: number;
      readonly endY?: number;
    }
  | { readonly ok: false; readonly reason: string; readonly detached?: boolean };

/**
 * Page-side: optionally scrolls `element` minimally into view, picks one
 * visible point (or the actual swipe start/end points when `swipe` is set),
 * and hit-tests through open and recorded closed shadow roots and slots to
 * verify no overlay intercepts pointer events. Sends no mouse or touch input.
 */
function visiblePointInFrame(
  element: Element,
  args: {
    readonly position: { readonly x: number; readonly y: number } | null;
    readonly scroll: boolean;
    readonly swipe: { readonly direction: ScrollDirection; readonly ratio: number; readonly minPx: number } | null;
  },
): FramePointResult {
  if (!element.isConnected) return { ok: false, reason: 'element is detached', detached: true };

  if (args.scroll) element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const box = element.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let x: number | undefined;
  let y: number | undefined;
  let endX: number | undefined;
  let endY: number | undefined;

  if (args.swipe !== null) {
    const left = Math.max(0, box.left);
    const top = Math.max(0, box.top);
    const right = Math.min(vw, box.right);
    const bottom = Math.min(vh, box.bottom);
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
    if (px >= 0 && px < vw && py >= 0 && py < vh) {
      x = px;
      y = py;
    }
  } else {
    const rects = [...element.getClientRects()];
    if (rects.length === 0) return { ok: false, reason: 'element is not visible' };
    for (const rect of rects) {
      const left = Math.max(0, rect.left);
      const top = Math.max(0, rect.top);
      const right = Math.min(vw, rect.right);
      const bottom = Math.min(vh, rect.bottom);
      if (right - left >= 1 && bottom - top >= 1) {
        // Floor rather than round so a 1 px target at [99, 100) stays at 99 instead of spilling onto 100.
        x = Math.floor((left + right) / 2);
        y = Math.floor((top + bottom) / 2);
        break;
      }
    }
  }

  if (x === undefined || y === undefined) return { ok: false, reason: 'element is outside of the viewport' };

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
      return endX !== undefined && endY !== undefined ? { ok: true, x, y, endX, endY } : { ok: true, x, y };
    }
    cur = (cur instanceof Element ? cur.assignedSlot : null) ?? cur.parentNode ?? (cur instanceof ShadowRoot ? cur.host : null);
  }
  const blocker = hit === null ? 'another element' : `<${hit.tagName.toLowerCase()}>`;
  return { ok: false, reason: `${blocker} intercepts pointer events` };
}

/**
 * Page-side: maps a point (and optional swipe end point) from an `<iframe>`'s
 * content viewport into its parent frame's viewport — accounting for CSS
 * `zoom`, `rotate`, `scale`, and `transform` across shadow boundaries — and
 * verifies no overlay in the parent document intercepts the mapped start point.
 */
function hitTestFrameInParent(
  frameElement: Element,
  args: {
    readonly x: number;
    readonly y: number;
    readonly endX?: number;
    readonly endY?: number;
  },
):
  | { readonly ok: true; readonly x: number; readonly y: number; readonly endX?: number; readonly endY?: number }
  | { readonly ok: false; readonly reason: string; readonly detached?: boolean } {
  if (!frameElement.isConnected) return { ok: false, reason: 'frame is detached', detached: true };
  const parentStep = (node: Node): Node | null =>
    (node instanceof Element ? node.assignedSlot : null) ??
    node.parentNode ??
    (node instanceof ShadowRoot ? node.host : null);

  const style = getComputedStyle(frameElement);
  const offsetX = frameElement.clientLeft + (Number.parseFloat(style.paddingLeft) || 0);
  const offsetY = frameElement.clientTop + (Number.parseFloat(style.paddingTop) || 0);

  // Build the cumulative transform/zoom matrix from root down to `frameElement`,
  // crossing slots and shadow hosts. Pure `translate` cancels out when anchoring
  // to `getBoundingClientRect()` (and may hold `%` that `DOMMatrix` rejects).
  const chain: Element[] = [];
  for (let node: Node | null = frameElement; node !== null; node = parentStep(node)) {
    if (node instanceof Element) chain.push(node);
  }
  let matrix = new DOMMatrix();
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const cs = getComputedStyle(chain[i]!);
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
    if (parts.length > 0) matrix = matrix.multiply(new DOMMatrix(parts.join(' ')));
  }
  const elHtml = frameElement as HTMLElement;
  const w = elHtml.offsetWidth;
  const h = elHtml.offsetHeight;
  const corners = [
    matrix.transformPoint(new DOMPoint(0, 0)),
    matrix.transformPoint(new DOMPoint(w, 0)),
    matrix.transformPoint(new DOMPoint(0, h)),
    matrix.transformPoint(new DOMPoint(w, h)),
  ];
  const minX = Math.min(...corners.map((c) => c.x));
  const minY = Math.min(...corners.map((c) => c.y));
  const rect = frameElement.getBoundingClientRect();
  const mapPoint = (cx: number, cy: number): { readonly x: number; readonly y: number } => {
    const mapped = matrix.transformPoint(new DOMPoint(offsetX + cx, offsetY + cy));
    return { x: rect.left + (mapped.x - minX), y: rect.top + (mapped.y - minY) };
  };

  const mappedStart = mapPoint(args.x, args.y);
  const mappedEnd = args.endX !== undefined && args.endY !== undefined ? mapPoint(args.endX, args.endY) : undefined;
  const px = Math.floor(mappedStart.x);
  const py = Math.floor(mappedStart.y);
  if (px < 0 || px >= window.innerWidth || py < 0 || py >= window.innerHeight) {
    return { ok: false, reason: 'element is outside of the viewport' };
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
      return mappedEnd === undefined
        ? { ok: true, x: px, y: py }
        : { ok: true, x: px, y: py, endX: mappedEnd.x, endY: mappedEnd.y };
    }
    cur = parentStep(cur);
  }
  const blocker = hit === null ? 'another element' : `<${hit.tagName.toLowerCase()}>`;
  return { ok: false, reason: `${blocker} intercepts pointer events` };
}

/**
 * Waits until `target` (or `label` when provided) is visible, enabled (when
 * required), and unobstructed in its own document and every ancestor document,
 * then returns the verified top-page viewport point without sending any mouse
 * or touch input.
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
  const args = {
    position: options.position ?? null,
    scroll: options.scroll ?? true,
    swipe: options.swipe === undefined
      ? null
      : { direction: options.swipe.direction, ratio: touchSwipeRatio(options.swipe.momentum), minPx: MIN_TOUCH_SWIPE_PX },
  };
  let lastReason = 'element is not actionable';
  let resolvedPoint: ViewportPoint | undefined;
  let resolvedEnd: ViewportPoint | undefined;
  let firstRead = true;
  await pollCondition({
    deadline,
    signal,
    negated: false,
    evaluate: async () => {
      const first = firstRead;
      firstRead = false;
      let ownedHandle: ElementHandle<Element> | undefined;
      try {
        const handle: ElementHandle<Element> =
          options.label !== undefined
            ? options.label
            : target.kind === 'element'
              ? target.element
              : (ownedHandle = await target.locator.elementHandle({ timeout: remaining() }));
        await handle.waitForElementState('stable', { timeout: remaining() });
        if (requireEnabled && !(await handle.isEnabled())) {
          lastReason = 'element is not enabled';
          return undefined;
        }
        const result = await handle.evaluate(visiblePointInFrame, args);
        if (!result.ok) {
          if (result.detached === true) throw new EngineError('NODE_STALE', result.reason, { retryable: true });
          lastReason = result.reason;
          return undefined;
        }
        let x = result.x;
        let y = result.y;
        let endX = result.endX;
        let endY = result.endY;
        let frame = await handle.ownerFrame();
        while (frame !== null && frame.parentFrame() !== null) {
          const iframeEl = await frame.frameElement();
          try {
            const parentHit = await iframeEl.evaluate(hitTestFrameInParent, {
              x,
              y,
              ...(endX === undefined || endY === undefined ? {} : { endX, endY }),
            });
            if (!parentHit.ok) {
              if (parentHit.detached === true) throw new EngineError('NODE_STALE', parentHit.reason, { retryable: true });
              lastReason = parentHit.reason;
              return undefined;
            }
            x = parentHit.x;
            y = parentHit.y;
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
 * Holds any requested `modifiers` that the caller is not already holding via
 * `context.keyboard.down`, and releases only the keys this call pressed.
 */
async function withHeldModifiers<T>(
  page: Page,
  modifiers: readonly KeyModifier[] | undefined,
  verb: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  if (modifiers === undefined || modifiers.length === 0) return fn();
  const alreadyHeld = HELD_BY_CALLER.get(page);
  const toPress = modifiers.filter((modifier) => {
    const canonical = canonicalModifier(modifier);
    return canonical === undefined || !(alreadyHeld?.has(canonical) ?? false);
  });
  if (toPress.length === 0) return fn();
  const pressed: KeyModifier[] = [];
  let result: T;
  try {
    for (const modifier of toPress) {
      await page.keyboard.down(modifier);
      pressed.push(modifier);
    }
    result = await fn();
  } catch (cause) {
    for (const modifier of pressed.toReversed()) await page.keyboard.up(modifier).catch(() => undefined);
    throw cause;
  }
  const failures: unknown[] = [];
  for (const modifier of pressed.toReversed()) await page.keyboard.up(modifier).catch((cause: unknown) => { failures.push(cause); });
  if (failures.length > 0) throw postDispatchError(verb, failures[0], signal);
  return result;
}

/**
 * Sends `count` touch taps at one fixed viewport point. Once the first tap
 * lands, any failure surfaces as non-retryable `ACTION_MAY_HAVE_COMMITTED` so
 * the runner never replays the gesture.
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
        if (i === 0) throw cause;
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
