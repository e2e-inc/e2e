import type { Protocol } from 'devtools-protocol';
import { ConfigurationError, Deadline, TestError, type EngineScreenshotOptions, type EngineSnapshot, type ObservationPixels } from '@e2e-dev/core/engine';
import { emulateTouch, touchEmulationError } from './devtools.ts';
import { closedWindow } from './errors.ts';
import { placeMasks, removeMasks } from '@e2e-dev/dom';
import { pixelRatio, scrollBack, scrollPosition, viewportSize } from './in-page/node-ops.ts';
import { answerWithin } from './budget.ts';
import { inDocument, type WindowRead } from './locate.ts';
import type { PageTarget } from './page.ts';
import type { Rect } from './views.ts';
import type { AppWindow } from './windows.ts';

type Region = EngineScreenshotOptions | undefined;

interface Shot {
  readonly image: Buffer;
  readonly logicalWidth?: number;
  readonly scroll?: { readonly x: number; readonly y: number };
}

const PENDING_NAVIGATION_MS = 2_000;

const VIEW_CAPTURE_MS = 2_000;

const captures = new WeakMap<PageTarget, Promise<unknown>>();

async function capture(window: AppWindow, scale: 'css' | 'device', region: Region): Promise<Shot> {
  const shot = await queued(window.page, () => captureStill(window, scale, region));
  return region === undefined ? { ...shot, image: await withViews(window.page, shot.image) } : shot;
}

function queued<T>(page: PageTarget, take: () => Promise<T>): Promise<T> {
  const turn = (captures.get(page) ?? Promise.resolve()).then(take);
  captures.set(page, turn.catch(() => undefined));
  return turn;
}

async function captureStill(window: AppWindow, scale: 'css' | 'device', region: Region): Promise<Shot> {
  const { page } = window;
  if (region === undefined && scale === 'device' && page.navigating) return captureViewport(window, scale);
  return await masked(page, () => (region === undefined ? captureViewport(window, scale) : withoutScrollbars(window, scale, region)));
}

async function withoutScrollbars(window: AppWindow, scale: 'css' | 'device', region: EngineScreenshotOptions): Promise<Shot> {
  const { page } = window;
  const shown = await page.session.send('Page.getLayoutMetrics');
  const scrolled = await page.evaluate(scrollPosition);
  try {
    await hideScrollbars(page, true);
    return await capturePage(window, scale, region, shown);
  } finally {
    await hideScrollbars(page, false).catch(() => undefined);
    await page.evaluate(scrollBack, scrolled.x, scrolled.y).catch(() => undefined);
  }
}

async function hideScrollbars(page: PageTarget, hidden: boolean): Promise<void> {
  await page.session.send('Emulation.setScrollbarsHidden', { hidden });
  await beyondViewport(page, { x: 0, y: 0, width: 1, height: 1, scale: 1 });
}

