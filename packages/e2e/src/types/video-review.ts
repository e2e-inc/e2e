import type { ModelInstance, RecordedVideo } from '@e2e-dev/core/lib/types';
import type { NegatedValueExpectation, ValueExpectation } from './expect.ts';

export interface VideoWindow {
  /** The array `screen.stopRecording()` returned, unchanged, with one local WebM. */
  readonly videos: readonly RecordedVideo[];
  /** Start of the aligned action on this recording's own clock, in whole milliseconds. */
  readonly start: number;
}

export interface OpenAIVideoProvider {
  files(): unknown;
  responses(modelId: string): ModelInstance;
  readonly tools: { videoRead(options: { execution: 'server' }): unknown };
}

export interface GoogleVideoProvider {
  chat(modelId: string): ModelInstance;
  interactions(modelId: string): ModelInstance;
}

export interface VideoAssertionOptions {
  /** The recording that shows the expected behavior, from the same process. */
  readonly reference: VideoWindow;
  /** Common action length in milliseconds, from 200 to 10000 in steps of 40. */
  readonly duration: number;
  readonly native: {
    /** The provider from `@ai-sdk/openai` or `@ai-sdk/google`. OpenAI stores the clip until the review ends, and Google gets it inside the request. */
    readonly provider: OpenAIVideoProvider | GoogleVideoProvider;
    /** A model that reads video, such as `gpt-6.3-astra` or `gemini-4-neon`. */
    readonly model: string;
    /** What the candidate must do, judged against the reference. */
    readonly prompt: string;
    /** Send both recordings, unmasked, to this provider in one silent, side-by-side MP4. */
    readonly allowUnredactedUpload: true;
  };
}

type VideoMatcher = {
  /** Experimental. Reviews the recorded action once against a reference, using native video with explicit upload consent. */
  toPassVideoReview(options: VideoAssertionOptions): Promise<void>;
};

/** A recorded window keeps all of its value matchers. A video review is never polled. */
export type VideoExpectation<T extends VideoWindow, Value = ValueExpectation<T>, Kept = never> = Omit<Value, 'not'> & VideoMatcher & {
  readonly not: NegatedValueExpectation<T, VideoExpectation<T, Value, Kept>, Kept> & VideoMatcher;
};
