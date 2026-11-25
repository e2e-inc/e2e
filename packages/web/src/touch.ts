/**
 * Touch input helpers for `web({ touchscreen: true })` on Chromium: zero-input
 * visible-point actionability checks, multi-tap at one resolved point,
 * press-and-hold, touch drags, and settled touch swipes via CDP
 * `Input.dispatchTouchEvent`. Every gesture cancels its active touch point on
 * error/abort and turns post-dispatch failures into non-retryable
 * `ACTION_MAY_HAVE_COMMITTED` so the runner never replays committed touches.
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
  resolveDragEndpoints,
  targetBoundingBox,
  targetPage,
  type ActionTarget,
  type Rect,
} from './support.ts';

/** Number of intermediate touch moves for an unpaced touch drag or swipe. */
const DEFAULT_TOUCH_STEPS = 8;

/** Minimum pixel travel needed for Chromium to recognize a pan instead of a tap. */
const MIN_TOUCH_SWIPE_PX = 12;

/** Pause at the final swipe point before lifting so Chromium does not fling after return. */
const SWIPE_SETTLE_MS = 60;

type FramePointResult =
  | { readonly ok: true; readonly offsetX: number; readonly offsetY: number }
  | { readonly ok: false; readonly reason: string; readonly detached?: boolean };

/**
 * Page-side: scrolls `element` minimally into view, picks one visible point
 * clipped to the viewport (or the explicit `position` offset), checks enabled
 * state when requested, and hit-tests through open shadow roots to verify no
 * overlay intercepts pointer events. Sends no mouse or touch input.
 */
function visiblePointInFrame(
  element: Element,
  args: { readonly position: { readonly x: number; readonly y: number } | null; readonly requireEnabled: boolean },
): FramePointResult {
  if (!element.isConnected) return { ok: false, reason: 'element is detached', detached: true };
  if (args.requireEnabled && element.matches(':disabled')) return { ok: false, reason: 'element is not enabled' };
  element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const box = element.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let x: number | undefined;
  let y: number | undefined;
  if (args.position !== null) {
    const px = box.left + args.position.x;
    const py = box.top + args.position.y;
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
        x = (left + right) / 2;
        y = (top + bottom) / 2;
        break;
      }
    }
  }
  if (x === undefined || y === undefined) return { ok: false, reason: 'element is outside of the viewport' };
  let hit: Element | null = document.elementFromPoint(x, y);
  while (hit?.shadowRoot != null) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (inner === null || inner === hit) break;
    hit = inner;
  }
  let cur: Node | null = hit;
  let reaches = false;
  while (cur !== null) {
    if (cur === element) {
      reaches = true;
      break;
    }
    cur = cur.parentNode ?? (cur instanceof ShadowRoot ? cur.host : null);
  }
  if (!reaches) {
    const blocker = hit === null ? 'another element' : `<${hit.tagName.toLowerCase()}>`;
    return { ok: false, reason: `${blocker} intercepts pointer events` };
  }
  return { ok: true, offsetX: x - box.left, offsetY: y - box.top };
}

/**
 * Waits until `target` (or `label` when provided) is visible, enabled (when
 * required), and unobstructed, then returns that exact top-page viewport point
 * without sending any mouse or touch input.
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
  } = {},
): Promise<{ readonly page: Page; readonly point: ViewportPoint; readonly box: Rect }> {
  const remaining = (): number => Math.max(1, deadline.remaining());
  const args = { position: options.position ?? null, requireEnabled: options.requireEnabled ?? true };
  let lastReason = 'element is not actionable';
  let resolved: { readonly offsetX: number; readonly offsetY: number } | undefined;
  let firstRead = true;
  await pollCondition({
    deadline,
    signal,
    negated: false,
    evaluate: async () => {
      const first = firstRead;
      firstRead = false;
      try {
        const result =
          options.label !== undefined
            ? await options.label.evaluate(visiblePointInFrame, args)
            : target.kind === 'locator'
              ? await target.locator.evaluate(visiblePointInFrame, args, { timeout: remaining() })
              : await target.element.evaluate(visiblePointInFrame, args);
        if (result.ok) {
          resolved = result;
          return true;
        }
        if (result.detached === true) throw new EngineError('NODE_STALE', result.reason, { retryable: true });
        lastReason = result.reason;
        return undefined;
      } catch (cause) {
        if (!first && isPwTimeout(cause)) return undefined;
        throw cause;
      }
    },
    onTimeout: () =>
      new EngineError('NOT_ACTIONABLE', `${verb} did not become actionable in time: ${lastReason}`, { retryable: false }),
  });
  signal.throwIfAborted();
  const box = options.label !== undefined ? await options.label.boundingBox() : await targetBoundingBox(target, remaining());
  if (box === null || resolved === undefined) {
    throw new EngineError('NOT_ACTIONABLE', `${verb} target has no visible bounding box`, { retryable: false });
  }
  const page = await targetPage(target);
  return {
    page,
    box,
    point: nearestPixel({ x: box.x + resolved.offsetX, y: box.y + resolved.offsetY }),
  };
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

/** Dispatches one CDP touch event; `touchEnd` and `touchCancel` carry no active touch points. */
async function sendTouch(cdp: CDPSession, type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', point?: ViewportPoint): Promise<void> {
  await cdp.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: point === undefined ? [] : [point],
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

/** Holds `modifiers` through Playwright's keyboard while `fn` runs, releasing them in reverse order. */
async function withHeldModifiers<T>(
  page: Page,
  modifiers: readonly KeyModifier[] | undefined,
  verb: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  if (modifiers === undefined || modifiers.length === 0) return fn();
  const held: KeyModifier[] = [];
  let result: T;
  try {
    for (const modifier of modifiers) {
      await page.keyboard.down(modifier);
      held.push(modifier);
    }
    result = await fn();
  } catch (cause) {
    for (const modifier of held.toReversed()) await page.keyboard.up(modifier).catch(() => undefined);
    throw cause;
  }
  const failures: unknown[] = [];
  for (const modifier of held.toReversed()) await page.keyboard.up(modifier).catch((cause: unknown) => { failures.push(cause); });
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
  await withTouchCdp(page, 'longPress', signal, async (cdp) => {
    signal?.throwIfAborted();
    let down = false;
    try {
      await sendTouch(cdp, 'touchStart', point);
      down = true;
      await setTimeout(durationMs, undefined, { signal });
      signal?.throwIfAborted();
      await sendTouch(cdp, 'touchEnd');
      down = false;
    } catch (cause) {
      if (down) await sendTouch(cdp, 'touchCancel').catch(() => undefined);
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
  await withTouchCdp(page, 'drag', signal, async (cdp) => {
    signal?.throwIfAborted();
    let down = false;
    try {
      await sendTouch(cdp, 'touchStart', from);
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
        }));
      }
      if (settleMs !== undefined) {
        await setTimeout(settleMs, undefined, { signal });
        signal?.throwIfAborted();
        await sendTouch(cdp, 'touchMove', to);
      }
      signal?.throwIfAborted();
      await sendTouch(cdp, 'touchEnd');
      down = false;
    } catch (cause) {
      if (down) await sendTouch(cdp, 'touchCancel').catch(() => undefined);
      if (down) throw postDispatchError('drag', cause, signal);
      throw cause;
    }
  });
}

