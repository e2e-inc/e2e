/** Experimental, opt-in comparison of two manually recorded actions. */
import { isAbsolute } from 'node:path';
import { requireOutsideRead } from '@e2e-dev/core/lib/run/operation-scope';
import { currentAttempt } from '../expect/attempt.ts';
import { anySignal, track } from '../expect/retry.ts';
import { runningSuiteHook } from '../internal/test-timeout.ts';
import { comparePixels, preparePair, type VideoWindow } from './video-media.ts';
import { reviewVideo, type NativeVideoComparison, type VideoAssertionOptions } from './video-review.ts';

export type { VideoWindow, VideoAssertionOptions, NativeVideoComparison };

interface Pixels {
  /** Absolute path to the optional e2e-video-pixels executable. */
  readonly binary: string;
  /** Compare all pixels by default, or focus on pixels that move during either recording. */
  readonly mode?: 'frames' | 'motion';
}

export type VideoComparisonOptions = { readonly candidate: VideoWindow } & (
  | VideoAssertionOptions
  | { readonly reference: VideoWindow; readonly durationMs: number; readonly native?: never; readonly pixels: Pixels }
);

export type VideoComparison =
  | NativeVideoComparison
  | { readonly source: 'pixels'; readonly outcome: 'same' }
  | { readonly source: 'pixels'; readonly outcome: 'different'; readonly fromMs: number; readonly toMs: number };

/** A local pixel difference cannot evaluate a native prompt. Require callers to choose one. */
export function compareVideos(options: VideoComparisonOptions): Promise<VideoComparison> {
  return track('compareVideos()', async (trackSignal) => {
    const signal = anySignal([trackSignal, (currentAttempt() ?? runningSuiteHook())?.budget.signal]);
    if ('native' in options) {
      requireOutsideRead('Native video review');
      if (!options.native) throw new Error('compareVideos requires native review options when native is set.');
      return reviewVideo(options.candidate, options, signal);
    }
    const { reference, candidate, durationMs, pixels } = options;
    if (!pixels) throw new Error('compareVideos requires either native or pixels.');
    const { binary, mode } = pixels;
    if (typeof binary !== 'string' || !isAbsolute(binary)) throw new Error('compareVideos requires an absolute path to e2e-video-pixels.');
    if (mode !== undefined && mode !== 'frames' && mode !== 'motion') throw new Error("compareVideos requires pixels.mode to be 'frames' or 'motion'.");
    const { bytes } = await preparePair(reference, candidate, durationMs, false, signal);
    return comparePixels(binary, bytes, durationMs, mode, signal);
  });
}
