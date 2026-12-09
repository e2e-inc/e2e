/**
 * Pixels: screenshots of the viewport or the whole page with every password
 * field painted over, in the tab's document and in each of its frames', as
 * `@e2e-dev/electron` paints them (`packages/electron/src/capture.ts`). A
 * capture whose masks did not hold (a navigation under it, a field that
 * appeared or moved) is withheld.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ConfigurationError, EngineError, readPngSize, sleep, TestError, type EngineScreenshotOptions, type EngineSnapshot, type ObservationPixels } from '@e2e-dev/core/engine';
import { frameGone } from './errors.ts';
import type { MaskState } from '@e2e-dev/dom';
import { SECURE_FIELD_SELECTOR } from '@e2e-dev/dom';
import { pageCall, pageCallInRealm, PageCallError, type PageMetrics } from './page-lib.ts';
import type { Tab } from './tab.ts';
import type { BrowsingContext } from 'webdriver-bidi-protocol';

/** A capture's pixels and, on a whole page, how many CSS pixels wide they are and how far the page is scrolled. */
interface Shot {
  readonly image: Buffer;
  readonly cssWidth: number;
  readonly scroll?: { readonly x: number; readonly y: number };
}

/**
 * A capture with its masks painted over, or why it is withheld; `masked`
 * says how many regions the masks cover either way. `replaced` says a
 * withheld capture's document was replaced under it: a call answered in
 * another realm than the one before it, or failed because its document was
 * discarded.
 */
type MaskedCapture = { readonly masked: number } & (Shot | { readonly withheld: string; readonly replaced: boolean });

/** How long a capture whose masks did not hold waits for the navigation event that explains it, which can arrive after the capture's own answers. */
const NAVIGATION_EVENT_GRACE_MS = 100;
/**
 * How long a screenshot may still take once the tab's own document started
 * a navigation under it. Chromium can leave such a `captureScreenshot`
 * unanswered for good, which held the step to its timeout; one abandoned
 * here is taken again, as any capture a navigation spoiled is.
 */
const OVERTAKEN_SCREENSHOT_MS = 1_000;
/** The pause between two captures a navigation spoiled, so a redirect loop is not asked again in the same moment. */
const RETRY_PAUSE_MS = 25;

/** One capture of a tab at a time: the masks are the page's, and a second capture would take the first one's away. */
const captures = new WeakMap<Tab, Promise<unknown>>();

/** Every browsing context of the tab: its own and each frame's, nested ones too. */
async function documentsOf(tab: Tab): Promise<string[]> {
  const { contexts } = await tab.connection.send('browsingContext.getTree', { root: tab.context });
  const found: string[] = [];
  const walk = (info: { readonly context: string; readonly children?: readonly { readonly context: string; readonly children?: unknown }[] | null }): void => {
    found.push(info.context);
    for (const child of info.children ?? []) walk(child as typeof info);
  };
  for (const context of contexts) walk(context);
  return found;
}

/** Whether one of the tab's documents started a navigation while it was watched, and a wait for one. */
interface NavigationWatch {
  replaced(): boolean;
  /** Resolves once a navigation started, or after `ms`. */
  whenReplaced(ms: number): Promise<void>;
  /** Resolves once the tab's own document started a navigation; never for a frame's. */
  readonly topReplaced: Promise<void>;
  stop(): void;
}

