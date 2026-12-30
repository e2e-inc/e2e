import { createGoogle, googleModelCapabilities } from '@ai-sdk/google';
import { registerTelemetry } from 'ai';
import { beforeEach, expect, it, vi } from 'vitest';
import * as aiSdk from '@e2e-dev/core/lib/agent/ai-sdk';
import { registerProviderKey } from '@e2e-dev/core/lib/run/secrecy';
import { preparePair } from '../../src/expect/video-media.ts';
import { reviewVideo } from '../../src/expect/video-review.ts';
import type { VideoAssertionOptions } from '../../src/experimental/video-review.ts';

vi.mock('../../src/expect/video-media.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/expect/video-media.ts')>(),
  preparePair: vi.fn(),
}));

beforeEach(() => { vi.mocked(preparePair).mockReset().mockResolvedValue({ bytes: Buffer.from('silent video'), width: 1600, height: 480 }); });

const side = { videos: [], start: 0 };
const duration = 3200;
const frames = 80;
const model = 'gemini-4-neon';
const defect = { outcome: 'defect', firstDefect: '01:05', lastDefect: '01:06', evidence: 'The right panel vanishes.' };
const video = (tokenCount: number) => ({ promptTokenCount: tokenCount + 200, promptTokensDetails: [{ modality: 'TEXT', tokenCount: 200 }, { modality: 'VIDEO', tokenCount }] });

function fixture({ answer = defect, finishReason = 'STOP', usageMetadata = video(frames * 275), status = 200, onReview, copyProvider = false, ...native }: {
  answer?: unknown;
  finishReason?: string;
  usageMetadata?: unknown;
  status?: number;
  onReview?: () => void;
  copyProvider?: boolean;
} & Partial<Pick<VideoAssertionOptions['native'], 'model' | 'prompt'>> = {}) {
  const requests: { path: string; body: any }[] = [];
  const provider = createGoogle({
    apiKey: 'offline-only', baseURL: 'https://video.invalid/v1beta',
    fetch: async (url, init) => {
      requests.push({ path: new URL(String(url)).pathname, body: JSON.parse(String(init?.body)) });
      onReview?.();
      if (status !== 200) return Response.json({ error: { code: status, message: 'private error detail', status: 'INTERNAL' } }, { status });
      const text = typeof answer === 'string' ? answer : JSON.stringify(answer);
      return Response.json({ candidates: [{ finishReason, content: { role: 'model', parts: [{ text }] } }], usageMetadata });
    },
  });
  const review = (signal?: AbortSignal) => reviewVideo(side, {
    reference: side, duration, native: { provider: copyProvider ? { ...provider } : provider, model, prompt: 'Watch the panel', allowUnredactedUpload: true, ...native },
  }, signal);
  return { review, requests };
}

it('sends the slowed clip in one request, without a stored upload, and turns its timestamps into clip time', async () => {
  const { review, requests } = fixture();
  await expect(review()).resolves.toEqual({ outcome: 'defect', fromMs: 2600, toMs: 2680, evidence: defect.evidence });
  expect(preparePair).toHaveBeenCalledExactlyOnceWith(side, side, duration, undefined, 1);
  expect(requests.map(({ path }) => path)).toEqual([`/v1beta/models/${model}:generateContent`]);
  const [clip, text] = requests[0]!.body.contents[0].parts;
  expect(clip).toEqual({
    inlineData: { mimeType: 'video/mp4', data: Buffer.from('silent video').toString('base64') },
    mediaProcessing: 'STATIC', mediaResolution: { level: 'MEDIA_RESOLUTION_HIGH' }, videoMetadata: { fps: 1 },
  });
  expect(text.text).toMatch(/reference on the left.*candidate on the right.*80 consecutive frames, one per second, and each frame lasted 40 ms.*Watch the panel/);
});

it.each(['ok', 'uncertain'] as const)('returns %s without a time', async outcome => {
  const { review } = fixture({ answer: { outcome, firstDefect: null, lastDefect: null, evidence: 'Same motion.' } });
  await expect(review()).resolves.toEqual({ outcome, evidence: 'Same motion.' });
});

it.each([
  [2560, 720, 253], [1280, 720, 269], [390, 422, 277], [2560, 300, 245],
])('needs the tokens Gemini reports for every %i x %i frame', async (width, height, perFrame) => {
  vi.mocked(preparePair).mockResolvedValue({ bytes: Buffer.from('silent video'), width, height });
  await expect(fixture({ usageMetadata: video(frames * perFrame) }).review()).resolves.toMatchObject({ outcome: 'defect' });
  await expect(fixture({ usageMetadata: video(frames * perFrame - 1) }).review()).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });
});

it('accepts a defect in the last frame', async () => {
  const { review } = fixture({ answer: { ...defect, firstDefect: '01:19', lastDefect: '01:19' } });
  await expect(review()).resolves.toMatchObject({ fromMs: 3160, toMs: 3200 });
});

