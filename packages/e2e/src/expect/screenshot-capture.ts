import type { LocatorExpression } from '@e2e-dev/core/lib/engine/surface';
import { ConfigurationError, isE2EError, translateEngineError } from '@e2e-dev/core/lib/internal/errors';
import { clipBox, cropImage, cropPngToRgba, decodePng, decodePngResized, paintBoxes, type ImageBox, type ImageSize, type RgbaImage } from '@e2e-dev/core/lib/internal/image';
import { clipOutsideViewport, clipUnderOnePixel, describeClip, wholeSizeClip, type ScreenshotRegion } from '@e2e-dev/core/lib/internal/screenshot-region';
import type { ReadWindow } from '@e2e-dev/core/lib/internal/time';
import { isNodeVisible } from '@e2e-dev/core/lib/locator/engine';
import { describeExpression } from '@e2e-dev/core/lib/locator/expression';
import type { ScreenContext } from '@e2e-dev/core/lib/locator/screen';
import type { ScreenshotScale } from '@e2e-dev/core/lib/types';
import type { ScreenshotTarget } from './screenshot-call.ts';

export interface CaptureRequest {
  readonly api: string;
  readonly target: ScreenshotTarget;
  readonly scale: ScreenshotScale;
  readonly masks: readonly LocatorExpression[];
  readonly maskColor: readonly [number, number, number];
}

export interface CapturedImage {
  readonly png?: Uint8Array;
  rgba(): Promise<RgbaImage>;
}

export type Capture = { readonly image: CapturedImage } | { readonly missing: string };

function decodedImage(image: RgbaImage): CapturedImage {
  const resolved = Promise.resolve(image);
  return { rgba: () => resolved };
}

function rawPngImage(png: Uint8Array): CapturedImage {
  let decoded: Promise<RgbaImage> | undefined;
  return { png, rgba: () => (decoded ??= decodePng(png)) };
}

interface Cut {
  readonly fullPage: boolean;
  readonly keep: Keep | undefined;
}

interface Keep {
  readonly box: ImageBox;
  readonly scrolls: boolean;
  readonly roundsSize: boolean;
  outside(size: ImageSize): Capture;
}

interface CaptureState {
  scrolled: boolean;
  wholePage: boolean | undefined;
}

export function screenshotCapturer(context: ScreenContext, request: CaptureRequest, reads: ReadWindow): () => Promise<Capture> {
  const state: CaptureState = { scrolled: !context.engine.session.actions.has('scrollIntoView'), wholePage: undefined };
  return () => captureOnce(context, request, reads, state);
}

async function captureOnce(context: ScreenContext, request: CaptureRequest, reads: ReadWindow, state: CaptureState): Promise<Capture> {
  const { engine } = context;
  const { target } = request;
  const cut = target.kind === 'locator' ? await matchCut(context, target.expression, reads, state) : regionCut(request.api, target.region);
  if ('missing' in cut) return cut;
  let observation;
  try {
    observation = await reads.read((timeoutMs) => engine.session.observe(engine.readOperation(timeoutMs), {
      pixels: true,
      comparable: true,
      ...(cut.fullPage ? { fullPage: true } : {}),
      ...(request.scale === 'device' ? { scale: 'device' as const } : {}),
    }));
  } catch (cause) {
    if (!cut.fullPage || target.kind !== 'locator' || translateEngineError(cause).code !== 'UNSUPPORTED_CAPABILITY') throw cause;
    state.wholePage = false;
    return captureOnce(context, request, reads, state);
  }
  if (target.kind === 'locator' && state.wholePage === undefined && cut.keep !== undefined && exceeds(cut.keep.box, observation.viewport)) {
    state.wholePage = true;
    return captureOnce(context, request, reads, state);
  }
  if (observation.kind === 'semantic' && observation.pixelsWithheld !== undefined) {
    throw new ConfigurationError('POLICY_DENIED', `${request.api} could not prove every secure field on screen was masked, so the screenshot is not kept`);
  }
  const { pixels } = observation;
  if (pixels === undefined) return { missing: 'the engine returned no screenshot' };
  const masked: ImageBox[] = [];
  for (const mask of request.masks) {
    for (const node of await engine.readAllNow(mask, reads)) {
      if (isNodeVisible(node) && node.rect !== undefined) masked.push(node.rect);
    }
  }
  const pixelScale = pixels.scale > 0 ? pixels.scale : 1;
  const native = request.scale === 'device' || pixelScale === 1;
  if (native && cut.keep === undefined && request.masks.length === 0) {
    return { image: rawPngImage(pixels.data) };
  }
  const boxScale = request.scale === 'device' ? pixelScale : 1;
  const scroll = pixels.scroll ?? { x: 0, y: 0 };
  let image: RgbaImage;
  let corner = { x: 0, y: 0 };
  if (native) {
    if (cut.keep !== undefined) {
      const kept = keptBox(pixels, cut.keep, scroll, boxScale);
      if (kept === undefined) return cut.keep.outside(logicalSize(pixels, pixelScale));
      image = await cropPngToRgba(pixels.data, kept);
      corner = kept;
    } else {
      image = await decodePng(pixels.data);
    }
  } else {
    image = await decodePngResized(
      pixels.data,
      (raw) => logicalSize(raw, pixelScale),
      pixels,
    );
    if (cut.keep !== undefined) {
      const kept = keptBox(image, cut.keep, scroll, 1);
      if (kept === undefined) return cut.keep.outside(image);
      image = cropImage(image, kept);
      corner = kept;
    }
  }
  if (request.masks.length === 0) return { image: decodedImage(image) };
  const snapsToCssPixels = engine.session.domClasses;
  const boxes = masked.map((rect) => {
    const placed = { ...rect, x: rect.x + scroll.x, y: rect.y + scroll.y };
    const { x, y, width, height } = scaleBox(snapsToCssPixels ? wholePixels(placed) : placed, boxScale);
    return { x: x - corner.x, y: y - corner.y, width, height };
  });
  return { image: decodedImage(paintBoxes(image, boxes, request.maskColor)) };
}