async function beyondViewport(page: PageTarget, clip: { readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly scale: number }): Promise<string> {
  try {
    const { data } = await page.captured(() => page.session.send('Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: true }));
    return data;
  } finally {
    if (page.emulatesTouch && !page.isClosed()) {
      await emulateTouch(page.session).catch((cause: unknown) => {
        if (!closedWindow(cause) && !page.isClosed()) page.failTouchEmulation('window', touchEmulationError('window', cause));
      });
    }
  }
}

async function masked<T>(page: PageTarget, take: () => Promise<T>): Promise<T> {
  await page.evaluate(placeMasks);
  try {
    return await take();
  } finally {
    await page.evaluate(removeMasks).catch(() => undefined);
  }
}

async function captureViewport(window: AppWindow, scale: 'css' | 'device'): Promise<Shot> {
  const { page } = window;
  let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
  let logicalWidth: number | undefined;
  if (scale === 'css') {
    const [{ cssVisualViewport: scrolled, cssLayoutViewport: layout, cssContentSize: content }, { width, height }, ratio] = await Promise.all([page.session.send('Page.getLayoutMetrics'), page.evaluate(viewportSize), page.evaluate(pixelRatio)]);
    logicalWidth = width;
    const zoom = scrolled.zoom ?? 1;
    const x = layout.pageX - scrolled.pageX >= 1 ? scrolled.pageX + content.width - scrolled.clientWidth : scrolled.pageX;
    if (ratio !== 1) clip = { x: x * zoom, y: scrolled.pageY * zoom, width: width * zoom, height: height * zoom, scale: 1 / ratio };
  }
  const { data } = await page.captured(() => page.session.send('Page.captureScreenshot', { format: 'png', ...(clip === undefined ? {} : { clip }) }));
  return { image: Buffer.from(data, 'base64'), ...(logicalWidth === undefined ? {} : { logicalWidth }) };
}

type ImageModule = typeof import('@swc/anyfiles-image');

let imageModule: Promise<ImageModule> | undefined;

interface Rgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

async function decoded(png: Buffer): Promise<Rgba> {
  const { decode } = await (imageModule ??= import('@swc/anyfiles-image'));
  return await decode(png, { formats: ['png'], orientation: 'ignore' });
}

async function withViews(page: PageTarget, image: Buffer): Promise<Buffer> {
  const placed = await page.placement();
  const views = placed?.above.flatMap(({ rect, bounds, view }) => (view === undefined || view.isClosed() ? [] : [{ rect, bounds, view }])) ?? [];
  if (placed === undefined || !placed.shown || views.length === 0 || placed.bounds.width <= 0) return image;
  const base = await decoded(image);
  const scale = base.width / placed.bounds.width;
  const limit = new Deadline(VIEW_CAPTURE_MS);
  const shots = await Promise.all(views.map(async ({ bounds, view }) => (bounds.width > 0 && bounds.height > 0 ? await viewImage(view, limit) : undefined)));
  for (const [index, { rect, bounds }] of views.entries()) {
    const shot = shots[index];
    if (shot !== undefined) paint(base, await decoded(Buffer.from(shot, 'base64')), { rect, bounds }, placed.bounds, scale);
  }
  const { encode } = await (imageModule ??= import('@swc/anyfiles-image'));
  return await encode(base, { format: 'png', filter: 'adaptive' });
}

async function viewImage(view: PageTarget, limit: Deadline): Promise<string | undefined> {
  if (view.isClosed() || view.isCrashed()) return undefined;
  const take = async (): Promise<string> => (await view.captured(() => view.session.send('Page.captureScreenshot', { format: 'png' }))).data;
  return await answerWithin(queued(view, () => (view.navigating ? take() : masked(view, take))), limit.remaining());
}

function paint(base: Rgba, top: Rgba, { rect, bounds }: { readonly rect: Rect; readonly bounds: Rect }, under: Rect, scale: number): void {
  const edge = (at: number): number => Math.ceil(at * scale - 0.5);
  const left = Math.max(0, edge(rect.x - under.x));
  const right = Math.min(base.width, edge(rect.x + rect.width - under.x));
  const upper = Math.max(0, edge(rect.y - under.y));
  const lower = Math.min(base.height, edge(rect.y + rect.height - under.y));
  const across = top.width / bounds.width;
  const down = top.height / bounds.height;
  for (let y = upper; y < lower; y += 1) {
    const sy = Math.floor(((y + 0.5) / scale + under.y - bounds.y) * down);
    if (sy < 0 || sy >= top.height) continue;
    for (let x = left; x < right; x += 1) {
      const sx = Math.floor(((x + 0.5) / scale + under.x - bounds.x) * across);
      if (sx < 0 || sx >= top.width) continue;
      const from = (sy * top.width + sx) * 4;
      const to = (y * base.width + x) * 4;
      const alpha = (top.data[from + 3] ?? 255) / 255;
      const below = ((base.data[to + 3] ?? 255) / 255) * (1 - alpha);
      const out = alpha + below;
      for (let channel = 0; channel < 3; channel += 1) base.data[to + channel] = out === 0 ? 0 : Math.round(((top.data[from + channel] ?? 0) * alpha + (base.data[to + channel] ?? 0) * below) / out);
      base.data[to + 3] = Math.round(out * 255);
    }
  }
}

async function capturePage(window: AppWindow, scale: 'css' | 'device', region: EngineScreenshotOptions, shown: Protocol.Page.GetLayoutMetricsResponse): Promise<Shot> {
  const { page } = window;
  const [{ cssContentSize: content, cssVisualViewport: visual }, ratio] = await Promise.all([page.session.send('Page.getLayoutMetrics'), page.evaluate(pixelRatio)]);
  const whole = { x: 0, y: 0, width: Math.ceil(content.width), height: Math.ceil(content.height) };
  let kept = whole;
  if (region.clip !== undefined) {
    const inside = overlap(region.clip, whole);
    const { x, y, width, height } = region.clip;
    if (inside === undefined) throw new TestError('INVALID_ARGUMENT', `screenshot clip { x: ${x}, y: ${y}, width: ${width}, height: ${height} } is outside the ${whole.width}x${whole.height} page`);
    kept = inside;
  }
  const output = { width: kept.width * (scale === 'css' ? 1 : ratio), height: kept.height * (scale === 'css' ? 1 : ratio) };
  if (Math.max(output.width, output.height) > MAX_CAPTURE_PIXELS) {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `a ${Math.ceil(output.width)}x${Math.ceil(output.height)} capture is past the ${MAX_CAPTURE_PIXELS} pixels on a side Electron paints in one screenshot; capture a clip of the page`,
    );
  }
  const zoom = visual.zoom ?? 1;
  const clip = { x: kept.x * zoom, y: kept.y * zoom, width: kept.width * zoom, height: kept.height * zoom, scale: scale === 'css' ? 1 / ratio : 1 };
  const data = await beyondViewport(page, clip);
  return { image: Buffer.from(data, 'base64'), logicalWidth: kept.width, scroll: scrollOf(shown) };
}

function scrollOf({ cssContentSize: content, cssVisualViewport: visual, cssLayoutViewport: layout }: Protocol.Page.GetLayoutMetricsResponse): { readonly x: number; readonly y: number } {
  return { x: layout.pageX - visual.pageX >= 1 ? visual.pageX + content.width - visual.clientWidth : visual.pageX, y: visual.pageY };
}

const MAX_CAPTURE_PIXELS = 16_384;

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

export async function withPixels(
  raw: WindowRead,
  snapshot: EngineSnapshot,
  { fullPage = false, scale = 'css' }: { readonly fullPage?: boolean; readonly scale?: 'css' | 'device' } = {},
): Promise<EngineSnapshot> {
  const shot = await inDocument(raw.window, raw.generation, () => capture(raw.window, scale, fullPage ? { fullPage: true } : undefined));
  const pixels: ObservationPixels = {
    data: new Uint8Array(shot.image),
    mediaType: 'image/png',
    ...(shot.logicalWidth === undefined ? {} : { logicalWidth: shot.logicalWidth }),
    ...(shot.scroll === undefined ? {} : { scroll: shot.scroll }),
  };
  return { ...snapshot, pixels };
}

export async function screenshotBytes(window: AppWindow, region?: Region, deadline?: Deadline): Promise<Uint8Array<ArrayBuffer>> {
  if (region === undefined && deadline !== undefined) await window.page.pendingNavigationEnd(Math.min(PENDING_NAVIGATION_MS, deadline.remaining() / 2));
  const generation = window.page.generation;
  const { image } = await capture(window, 'device', region);
  if (window.page.generation !== generation) throw new ConfigurationError('POLICY_DENIED', 'the window loaded another document while the screenshot was taken, so the screenshot is withheld');
  return new Uint8Array(image);
}
