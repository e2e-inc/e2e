import { EngineError, type ViewportSize } from '@e2e-dev/core/engine';
import { ORIGIN_UNKNOWN_BOUNDS, ORIGIN_WARNING } from './errors.ts';
import { keyboardShownIn, type KeyboardCapture, type KeyboardUnknown } from './keyboard.ts';
import { EDGE_TOLERANCE, keyboardElements, screenOf } from './nodes.ts';
import { clipTo } from './scroll-to.ts';
import { unsupported, type Rect } from './support.ts';

const OFF_SCREEN: KeyboardUnknown = { code: 'ENGINE_FAILURE', message: 'the soft keyboard is still off screen', settling: true };

function keyboardFrame({ keyboard }: KeyboardCapture): Rect | undefined {
  return keyboard?.kind === 'visible' || keyboard?.kind === 'derived' ? keyboard.frame : undefined;
}

export function keyboardTop(raw: KeyboardCapture, viewport: ViewportSize): number | undefined {
  const frame = keyboardFrame(raw);
  const tops = keyboardElements(raw.nodes ?? [], raw.viewport ?? viewport, frame !== undefined).map((rect) => rect.y);
  if (frame !== undefined) tops.push(frame.y);
  return tops.length === 0 ? undefined : Math.min(viewport.height, ...tops);
}

export function requireKeyboardVisibility(shown: boolean | KeyboardUnknown): boolean {
  if (typeof shown === 'boolean') return shown;
  throw new EngineError(shown.code, shown.message, { retryable: false });
}

export function keyboardForBounds(raw: KeyboardCapture, truncated: boolean): boolean | KeyboardUnknown {
  if (raw.keyboard?.kind === 'tree-rejected' && raw.keyboard.visible !== false) {
    return { code: 'ENGINE_FAILURE', message: 'cannot measure the soft keyboard until it settles', settling: true };
  }
  if (truncated && raw.keyboard?.kind === 'derived') {
    return { code: 'ENGINE_FAILURE', message: 'cannot measure the soft keyboard from an incomplete accessibility tree' };
  }
  const shown = keyboardShownIn(raw, truncated);
  return shown === true && offScreen(raw) ? OFF_SCREEN : shown;
}

export type LocatorKeyboard = number | null | KeyboardUnknown;

function offScreen(raw: KeyboardCapture): boolean {
  const frame = keyboardFrame(raw);
  const screen = raw.viewport ?? screenOf(raw.nodes ?? []);
  if (frame === undefined || screen === undefined || raw.warnings?.includes(ORIGIN_WARNING)) return false;
  const shown = clipTo(frame, screen);
  return shown.width === 0 || shown.height === 0;
}

export function locatorKeyboardTop(raw: KeyboardCapture, truncated: boolean): () => LocatorKeyboard {
  let keyboard: LocatorKeyboard | undefined;
  return () => {
    if (keyboard === undefined) {
      const reading = keyboardForBounds(raw, truncated);
      const unsettled = typeof reading !== 'boolean' && reading.code === 'ENGINE_FAILURE';
      keyboard = unsettled ? reading : keyboardBoundsIn(raw, reading)?.y ?? null;
    }
    return keyboard;
  };
}

export function requireKeyboardTop(reading: LocatorKeyboard, waiting: boolean): number {
  if (typeof reading === 'number') return reading;
  if (waiting) throw new EngineError('NODE_STALE', reading?.message ?? 'the soft keyboard has not opened yet', { retryable: true });
  const why = reading === null ? 'no soft keyboard is shown. Focus a text field first' : 'the soft keyboard never settled on screen';
  throw new EngineError(
    'NOT_ACTIONABLE',
    `screen.aboveKeyboard needs an open soft keyboard: ${why}. A device with a hardware keyboard connected keeps the soft keyboard off screen`,
    { retryable: false },
  );
}

export function keyboardBoundsIn(raw: KeyboardCapture, reading: boolean | KeyboardUnknown): Rect | null {
  if (reading === OFF_SCREEN) throw unsupported('the device reported the soft keyboard outside the screen');
  if (!requireKeyboardVisibility(reading)) return null;
  if (raw.warnings?.includes(ORIGIN_WARNING)) throw unsupported(`cannot measure the keyboard against a control: the ${ORIGIN_UNKNOWN_BOUNDS}`);
  const nodes = raw.nodes ?? [];
  const screen = raw.viewport ?? screenOf(nodes);
  const measured = keyboardFrame(raw);
  if (screen === undefined || measured === undefined) {
    throw unsupported('the soft keyboard is shown but the device did not report its bounds in screen coordinates');
  }
  const frame = clipTo(measured, screen);
  let left = frame.x;
  let right = frame.x + frame.width;
  let top = frame.y;
  for (const rect of keyboardElements(nodes, screen, true)) {
    if (rect.y >= frame.y - EDGE_TOLERANCE || rect.y + rect.height < frame.y - EDGE_TOLERANCE) continue;
    if (rect.x >= frame.x + frame.width - EDGE_TOLERANCE || rect.x + rect.width <= frame.x + EDGE_TOLERANCE) continue;
    left = Math.min(left, rect.x);
    right = Math.max(right, rect.x + rect.width);
    top = Math.min(top, rect.y);
  }
  return clipTo({ x: left, y: top, width: right - left, height: frame.y + frame.height - top }, screen);
}
