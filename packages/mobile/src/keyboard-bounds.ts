/** The area a mobile test can measure and the edge a drag must avoid. */

import { EngineError, type ViewportSize } from '@e2e-dev/core/engine';
import { ORIGIN_UNKNOWN_BOUNDS, ORIGIN_WARNING } from './errors.ts';
import { keyboardShownIn, type KeyboardCapture, type KeyboardUnknown } from './keyboard.ts';
import { keyboardElements, screenOf } from './nodes.ts';
import { clipTo } from './scroll-to.ts';
import { unsupported, type Rect } from './support.ts';

/** The frame the device measured or derived from the docked keyboard. */
function keyboardFrame({ keyboard }: KeyboardCapture): Rect | undefined {
  return keyboard?.kind === 'visible' || keyboard?.kind === 'derived' ? keyboard.frame : undefined;
}

/** Drags must clear even a detached key or strip. Visibility alone gives no safe starting point. */
export function keyboardTop(raw: KeyboardCapture, viewport: ViewportSize): number | undefined {
  const frame = keyboardFrame(raw);
  const tops = keyboardElements(raw.nodes ?? [], raw.viewport ?? viewport, frame !== undefined).map((rect) => rect.y);
  if (frame !== undefined) tops.push(frame.y);
  return tops.length === 0 ? undefined : Math.min(viewport.height, ...tops);
}

/** A missing reading must not pass for a hidden keyboard. */
export function requireKeyboardVisibility(shown: boolean | KeyboardUnknown): boolean {
  if (typeof shown === 'boolean') return shown;
  throw new EngineError(shown.code, shown.message, { retryable: false });
}

/** A visibility reading can settle before the keyboard has a usable frame. */
export function keyboardForBounds(raw: KeyboardCapture, truncated: boolean): boolean | KeyboardUnknown {
  // A key can already be on screen while the docked keyboard slides into place.
  if (raw.keyboard?.kind === 'tree-rejected' && raw.keyboard.visible !== false) {
    return { code: 'ENGINE_FAILURE', message: 'cannot measure the soft keyboard until it settles', settling: true };
  }
  // A cut tree can retain the keys but omit the strip above them. A frame
  // measured by the device does not depend on the tree being complete.
  if (truncated && raw.keyboard?.kind === 'derived') {
    return { code: 'ENGINE_FAILURE', message: 'cannot measure the soft keyboard from an incomplete accessibility tree' };
  }
  return keyboardShownIn(raw, truncated);
}

/** Lazily measure this capture once, even in a filter applied to many rows. */
export function locatorKeyboardTop(raw: KeyboardCapture, truncated: boolean): () => number | null {
  let keyboard: Rect | null | undefined;
  return () => {
    if (keyboard === undefined) {
      keyboard = keyboardBoundsIn(raw, keyboardForBounds(raw, truncated), 'locate');
    }
    return keyboard?.y ?? null;
  };
}

/** Bound a measured keyboard and any suggestion strip touching its top edge. */
export function keyboardBoundsIn(raw: KeyboardCapture, reading: boolean | KeyboardUnknown, purpose: 'read' | 'locate'): Rect | null {
  // A lookup can resolve both edges again before input. Direct reads stay strict.
  if (purpose === 'locate' && typeof reading !== 'boolean' && reading.code === 'ENGINE_FAILURE') {
    throw new EngineError('NODE_STALE', reading.message, { retryable: true });
  }
  if (!requireKeyboardVisibility(reading)) return null;
  if (raw.warnings?.includes(ORIGIN_WARNING)) throw unsupported(`cannot measure the keyboard against a control: the ${ORIGIN_UNKNOWN_BOUNDS}`);
  const nodes = raw.nodes ?? [];
  const screen = raw.viewport ?? screenOf(nodes);
  const measured = keyboardFrame(raw);
  if (screen === undefined || measured === undefined) {
    throw unsupported('the soft keyboard is shown but the device did not report its bounds in screen coordinates');
  }
  const frame = clipTo(measured, screen);
  if (frame.width === 0 || frame.height === 0) throw unsupported('the device reported the soft keyboard outside the screen');
  // XCTest can list the suggestion strip beside the keys. A detached strip
  // must not fill the gap above a floating keyboard.
  let left = frame.x;
  let right = frame.x + frame.width;
  let top = frame.y;
  for (const rect of keyboardElements(nodes, screen, true)) {
    if (rect.y >= frame.y || rect.y + rect.height < frame.y) continue;
    if (rect.x >= frame.x + frame.width || rect.x + rect.width <= frame.x) continue;
    left = Math.min(left, rect.x);
    right = Math.max(right, rect.x + rect.width);
    top = Math.min(top, rect.y);
  }
  return clipTo({ x: left, y: top, width: right - left, height: frame.y + frame.height - top }, screen);
}