it.each([
  ['past the clip', { ...defect, firstDefect: '01:19', lastDefect: '01:20' }],
  ['reversed', { ...defect, firstDefect: '01:06', lastDefect: '01:05' }],
  ['missing', { ...defect, lastDefect: null }],
  ['not a timestamp', { ...defect, firstDefect: '65' }],
  ['not a timestamp at the end', { ...defect, lastDefect: '01:75' }],
  ['on an ok verdict', { ...defect, outcome: 'ok' }],
])('refuses a defect time that is %s', async (_, answer) => {
  await expect(fixture({ answer }).review()).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID', message: expect.stringMatching(/gave an invalid defect time range/) });
});

it.each([
  ['one frame too few', video((frames - 1) * 275)],
  ['no video tokens', { promptTokenCount: 90_000, promptTokensDetails: [{ modality: 'TEXT', tokenCount: 90_000 }] }],
  ['no token details', { promptTokenCount: 90_000 }],
])('refuses a verdict when the reported usage has %s', async (_, usageMetadata) => {
  await expect(fixture({ usageMetadata }).review()).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID', message: expect.stringMatching(/did not report reading every frame/) });
});

it.each([
  ['SAFETY', 'MODEL_REFUSED', /refused/],
  ['MAX_TOKENS', 'MODEL_OUTPUT_INVALID', /stopped before finishing/],
])('refuses an answer that ended with %s', async (finishReason, code, message) => {
  await expect(fixture({ finishReason }).review()).rejects.toMatchObject({ code, message: expect.stringMatching(message) });
});

it('refuses an incomplete answer', async () => {
  await expect(fixture({ answer: '{"outcome":"ok"' }).review()).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID', message: expect.stringMatching(/no complete verdict/) });
});

it('names the HTTP status of a failed review, without the provider detail or a retry', async () => {
  const { review, requests } = fixture({ status: 503 });
  const error = await review().catch((cause: unknown) => cause);
  expect(error).toMatchObject({ code: 'MODEL_PROVIDER_FAILED', message: expect.stringMatching(/^Video review failed \(HTTP 503\)/) });
  expect(String(error)).not.toContain('private error detail');
  expect(requests).toHaveLength(1);
});

it('reports a cancelled review as cancelled', async () => {
  const controller = new AbortController();
  const { review } = fixture({ onReview: () => controller.abort() });
  await expect(review(controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
});

it.each(['gemini-2.5-flash', 'gemini-nano-banana-3', 'gemini-4-unlisted'])('sends nothing to %s', async other => {
  const { review, requests } = fixture({ model: other });
  await expect(review()).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE', message: expect.stringMatching(/gemini-4-neon/) });
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it('sends the clip only with an @ai-sdk/google that can request static frame reading', async () => {
  const { review, requests } = fixture();
  try {
    vi.doMock('@ai-sdk/google', () => ({ VERSION: '4.0.142', googleModelCapabilities }));
    await expect(review()).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE', message: expect.stringMatching(/@ai-sdk\/google 4\.0\.143 or newer/) });
    expect(preparePair).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
    vi.doMock('@ai-sdk/google', () => ({ VERSION: '4.0.143', googleModelCapabilities }));
    await expect(review()).resolves.toMatchObject({ outcome: 'defect' });
  } finally {
    vi.doUnmock('@ai-sdk/google');
  }
});

it('sends nothing when the installed ai package is too old', async () => {
  const { requests, review } = fixture();
  const loaded = vi.spyOn(aiSdk, 'loadAiSdkIfInstalled').mockResolvedValue({ ...await import('ai'), uploadFile: undefined } as never);
  try {
    await expect(review()).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE', message: expect.stringMatching(/ai 7\.0\.89/) });
    expect(preparePair).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  } finally {
    loaded.mockRestore();
  }
});

it('sends nothing when the provider selects another model', async () => {
  const provider = createGoogle({ apiKey: 'offline-only' });
  const swapped = { ...provider, chat: () => provider.chat('gemini-2.5-flash') };
  await expect(reviewVideo(side, { reference: side, duration, native: { provider: swapped, model, prompt: 'Watch the panel', allowUnredactedUpload: true } }))
    .rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: 'The provider selected a different video model.' });
  expect(preparePair).not.toHaveBeenCalled();
});

it('hides a known key in the prompt and in the evidence', async () => {
  const key = 'synthetic-provider-key-for-gemini';
  registerProviderKey('video', key);
  const { review, requests } = fixture({ prompt: `Watch ${key}`, answer: { ...defect, evidence: `Shows ${key}` } });
  await expect(review()).resolves.toMatchObject({ evidence: 'Shows <secret:video>' });
  expect(JSON.stringify(requests)).not.toContain(key);
});

it('keeps the review out of AI traces, which would store every unmasked frame', async () => {
  const seen = vi.fn();
  registerTelemetry({ onStart: seen, onEnd: seen, onLanguageModelCallEnd: seen });
  try {
    await fixture().review();
    expect(seen).not.toHaveBeenCalled();
  } finally {
    globalThis.AI_SDK_TELEMETRY_INTEGRATIONS = undefined;
  }
});

it('accepts a copy of the provider that cannot be called', async () => {
  const { requests, ...rest } = fixture({ copyProvider: true });
  await expect(rest.review()).resolves.toMatchObject({ outcome: 'defect' });
  expect(requests).toHaveLength(1);
});
