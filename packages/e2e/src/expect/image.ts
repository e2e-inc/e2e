import { types } from 'node:util';
import { resolveScreenshotTolerance } from '@e2e-dev/core/lib/config/screenshot-tolerance';
import { errorMessage, TestError } from '@e2e-dev/core/lib/internal/errors';
import { compareImages, decodePng, requireImageCodec, type ImageComparison, type RgbaImage } from '@e2e-dev/core/lib/internal/image';
import { abortError, cancelledError } from '@e2e-dev/core/lib/internal/time';
import type { ImageComparisonOptions } from '../types/expect.ts';
import { format, formatRatio } from './format.ts';
import { suppliedTolerance } from './screenshot-call.ts';

export async function compareImageBytes(
  api: string,
  actual: unknown,
  expected: unknown,
  options: ImageComparisonOptions | undefined,
  signal: AbortSignal | undefined,
): Promise<ImageComparison> {
  const received = requireBytes(api, 'actual', actual);
  const reference = requireBytes(api, 'expected', expected);
  const tolerance = suppliedTolerance(api, options, resolveScreenshotTolerance(undefined));
  requireImageCodec();
  const [actualImage, expectedImage] = await Promise.all([decode(api, 'actual', received), decode(api, 'expected', reference)]);
  if (signal?.aborted) throw abortError(signal, cancelledError);
  return compareImages(expectedImage, actualImage, tolerance);
}

export function describeImageMismatch(result: ImageComparison): string {
  if (result.kind === 'size') {
    return `expected a ${result.expected.width}x${result.expected.height} image, received ${result.actual.width}x${result.actual.height}`;
  }
  const share = result.kind === 'pixels' ? ` (${formatRatio(result.ratio)} of the image)` : '';
  return `expected the images to match, but ${result.diffPixels} ${result.diffPixels === 1 ? 'pixel' : 'pixels'}${share} differed`;
}

function requireBytes(api: string, side: 'actual' | 'expected', value: unknown): Uint8Array {
  if (types.isUint8Array(value)) return value;
  throw new TestError('INVALID_ARGUMENT', `${api} requires the ${side} PNG bytes as a Uint8Array, got ${format(value)}`);
}

async function decode(api: string, side: 'actual' | 'expected', bytes: Uint8Array): Promise<RgbaImage> {
  try {
    return await decodePng(bytes);
  } catch (cause) {
    throw new TestError('INVALID_ARGUMENT', `${api} could not decode the ${side} image as a PNG: ${errorMessage(cause)}`, { cause });
  }
}