function keptBox(image: ImageSize, { box, scrolls, roundsSize }: Keep, scroll: { readonly x: number; readonly y: number }, factor: number): ImageBox | undefined {
  const { x, y, width, height } = scaleBox(scrolls ? { ...box, x: box.x + scroll.x, y: box.y + scroll.y } : box, factor);
  if (!roundsSize) return clipBox(image, { x, y, width, height });
  const [left, right] = [x, x + width].map((edge) => Math.max(0, Math.min(edge, image.width))) as [number, number];
  const [top, bottom] = [y, y + height].map((edge) => Math.max(0, Math.min(edge, image.height))) as [number, number];
  if (right <= left || bottom <= top) return undefined;
  return clipBox(image, { x: Math.round(left), y: Math.round(top), width: Math.max(1, Math.round(right - left)), height: Math.max(1, Math.round(bottom - top)) });
}

function wholePixels(box: ImageBox): ImageBox {
  const x = Math.round(box.x);
  const y = Math.round(box.y);
  return { x, y, width: Math.round(box.x + box.width) - x, height: Math.round(box.y + box.height) - y };
}

function scaleBox(box: ImageBox, factor: number): ImageBox {
  return { x: box.x * factor, y: box.y * factor, width: box.width * factor, height: box.height * factor };
}

function logicalSize(size: ImageSize, scale: number): ImageSize {
  return scale === 1
    ? size
    : { width: Math.max(1, Math.round(size.width / scale)), height: Math.max(1, Math.round(size.height / scale)) };
}

function regionCut(api: string, { fullPage, clip }: ScreenshotRegion): Cut {
  if (clip === undefined) return { fullPage, keep: undefined };
  const box = fullPage ? clip : wholeSizeClip(clip);
  if (!fullPage && (box.width < 1 || box.height < 1)) throw clipUnderOnePixel(api, clip);
  return {
    fullPage,
    keep: {
      box,
      scrolls: false,
      roundsSize: fullPage,
      outside: (image) => {
        if (!fullPage) throw clipOutsideViewport(api, clip, image);
        return { missing: `clip ${describeClip(clip)} is outside the ${image.width}x${image.height} page` };
      },
    },
  };
}

function exceeds(box: ImageBox, viewport: ImageSize): boolean {
  return box.width > viewport.width || box.height > viewport.height;
}

async function matchCut(context: ScreenContext, expression: LocatorExpression, reads: ReadWindow, state: CaptureState): Promise<Cut | { readonly missing: string }> {
  const { engine } = context;
  const shown = describeExpression(expression);
  let { node } = await engine.tryRead(expression, reads);
  if (node !== null && !state.scrolled) {
    try {
      await engine.performUntil(expression, { kind: 'scrollIntoView' }, reads.deadline);
    } catch (cause) {
      if (!isE2EError(cause) || cause.code !== 'LOCATOR_NOT_FOUND') throw cause;
    }
    state.scrolled = true;
    ({ node } = await engine.tryRead(expression, reads));
  }
  if (node === null) return { missing: `no node matches ${shown}` };
  if (!isNodeVisible(node) || node.rect === undefined) return { missing: `${shown} is not visible` };
  const wholePage = state.wholePage === true;
  return { fullPage: wholePage, keep: { box: node.rect, scrolls: wholePage, roundsSize: false, outside: () => ({ missing: `${shown} is outside the ${wholePage ? 'page' : 'viewport'}` }) } };
}
