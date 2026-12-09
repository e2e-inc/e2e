/**
 * One observation of the shown tab: the tree read, its pixels when asked,
 * and, when the read timed out and the caller allows it (`pixelFallback`),
 * a pixels-only snapshot in its place, as the web engine takes one
 * (`packages/web/src/observation-capture.ts`). The fallback's pixels are a
 * fresh masked capture whose masks held on their own, never pixels taken
 * beside the failed read, and a page shown from a file gets none.
 */

import { EngineError, type EngineObserveOptions, type EngineSnapshot, type ViewportSize } from '@e2e-dev/core/engine';
import { answerWithin } from './budget.ts';
import { withPixels } from './capture.ts';
import { observeTab, type ReadContext } from './read.ts';
import { ROOT_ID, type Tab } from './tab.ts';

/** Time kept back from the read for the fallback's capture, at most a quarter of what is left, as the web engine keeps it. */
const PIXEL_FALLBACK_RESERVE_MS = 2_000;

/** What an observation needs beside the tab. */
export interface ObservationInput {
  readonly context: ReadContext;
  /** When the observation must be done, in epoch milliseconds. */
  readonly deadline: number;
  readonly tabs: EngineSnapshot['tabs'];
  /** The viewport the tab was sized to, for a fallback with no read to measure it; null when the window sizes it (`viewport: null`), and the capture is measured instead. */
  readonly viewport: ViewportSize | null;
  /** The URL the tab shows, asked of the browser rather than the page. */
  location(): Promise<string>;
}

/** Reads the tab, with its pixels when asked; a read that timed out is answered with pixels alone when `pixelFallback` allows it. */
export async function observeShown(tab: Tab, input: ObservationInput, options: EngineObserveOptions | undefined): Promise<EngineSnapshot> {
  const fullPage = options?.fullPage === true;
  const fallback = options?.pixelFallback === true;
  const readDeadline = fallback ? input.deadline - Math.min(PIXEL_FALLBACK_RESERVE_MS, Math.max(0, input.deadline - Date.now()) / 4) : input.deadline;
  let snapshot: EngineSnapshot;
  try {
    snapshot = await observeTab(tab, input.context, readDeadline, input.tabs);
  } catch (cause) {
    if (!fallback || !(cause instanceof EngineError) || cause.code !== 'OPERATION_TIMEOUT') throw cause;
    return await pixelsOnly(tab, input, fullPage, cause);
  }
  // Not taken again after a navigation: pixels of the document that replaced the one read would not show the tree they come with.
  return options?.pixels === true ? await withPixels(tab, snapshot, fullPage) : snapshot;
}

/**
 * The fallback: the stable root alone, marked unavailable, with a fresh
 * masked capture. Pixels whose masks did not hold, a capture that did not
 * finish by the deadline, or a page from a file fail with the read's own
 * timeout instead, and so does a tab whose URL changed during the capture,
 * as the web engine reads the location after its capture.
 */
async function pixelsOnly(tab: Tab, input: ObservationInput, fullPage: boolean, cause: EngineError): Promise<EngineSnapshot> {
  const location = await answerWithin(input.location(), input.deadline - Date.now());
  // A page shown from a file can frame another local file no tree lists: no pixels of it go out.
  if (location === undefined || location.startsWith('file:')) throw cause;
  const bare: EngineSnapshot = {
    location,
    root: { ref: { id: ROOT_ID, revision: '' } },
    viewport: input.viewport ?? { width: 0, height: 0 },
    ...(input.tabs === undefined ? {} : { tabs: input.tabs }),
  };
  const captured = await answerWithin(withPixels(tab, bare, fullPage, input.deadline), input.deadline - Date.now());
  if (captured?.pixels === undefined) throw cause;
  // The tab may have moved on during the capture: pixels that need not show `location`, or that may show a file, never go out under it.
  const after = await answerWithin(input.location(), input.deadline - Date.now());
  if (after !== location) throw cause;
  const { pixels } = captured;
  // A window-sized viewport has no size of its own: a viewport capture's CSS size is it, and a full-page capture's window is measured.
  const viewport = input.viewport ?? (fullPage ? await windowViewport(tab, input.deadline) : { width: Math.round(pixels.width / pixels.scale), height: Math.round(pixels.height / pixels.scale) });
  if (viewport === undefined) throw cause;
  return { ...captured, viewport, truncated: true, treeUnavailable: true };
}

/** The CSS size of the tab's window, as its page measures it; undefined when the page does not answer by `deadline`. */
async function windowViewport(tab: Tab, deadline: number): Promise<ViewportSize | undefined> {
  const metrics = await answerWithin(tab.call('metrics'), deadline - Date.now());
  return metrics === undefined ? undefined : { width: Math.round(metrics.width), height: Math.round(metrics.height) };
}