/** Watches the tab's own document and its frames' for a navigation, which replaces the document a capture's masks were placed in. */
function watchNavigations(tab: Tab): NavigationWatch {
  let replaced = false;
  let wake: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    wake = resolve;
  });
  let wakeTop: () => void = () => undefined;
  const topReplaced = new Promise<void>((resolve) => {
    wakeTop = resolve;
  });
  const stop = tab.connection.on('browsingContext.navigationStarted', (info) => {
    if (!tab.holds(info.context)) return;
    replaced = true;
    wake();
    if (info.context === tab.context) wakeTop();
  });
  return {
    replaced: () => replaced,
    topReplaced,
    whenReplaced: async (ms) => {
      if (replaced || ms <= 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([started, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
      clearTimeout(timer);
    },
    stop,
  };
}

/**
 * A masked capture, taken again while a navigation replaced a document under
 * it and `until` (epoch ms) leaves time: the masks are placed again in the
 * document that replaced it, by the same rule. A capture with no navigation
 * under it answers at once, kept or withheld; so does every capture without
 * `until`. Once the time is spent on navigations, `replacedUntil` answers.
 */
async function capture(tab: Tab, region: EngineScreenshotOptions | undefined, until: number | undefined): Promise<MaskedCapture | { readonly replacedUntil: number }> {
  for (;;) {
    const watch = watchNavigations(tab);
    try {
      const taken = await maskedCapture(tab, region, watch);
      if (!('withheld' in taken) || until === undefined) return taken;
      // A navigation that started before the watch did is seen only in the realms; one that starts under the capture may be seen only in its event.
      if (!taken.replaced) await watch.whenReplaced(Math.min(NAVIGATION_EVENT_GRACE_MS, until - Date.now()));
      if (!taken.replaced && !watch.replaced()) return taken;
      if (Date.now() >= until) return { replacedUntil: until };
    } catch (cause) {
      // A call a navigation overtook (the page's metrics, the screenshot) throws instead of withholding; a tab that closed has nothing to take again.
      if (until === undefined || cause instanceof TestError || tab.closed || !(frameGone(cause) || watch.replaced())) throw cause;
      if (Date.now() >= until) return { replacedUntil: until };
    } finally {
      watch.stop();
    }
    await sleep(Math.max(0, Math.min(RETRY_PAUSE_MS, until - Date.now())));
    // The pause may have spent what was left: a capture started now would finish after the time it was given.
    if (Date.now() >= until) return { replacedUntil: until };
  }
}

function maskedCapture(tab: Tab, region: EngineScreenshotOptions | undefined, watch: NavigationWatch): Promise<MaskedCapture> {
  const turn = (captures.get(tab) ?? Promise.resolve()).then(() => captureUnderMasks(tab, region, watch));
  captures.set(tab, turn.catch(() => undefined));
  return turn;
}

/**
 * One mask call in a document, with the realm that answered it, or, when it
 * failed, the realm it threw in (undefined when no document answered) and
 * whether its document was discarded under it.
 */
async function maskCall(tab: Tab, context: string, name: 'placeMasks' | 'removeMasks'): Promise<{ readonly state?: MaskState; readonly realm?: string; readonly discarded: boolean }> {
  try {
    const { value, realm } = await pageCallInRealm(tab.connection, context, name, SECURE_FIELD_SELECTOR);
    return { state: value, realm, discarded: false };
  } catch (cause) {
    return { ...(cause instanceof PageCallError && cause.realm !== undefined ? { realm: cause.realm } : {}), discarded: frameGone(cause) };
  }
}

async function captureUnderMasks(tab: Tab, region: EngineScreenshotOptions | undefined, watch: NavigationWatch): Promise<MaskedCapture> {
  const documents = await documentsOf(tab);
  const placed: MaskState[] = [];
  // Frames that took no masks: harmless only when they are gone by the time the pixels are taken.
  const unmasked = new Set<string>();
  // Whether a document was replaced under the capture: a mask call failed on a discarded document, or the masks were taken away in another realm than the one they were placed in.
  let replaced = false;
  const placedIn: (string | undefined)[] = [];
  let shot: Shot;
  let frames: string[] | undefined;
  const after: (MaskState | undefined)[] = [];
  try {
    for (const context of documents) {
      const call = await maskCall(tab, context, 'placeMasks');
      replaced ||= call.discarded;
      placedIn.push(call.realm);
      if (call.state === undefined) unmasked.add(context);
      placed.push(call.state ?? { count: 0, boxes: '', placed: context !== tab.context });
    }
    shot = region === undefined ? await captureViewport(tab, watch) : await capturePage(tab, region, watch);
    frames = await documentsOf(tab).catch(() => undefined);
  } finally {
    for (const [index, context] of documents.entries()) {
      const call = await maskCall(tab, context, 'removeMasks');
      const before = placedIn[index];
      replaced ||= call.discarded || (call.realm !== undefined && before !== undefined && call.realm !== before);
      after.push(call.state);
    }
  }
  const masked = placed.reduce((sum, state) => sum + state.count, 0);
  const withheld = (reason: string): MaskedCapture => ({ masked, withheld: reason, replaced });
  if (placed.some((state) => !state.placed)) return withheld('a mask did not cover the password field it was placed over, so the screenshot is withheld');
  if (frames === undefined) return withheld("the tab's frames could not be read after the screenshot, so it is withheld");
  if (frames.some((context) => unmasked.has(context))) return withheld('a frame that could not be masked was still on the page, so the screenshot is withheld');
  for (const context of frames.filter((frame) => !documents.includes(frame))) {
    // A frame that appeared during the capture had no masks: its pixels are safe only when it has no password field.
    const fields = await pageCall(tab.connection, context, 'removeMasks', SECURE_FIELD_SELECTOR).catch(() => undefined);
    if (fields === undefined || fields.count > 0) return withheld('a frame appeared while the screenshot was taken, with no mask on it, so the screenshot is withheld');
  }
  for (let index = 0; index < documents.length; index += 1) {
    const before = placed[index]!;
    const now = after[index];
    if (now === undefined) {
      if (before.count > 0) return withheld('a document with a masked password field could not be read after the screenshot, so it is withheld');
      // A document still on the page that cannot be read may be another one, loaded under the capture with no masks.
      if (frames.includes(documents[index]!)) return withheld('a document on the page could not be read after the screenshot, so it is withheld');
      continue;
    }
    // Lost masks mean another document was loaded under the capture, whether or not the first one had a password field.
    if (!now.placed) return withheld('the masks did not last through the screenshot (the page loaded another document, or removed them), so the screenshot is withheld');
    if (now.count > before.count) return withheld('a password field appeared while the screenshot was taken, after its masks were placed, so the screenshot is withheld');
    if (now.boxes !== before.boxes) return withheld('a password field moved while the screenshot was taken, out from under its mask, so the screenshot is withheld');
  }
  return { masked, ...shot };
}

/**
 * The browser's screenshot, abandoned `OVERTAKEN_SCREENSHOT_MS` after the
 * tab's own document started a navigation under it, with an error the
 * capture reads as one a navigation spoiled.
 */
async function screenshot(tab: Tab, params: BrowsingContext.CaptureScreenshotParameters, watch: NavigationWatch): Promise<string> {
  const pending = tab.connection.send('browsingContext.captureScreenshot', params);
  const stop = new AbortController();
  const overtaken = watch.topReplaced
    .then(() => sleep(OVERTAKEN_SCREENSHOT_MS, stop.signal))
    .then(() => {
      throw new EngineError('OPERATION_TIMEOUT', 'the browser did not answer a screenshot that a navigation overtook', { retryable: false });
    });
  // Whichever loses the race settles unwatched: an abandoned screenshot may still answer, or the wait be stopped.
  overtaken.catch(() => undefined);
  pending.catch(() => undefined);
  try {
    return (await Promise.race([pending, overtaken])).data;
  } finally {
    stop.abort();
  }
}

async function captureViewport(tab: Tab, watch: NavigationWatch): Promise<Shot> {
  const metrics = await tab.call('metrics');
  const data = await screenshot(tab, { context: tab.context, origin: 'viewport', format: { type: 'image/png' } }, watch);
  return { image: Buffer.from(data, 'base64'), cssWidth: metrics.width };
}

/** The whole page, cut to the region's clip. */
async function capturePage(tab: Tab, region: EngineScreenshotOptions, watch: NavigationWatch): Promise<Shot> {
  const metrics: PageMetrics = await tab.call('metrics');
  const whole = { x: 0, y: 0, width: Math.ceil(metrics.pageWidth), height: Math.ceil(metrics.pageHeight) };
  let kept = whole;
  if (region.clip !== undefined) {
    const inside = overlap(region.clip, whole);
    const { x, y, width, height } = region.clip;
    if (inside === undefined) throw new TestError('INVALID_ARGUMENT', `screenshot clip { x: ${x}, y: ${y}, width: ${width}, height: ${height} } is outside the page (${whole.width}x${whole.height})`);
    kept = inside;
  }
  const data = await screenshot(
    tab,
    { context: tab.context, origin: 'document', format: { type: 'image/png' }, clip: { type: 'box', x: kept.x, y: kept.y, width: kept.width, height: kept.height } },
    watch,
  );
  return { image: Buffer.from(data, 'base64'), cssWidth: kept.width, scroll: { x: metrics.scrollX, y: metrics.scrollY } };
}

/** The part of `box` inside `bounds`; undefined when none of it is. */
function overlap(
  box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
): { x: number; y: number; width: number; height: number } | undefined {
  const x = Math.max(box.x, bounds.x);
  const y = Math.max(box.y, bounds.y);
  const width = Math.min(box.x + box.width, bounds.x + bounds.width) - x;
  const height = Math.min(box.y + box.height, bounds.y + bounds.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

/**
 * Adds the pixels of the viewport, or with `fullPage` of the whole page, to
 * an observation, or leaves them out when they are withheld. With `until`
 * (epoch ms), a capture a navigation spoiled is taken again until then.
 */
export async function withPixels(tab: Tab, snapshot: EngineSnapshot, fullPage: boolean, until?: number): Promise<EngineSnapshot> {
  const taken = await capture(tab, fullPage ? { fullPage: true } : undefined, until);
  // Pixels the navigations left no time for are withheld: a count with no pixels says so.
  if ('replacedUntil' in taken) return { ...snapshot, maskedRegionCount: 0 };
  if ('withheld' in taken) return { ...snapshot, maskedRegionCount: taken.masked };
  const shot = taken;
  const data = new Uint8Array(shot.image);
  const size = readPngSize(data);
  if (size === undefined) throw new Error('the tab capture is not a PNG');
  const pixels: ObservationPixels = {
    data,
    mediaType: 'image/png',
    width: size.width,
    height: size.height,
    scale: shot.cssWidth > 0 ? size.width / shot.cssWidth : 1,
    ...(shot.scroll === undefined ? {} : { scroll: shot.scroll }),
  };
  return { ...snapshot, pixels, maskedRegionCount: shot.masked };
}

/**
 * `app.screenshot(label)`: the viewport, or the whole page the region asks
 * for, with its masks painted over, written under the attempt's artifacts as
 * `screenshots/<n>-<label>.png`. Refused with `POLICY_DENIED` when the
 * capture is withheld. With `until` (epoch ms), a capture a navigation
 * spoiled is taken again of the document that replaced it, until then, as
 * the web engine takes it.
 */
export async function screenshotFile(tab: Tab, artifactsDir: string, name: string, region?: EngineScreenshotOptions, until?: number): Promise<string> {
  const shot = await captureOf(tab, region, until);
  if ('withheld' in shot) throw new ConfigurationError('POLICY_DENIED', shot.withheld);
  const relative = path.posix.join('screenshots', name);
  const absolute = path.join(artifactsDir, relative);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, shot.image);
  return relative;
}

/** `capture`, with a time spent on navigations answered as `OPERATION_TIMEOUT`. */
async function captureOf(tab: Tab, region: EngineScreenshotOptions | undefined, until: number | undefined): Promise<MaskedCapture> {
  const taken = await capture(tab, region, until);
  if ('replacedUntil' in taken) throw new EngineError('OPERATION_TIMEOUT', 'the screenshot timed out: the page replaced its document during every capture', { retryable: false });
  return taken;
}

/** A screenshot's file name: its number in the attempt and a label that cannot turn into a path (letters, digits, dashes). */
export function screenshotName(counter: number, label: string | undefined): string {
  const safe = label === undefined ? '' : label.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60);
  return `${String(counter).padStart(3, '0')}${safe === '' ? '' : `-${safe}`}.png`;
}