/** Drags one target onto another with a touch gesture, checking actionability on both endpoints without moving the mouse. */
export async function performTouchElementDrag(
  source: ActionTarget,
  destination: ActionTarget,
  timeout: number,
  signal: AbortSignal,
): Promise<void> {
  const deadline = new Deadline(timeout);
  await resolveActionableTouchPoint(source, 'dragTo', deadline, signal);
  const { page, start, end } = await resolveDragEndpoints(source, destination, Math.max(1, deadline.remaining()), { skipHover: true });
  await resolveActionableTouchPoint(destination, 'dragTo', deadline, signal, { requireEnabled: false });
  signal.throwIfAborted();
  await performTouchDrag(page, start, end, { signal });
}

/** Fraction of a box's axis extent a touch swipe travels for `momentum`. */
function touchSwipeRatio(momentum: Momentum): number {
  return momentum === 'fast' ? 0.85 : momentum === 'slow' ? 0.35 : 0.6;
}

/** Clamps `rect` to the visible viewport so touch points stay on screen. */
function clampToViewport(rect: Rect, viewport: { readonly width: number; readonly height: number }): Rect {
  const left = Math.max(0, rect.x);
  const top = Math.max(0, rect.y);
  const right = Math.min(viewport.width, rect.x + rect.width);
  const bottom = Math.min(viewport.height, rect.y + rect.height);
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/** Swipes inside `box` so content scrolls in `direction` (finger moves opposite of `direction`). */
async function performTouchSwipeInBox(
  page: Page,
  box: Rect,
  direction: ScrollDirection,
  momentum: Momentum,
  signal?: AbortSignal,
): Promise<void> {
  const viewport = await currentViewport(page);
  const visible = clampToViewport(box, viewport);
  const vertical = direction === 'up' || direction === 'down';
  const axisExtent = vertical ? visible.height : visible.width;
  const span = Math.round(axisExtent * touchSwipeRatio(momentum));
  if (visible.width < 2 || visible.height < 2 || span < MIN_TOUCH_SWIPE_PX) {
    throw new EngineError('NOT_ACTIONABLE', 'not enough visible room in the element for a touch swipe', { retryable: false });
  }
  const cx = visible.x + visible.width / 2;
  const cy = visible.y + visible.height / 2;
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
  await page.evaluate(nextRenderedFrame);
}

/** Swipes the viewport so content scrolls in `direction`. */
export async function performTouchViewportSwipe(
  page: Page,
  direction: ScrollDirection,
  momentum: Momentum,
  signal?: AbortSignal,
): Promise<void> {
  const viewport = await currentViewport(page);
  await performTouchSwipeInBox(page, { x: 0, y: 0, width: viewport.width, height: viewport.height }, direction, momentum, signal);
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
  await page.evaluate(nextRenderedFrame);
}

/** Verifies `target` is visible and unobstructed without moving the mouse, then swipes inside its visible box. */
export async function performTouchElementSwipe(
  target: ActionTarget,
  direction: ScrollDirection,
  momentum: Momentum,
  timeout: number,
  signal: AbortSignal,
): Promise<void> {
  const deadline = new Deadline(timeout);
  const { page, box } = await resolveActionableTouchPoint(target, 'swipe', deadline, signal, { requireEnabled: false });
  await performTouchSwipeInBox(page, box, direction, momentum, signal);
}
