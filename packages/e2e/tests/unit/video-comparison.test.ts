/** Exercise the actual provider adapter with an in-memory transport. No recording leaves the test. */
import { createHash } from 'node:crypto';
import { createOpenAI, openai } from '@ai-sdk/openai';
import { beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_PASS_OPTIONS } from '@e2e-dev/core/lib/config/validate';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { publishAttempt } from '../../src/expect/attempt.ts';
import { SoftFailures } from '../../src/expect/soft.ts';
import { expect as checkVideo } from '../../src/expect/index.ts';
import { PollScope, runInPollScope } from '../../src/expect/poll-scope.ts';
import { compareVideos } from '../../src/experimental/video.ts';
import { comparePixels, preparePair } from '../../src/experimental/video-media.ts';

vi.mock('../../src/experimental/video-media.ts', () => ({
  preparePair: vi.fn(async () => ({ bytes: Buffer.from('silent video'), width: 1600, height: 480 })),
  comparePixels: vi.fn(async () => ({ source: 'pixels', outcome: 'same' })),
}));

beforeEach(() => { vi.clearAllMocks(); });

const side = { videos: [], startMs: 0 };
const pair = { reference: side, candidate: side, durationMs: 200 };
const pixels = { binary: '/opt/e2e-video-pixels' };
const model = 'gpt-6.3-astra';
const fileId = 'file-synthetic';
const defect = { outcome: 'defect', fromMs: 40, toMs: 120, evidence: 'The right panel vanishes.' };

function read() {
  return {
    id: 'read', type: 'video_read_call', execution: 'server', status: 'completed', call_id: 'reader', file_id: fileId,
    start_seconds: 0, end_seconds: 0.2, modalities: ['frames'], frames: { fps: 25 },
  };
}

function images() {
  return {
    id: 'result', type: 'video_read_call_output', call_id: 'reader', execution: 'server', status: 'completed',
    output: { frames: Array.from({ length: 5 }, (_, i) => ({ timestamp_seconds: i / 25, image_url: 'data:image/jpeg;base64,/9j/2Q==' })) },
  };
}

/** Keep only the requests that a correct call would send to the configured endpoint. */
function fixture({ id = fileId, filename, output = [{ ...read(), file_id: id }, images()], answer = defect, deleted = true, fail = '', deleteId = id, incomplete, onUpload }: {
  id?: string;
  filename?: string;
  incomplete?: boolean;
  output?: unknown[];
  answer?: { outcome: string; fromMs: number | null; toMs: number | null; evidence: string };
  deleted?: boolean;
  fail?: string;
  deleteId?: string;
  onUpload?: () => void;
} = {}) {
  const requests: string[] = [];
  const filenames: string[] = [];
  const provider = createOpenAI({
    name: 'offline-openai', apiKey: 'offline-only', baseURL: 'https://video.invalid/v1',
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      requests.push(`${init?.method} ${path}`);
      if (path === '/v1/files') {
        const form = init?.body as FormData;
        expect(form.get('expires_after[seconds]')).toBe('3600');
        expect(form.get('purpose')).toBe('user_data');
        filenames.push((form.get('file') as File).name);
        expect((form.get('file') as File).type).toBe('video/mp4');
        onUpload?.();
        if (path === fail) throw new Error('private upload detail');
        return Response.json({ id, filename, object: 'file', bytes: 12, purpose: 'user_data' });
      }
      if (path === fail) return Response.json({ error: { message: 'private error detail' } }, { status: 400 });
      if (path === '/v1/files/' + id) return Response.json({ id: deleteId, object: 'file', deleted });
      const request = JSON.parse(String(init?.body));
      expect(request).toMatchObject({ model, store: false, tools: [{ type: 'video_read', execution: 'server' }] });
      expect(request.text.format).toMatchObject({ type: 'json_schema', schema: { required: ['outcome', 'fromMs', 'toMs', 'evidence'] } });
      expect(request.input[0].content[0]).toEqual({ type: 'input_video_reference', execution: 'server', file_id: id });
      expect(request.input[0].content[1].text).toContain('Watch the panel');
      expect(request.input[0].content[1].text).toContain('Do not crop. Use the original dimensions or, for wider videos, a width of 960 pixels with the same aspect ratio. Omit compression or set it to 0.05.');
      return Response.json({
        id: 'resp', status: incomplete ? 'incomplete' : 'completed', object: 'response', model, created_at: 1,
        incomplete_details: incomplete ? { reason: 'max_output_tokens' } : null,
        usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
        output: [...output, {
          id: 'answer', type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', annotations: [], text: JSON.stringify(answer) }],
        }],
      });
    },
  });
  const native = { provider, model, prompt: 'Watch the panel', allowUnredactedUpload: true } as const;
  return { native, requests, filenames, id };
}

const sequence = ['POST /v1/files', 'POST /v1/responses', 'DELETE /v1/files/' + fileId];

it('ties native evidence and deletion to the same file', async () => {
  const { native, requests } = fixture();
  await expect(compareVideos({ ...pair, native })).resolves.toEqual({ source: 'native', framesRead: 5, ...defect });
  expect(requests).toEqual(sequence);
  expect(preparePair).toHaveBeenCalledExactlyOnceWith(side, side, 200, true, undefined);
  expect(comparePixels).not.toHaveBeenCalled();
});

it.each([
  ['ok', false, undefined],
  ['defect', true, undefined],
  ['defect', false, 'found a defect from 40 to 120 ms'],
  ['ok', true, 'found no defect'],
  ['uncertain', false, 'failed because the video review was uncertain'],
  ['uncertain', true, 'failed because the video review was uncertain'],
] as const)('asserts a verified %s verdict once (negated %s)', async (outcome, negated, failure) => {
  const answer = outcome === 'defect' ? defect : { ...defect, outcome, fromMs: null, toMs: null };
  const { native, requests } = fixture({ answer });
  const candidate = { videos: [], startMs: 80 };
  const check = checkVideo(candidate, 'Checkout');
  const assertion = (negated ? check.not : check).toHaveVideo({ reference: side, durationMs: 200, native });
  if (failure === undefined) await expect(assertion).resolves.toBeUndefined();
  else await expect(assertion).rejects.toMatchObject({
    code: 'ASSERTION_FAILED',
    message: `Checkout: expect(...).${negated ? 'not.' : ''}toHaveVideo() ${failure}.`,
  });
  expect(preparePair).toHaveBeenCalledExactlyOnceWith(side, candidate, 200, true, undefined);
  expect(requests).toEqual(sequence);
  expect(comparePixels).not.toHaveBeenCalled();
});

it.each(['toPass', 'negated', 'poll', 'nested', 'compare'] as const)('refuses native video inside %s before preparing or uploading either clip', async (mode) => {
  const { native, requests } = fixture();
  const options = { timeout: 500, intervals: [10] };
  const review = vi.fn(async () => {
    if (mode === 'compare') await compareVideos({ ...pair, native });
    else await checkVideo(side).toHaveVideo({ reference: side, durationMs: 200, native });
    return true;
  });
  const poll = () => checkVideo.poll(review, options).toBe(true);
  const run = () => {
    if (mode === 'poll') return poll();
    if (mode === 'nested') return checkVideo(poll).toPass(options);
    if (mode === 'negated') return checkVideo(review).not.toPass(options);
    return checkVideo(review).toPass(options);
  };

  const operation = mode === 'compare' ? 'Native video review' : 'expect(...).toHaveVideo()';
  await expect(run()).rejects.toMatchObject({
    code: 'INVALID_ARGUMENT',
    message: expect.stringContaining(`${operation} cannot run inside toPass or expect.poll`),
  });
  expect(review).toHaveBeenCalledOnce();
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it('rejects a negated retry before reading or validating native review options', async () => {
  const { native, requests } = fixture();
  const valid = { reference: side, durationMs: 200, native };
  const unexpected = vi.fn(() => { throw new Error('read invalid input'); });
  const checks = [
    // @ts-expect-error JavaScript callers can pass an unsupported option
    () => checkVideo(side).toHaveVideo({ ...valid, timeout: 500 }),
    // @ts-expect-error a missing recording is invalid even inside a retry
    () => checkVideo(side).toHaveVideo({ ...valid, reference: undefined }),
    () => checkVideo(side).toHaveVideo({ ...valid, get native() { return unexpected(); } }),
    () => compareVideos({ ...valid, get candidate() { return unexpected(); } }),
    () => compareVideos({ ...pair, get native() { return unexpected(); } }),
  ];
  for (const check of checks) {
    await expect(checkVideo(check).not.toPass({ timeout: 500 })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT', message: expect.stringContaining('toPass or expect.poll'),
    });
  }
  expect(unexpected).not.toHaveBeenCalled();
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it('keeps local comparisons and ordinary failed reads retryable', async () => {
  let attempts = 0;
  const compareLocal = async () => {
    const result = await compareVideos({ ...pair, pixels });
    attempts++;
    checkVideo(attempts).toBe(2);
    return result.outcome;
  };
  await checkVideo.poll(compareLocal, { timeout: 500, intervals: [10] }).toBe('same');
  expect(comparePixels).toHaveBeenCalledTimes(2);
});

it('never interprets missing evidence or a cleanup failure as a successful negation', async () => {
  for (const options of [{ output: [] }, { deleted: false }]) {
    const { native, requests } = fixture(options);
    await expect(checkVideo(side).not.toHaveVideo({ reference: side, durationMs: 200, native })).rejects.toThrow(
      'output' in options ? 'Incomplete native video coverage' : 'deletion was not confirmed',
    );
    expect(requests).toEqual(sequence);
  }
});

it.each(['matcher', 'native'])('%s tracks abandoned work and cannot upload after the phase ends during encoding', async route => {
  const { native, requests } = fixture();
  const scope = new PollScope('the test body');
  let abandoned: ReturnType<PollScope['close']>;
  vi.mocked(preparePair).mockImplementationOnce(async () => {
    abandoned = scope.close();
    return { bytes: Buffer.from('cancelled video'), width: 1600, height: 480 };
  });
  const work = runInPollScope(scope, () => route === 'matcher'
    ? checkVideo(side).toHaveVideo({ reference: side, durationMs: 200, native })
    : compareVideos({ ...pair, native }));
  await expect(work).rejects.toThrow();
  expect(abandoned).toMatchObject({ code: 'STEP_NOT_AWAITED', message: expect.stringContaining(route === 'matcher' ? 'await the video assertion' : 'await the video comparison') });
  expect(preparePair).toHaveBeenCalledOnce();
  expect(vi.mocked(preparePair).mock.calls[0]?.[4]?.aborted).toBe(true);
  expect(requests).toEqual([]);
});

it.each(['matcher', 'native'])('%s deletes a clip when the phase ends during upload, without starting a model request', async route => {
  const scope = new PollScope('the test body');
  const { native, requests } = fixture({ onUpload: () => scope.close() });
  const work = runInPollScope(scope, () => route === 'matcher'
    ? checkVideo(side).toHaveVideo({ reference: side, durationMs: 200, native })
    : compareVideos({ ...pair, native }));
  await expect(work).rejects.toThrow('Native video comparison failed');
  expect(requests).toEqual(['POST /v1/files', 'DELETE /v1/files/' + fileId]);
});

it.each(['matcher', 'native'])('%s honors the attempt cancellation even before the assertion scope closes', async route => {
  const { native, requests } = fixture();
  const cancel = new AbortController();
  const end = new AbortController();
  const budget = new AttemptBudget(cancel.signal, new Deadline(10_000));
  publishAttempt({
    attemptId: 'video', testKind: 'test', assertionTimeout: 5000, budget,
    soft: new SoftFailures(), toPass: DEFAULT_PASS_OPTIONS, recordSecondaryError: () => undefined,
  }, end.signal);
  try {
    const work = route === 'matcher'
      ? checkVideo(side).toHaveVideo({ reference: side, durationMs: 200, native })
      : compareVideos({ ...pair, native });
    cancel.abort();
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
    expect(preparePair).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  } finally {
    end.abort();
  }
});

it('cancels both local video preparation and the Rust helper when the phase ends', async () => {
  const scope = new PollScope('the test body');
  vi.mocked(comparePixels).mockImplementationOnce(async (_binary, _bytes, _duration, _mode, signal) => {
    expect(signal).toBeDefined();
    expect(signal?.aborted).toBe(false);
    expect(scope.close()).toMatchObject({ code: 'STEP_NOT_AWAITED', message: expect.stringContaining('compareVideos()') });
    signal?.throwIfAborted();
    return { source: 'pixels', outcome: 'same' };
  });
  const work = runInPollScope(scope, () => compareVideos({ ...pair, pixels }));
  await expect(work).rejects.toMatchObject({ name: 'AbortError' });
  expect(vi.mocked(preparePair).mock.calls[0]?.[4]?.aborted).toBe(true);
  expect(comparePixels).toHaveBeenCalledOnce();
});

it('rejects invalid matcher options before any media or model work', async () => {
  const { native, requests } = fixture();
  const valid = { reference: side, durationMs: 200, native };
  for (const [options, diagnostic] of [
    [undefined, 'requires native video review'],
    [{}, 'requires native video review'],
    [{ durationMs: 200, native }, 'candidate and reference recordings'],
    [{ ...valid, timeout: 500 }, 'timeout'],
    [{ ...valid, native: { ...native, retry: true } }, 'toHaveVideo() native'],
  ] as const) {
    // @ts-expect-error JavaScript callers can omit options or pass unsupported settings
    await expect(checkVideo(side).toHaveVideo(options)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining(diagnostic) });
  }
  // @ts-expect-error no recorded window
  await expect(checkVideo(null).toHaveVideo(valid)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it('requires explicit consent before preparing or uploading a clip', async () => {
  const { native, requests } = fixture();
  const options = { ...pair, native: { ...native, allowUnredactedUpload: 'true' } };
  // @ts-expect-error check the runtime boundary for untyped callers
  await expect(compareVideos(options)).rejects.toThrow('allowUnredactedUpload');
  // @ts-expect-error a string cannot grant upload consent
  await expect(checkVideo(side).toHaveVideo({ reference: side, durationMs: 200, native: options.native })).rejects.toThrow('allowUnredactedUpload');
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it.each([model, 'gpt-6.2-sol'])('refuses mixed options without preparing media for %s', async selected => {
  const { native, requests } = fixture();
  const mixed = { ...pair, native: { ...native, model: selected }, pixels };
  // @ts-expect-error JavaScript callers cannot combine both routes either
  await expect(compareVideos(mixed)).rejects.toThrow('native and pixels');
  // @ts-expect-error a pixel comparison cannot evaluate a prompt
  await expect(checkVideo(side).toHaveVideo({ reference: side, durationMs: 200, native, pixels })).rejects.toThrow('pixels');
  // @ts-expect-error the matcher always requires native review
  await expect(checkVideo(side).toHaveVideo({ reference: side, durationMs: 200, pixels })).rejects.toThrow('native');
  expect(preparePair).not.toHaveBeenCalled();
  expect(comparePixels).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it.each(['gpt-6.2-sol', 'unrecognized-model'])('refuses %s before preparing media', async unsupported => {
  const { native, requests } = fixture();
  const args = { ...pair, native: { ...native, model: unsupported } };
  await expect(compareVideos(args)).rejects.toThrow('No native video support');
  await expect(checkVideo(side).toHaveVideo({ reference: side, durationMs: 200, native: args.native })).rejects.toThrow('No native video support');
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

/** Older adapters can lack part of the model catalog or the server-side read tool. */
function catalog(capabilities: object) {
  return { openai, openaiModelCapabilities: () => ({ endpoints: { responses: { capabilities } } }) };
}

const inputs = { video: true };
const tools = { videoRead: true };
const capable = catalog({ inputs, tools });

it.each([
  ['no video input', catalog({ inputs: { video: false }, tools })],
  ['no video reader', catalog({ inputs, tools: { videoRead: false } })],
  ['no input catalog', catalog({ tools })],
  ['no tool catalog', catalog({ inputs })],
  ['no catalog', { openai, openaiModelCapabilities: undefined }],
  ['no endpoints', { openai, openaiModelCapabilities: () => ({}) }],
  ['no Responses endpoint', { openai, openaiModelCapabilities: () => ({ endpoints: {} }) }],
  ['no default client', { ...capable, openai: undefined }],
  ['no provider tools', { ...capable, openai: {} }],
] as const)('requires both SDK capabilities before upload (%s)', async (_, adapter) => {
  const { native, requests } = fixture();
  vi.doMock('@ai-sdk/openai', () => adapter);
  try {
    await expect(compareVideos({ ...pair, native })).rejects.toThrow('No native video support');
    await expect(checkVideo(side).toHaveVideo({ reference: side, durationMs: 200, native })).rejects.toThrow('No native video support');
    expect(preparePair).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  } finally {
    vi.doUnmock('@ai-sdk/openai');
  }
});

it.each([
  ['no reads', []],
  ['lower frame rate', [{ ...read(), frames: { fps: 10 } }, images()]],
  ['audio only', [{ ...read(), modalities: ['audio'] }, images()]],
  ['a different upload', [{ ...read(), file_id: 'file-other' }, images()]],
  ['only one side', [{ ...read(), frames: { fps: 25, crop: { x: 0, y: 0, width: 100, height: 120 } } }, images()]],
  ['thumbnail frames', [{ ...read(), frames: { fps: 25, size: { width: 64, height: 18 } } }, images()]],
  ['an unsupported compression setting', [{ ...read(), compression: 0.5 }, images()]],
  ['duplicate timestamps', [read(), { ...images(), output: { frames: images().output.frames.map(f => ({ ...f, timestamp_seconds: 0 })) } }]],
  ['a frame past the window', [read(), { ...images(), output: { frames: images().output.frames.map(f => ({ ...f, timestamp_seconds: f.timestamp_seconds + 0.04 })) } }]],
  ['off-grid times', [read(), { ...images(), output: { frames: images().output.frames.map(f => ({ ...f, timestamp_seconds: f.timestamp_seconds + 0.01 })) } }]],
  ['a missing frame', [read(), { ...images(), output: { frames: images().output.frames.slice(1) } }]],
  ['timestamps without images', [read(), { ...images(), output: { frames: images().output.frames.map(({ timestamp_seconds }) => ({ timestamp_seconds })) } }]],
] as const)('rejects %s and deletes the upload without switching to pixels', async (_, output) => {
  const { native, requests } = fixture({ output: [...output] });
  await expect(compareVideos({ ...pair, native })).rejects.toThrow(/^Incomplete native video coverage\.$/);
  expect(requests).toEqual(sequence);
  expect(comparePixels).not.toHaveBeenCalled();
});

it.each([
  ['two results', [read(), images(), { ...images(), id: 'duplicate' }]],
  ['two reads of the same upload', [read(), { ...read(), id: 'second' }, images()]],
  ['another upload last', [read(), { ...read(), id: 'second', file_id: 'file-other' }, images()]],
  ['another upload first', [{ ...read(), id: 'other', file_id: 'file-other' }, read(), images()]],
  ['a blank call ID', [{ ...read(), call_id: ' ' }, { ...images(), call_id: ' ' }]],
] as const)('reports ambiguous read evidence (%s) and deletes the upload', async (_, output) => {
  const { native, requests } = fixture({ output: [...output] });
  await expect(compareVideos({ ...pair, native })).rejects.toThrow(/^Missing or ambiguous native read result\.$/);
  expect(requests).toEqual(sequence);
  expect(comparePixels).not.toHaveBeenCalled();
});

it('hides the SDK error for an unrelated tool result and deletes the upload', async () => {
  const { native, requests } = fixture({ output: [read(), { ...images(), call_id: 'other' }] });
  await expect(compareVideos({ ...pair, native })).rejects.toThrow(/^Native video comparison failed or returned incomplete evidence\.$/);
  expect(requests).toEqual(sequence);
  expect(comparePixels).not.toHaveBeenCalled();
});

it.each(['ok', 'uncertain'])('preserves %s without inventing a fault interval', async outcome => {
  const answer = { outcome, fromMs: null, toMs: null, evidence: 'No visible change.' };
  const { native } = fixture({ answer });
  await expect(compareVideos({ ...pair, native })).resolves.toEqual({ source: 'native', framesRead: 5, ...answer });
});

it.each([
  [1600, 480, 1600, 480, true],
  [1600, 480, 960, 288, true],
  [1600, 480, 960, 287, false],
  [1600, 480, 800, 288, false],
  [960, 288, 960, 288, true],
  [960, 288, 960, 287, false],
  [1600, 480, 1600, 288, false],
  [1600, 480, 800, 240, false],
  [1600, 480, 3200, 960, false],
  [1280, 442, 960, 332, true],
  [1280, 442, 960, 331, false],
  [800, 240, 800, 240, true],
  [800, 240, 960, 288, false],
] as const)('checks the %i x %i composite against a %i x %i read', async (w, h, width, height, accepted) => {
  vi.mocked(preparePair).mockResolvedValueOnce({ bytes: Buffer.from('silent video'), width: w, height: h });
  const output = [{ ...read(), frames: { fps: 25, size: { width, height } }, compression: 0.05 }, images()];
  const { native, requests } = fixture({ output });
  const result = compareVideos({ ...pair, native });
  if (accepted) await expect(result).resolves.toEqual({ source: 'native', framesRead: 5, ...defect });
  else await expect(result).rejects.toThrow(/^Incomplete native video coverage\.$/);
  expect(requests).toEqual(sequence);
});

it('allows a proportional read without an explicit compression setting', async () => {
  const output = [{ ...read(), frames: { fps: 25, size: { width: 960, height: 288 } } }, images()];
  const { native, requests } = fixture({ output });
  await expect(checkVideo(side).not.toHaveVideo({ reference: side, durationMs: 200, native })).resolves.toBeUndefined();
  expect(requests).toEqual(sequence);
});

it('counts the original frames when a separate thumbnail read is also present', async () => {
  const output = [
    { ...read(), frames: { fps: 25, size: { width: 64, height: 18 } } }, images(),
    { ...read(), id: 'full', call_id: 'full', frames: { fps: 25, size: null, crop: null }, compression: null },
    { ...images(), id: 'original', call_id: 'full' },
  ];
  const { native, requests } = fixture({ output });
  await expect(compareVideos({ ...pair, native })).resolves.toMatchObject({ source: 'native', framesRead: 5 });
  expect(requests).toEqual(sequence);
});

it('combines adjacent server reads and counts overlapping frames once', async () => {
  const first = images().output.frames.slice(0, 3);
  const last = images().output.frames.slice(2);
  const output = [
    { ...read(), end_seconds: 0.12 }, { ...images(), output: { frames: first } },
    { ...read(), id: 'second', call_id: 'second', start_seconds: 0.08 },
    { ...images(), id: 'rest', call_id: 'second', output: { frames: last } },
  ];
  const { native } = fixture({ output, answer: { ...defect, fromMs: 0, toMs: 200 } });
  await expect(compareVideos({ ...pair, native })).resolves.toMatchObject({ framesRead: 5, fromMs: 0, toMs: 200 });
});

it.each([
  { toMs: 201 }, { fromMs: -1 }, { fromMs: 120 }, { fromMs: null }, { toMs: null }, { evidence: '  ' },
  { outcome: 'ok', fromMs: null }, { outcome: 'uncertain', toMs: null },
])('rejects invalid review fields %j and deletes the upload', async fields => {
  const { native, requests } = fixture({ answer: { ...defect, ...fields } });
  const reason = 'evidence' in fields ? 'Empty video evidence.' : 'Invalid defect interval.';
  await expect(compareVideos({ ...pair, native })).rejects.toThrow(reason);
  expect(requests).toEqual(sequence);
});

it('does not expose provider errors or silently switch to pixels', async () => {
  const { native, requests } = fixture({ fail: '/v1/responses' });
  await expect(compareVideos({ ...pair, native })).rejects.toThrow(/^Native video comparison failed or returned incomplete evidence\.$/);
  expect(requests).toEqual(sequence);
  expect(comparePixels).not.toHaveBeenCalled();
});

it('reports an incomplete review and still attempts cleanup', async () => {
  const { native, requests } = fixture({ incomplete: true, deleted: false });
  await expect(compareVideos({ ...pair, native })).rejects.toThrow(/^Incomplete review\. Video upload deletion was not confirmed/);
  expect(requests).toEqual(sequence);
});

it('identifies a possibly stored upload after a lost response without asking the model', async () => {
  const { native, requests, filenames } = fixture({ fail: '/v1/files' });
  const result = await Promise.allSettled([compareVideos({ ...pair, native })]);
  expect(filenames).toEqual([expect.stringMatching(/^comparison-[0-9a-f-]{36}\.mp4$/)]);
  expect(result).toEqual([{ status: 'rejected', reason: new Error(`Video upload failed. Submitted filename ${filenames[0]}.`) }]);
  expect(requests).toEqual(sequence.slice(0, 1));
  expect(comparePixels).not.toHaveBeenCalled();
});

it('identifies each unconfirmed deletion even when the provider renames concurrent uploads alike', async () => {
  const filename = 'private-provider-name.mp4';
  const runs = [
    fixture({ id: 'file-first', filename, deleted: false }),
    fixture({ id: 'file-second', filename, deleteId: 'another-file' }),
    fixture({ fail: '/v1/files/' + fileId }),
  ];
  const results = await Promise.allSettled(runs.map(({ native }) => compareVideos({ ...pair, native })));
  expect(new Set(runs.flatMap(run => run.filenames)).size).toBe(runs.length);
  for (const [index, { requests, filenames, id }] of runs.entries()) {
    expect(requests).toEqual(['POST /v1/files', 'POST /v1/responses', 'DELETE /v1/files/' + id]);
    expect(filenames).toEqual([expect.stringMatching(/^comparison-[0-9a-f-]{36}\.mp4$/)]);
    const digest = createHash('sha256').update(id).digest('hex');
    expect(results[index]).toEqual({
      status: 'rejected',
      reason: new Error(`Video upload deletion was not confirmed. Submitted filename ${filenames[0]}. File ID SHA-256 ${digest}.`),
    });
  }
  expect(comparePixels).not.toHaveBeenCalled();
});

it('reports both failures if the provider rejects review and does not confirm deletion', async () => {
  const { native, requests } = fixture({ fail: '/v1/responses', deleted: false });
  await expect(compareVideos({ ...pair, native })).rejects.toThrow(/incomplete evidence\. Video upload deletion was not confirmed/);
  expect(requests).toEqual(sequence);
});

it('still attempts deletion without exposing an unreadable provider reference', async () => {
  const { native, requests } = fixture();
  const file = { get openai(): string { throw new Error('private file detail'); } };
  const deleteFile = vi.fn().mockRejectedValue(new Error('private deletion detail'));
  const files = {
    specificationVersion: 'v4', provider: 'test', deleteFile,
    uploadFile: async () => ({ providerReference: file, warnings: [] }),
  };
  const provider = { files: () => files, responses: native.provider.responses };
  await expect(compareVideos({ ...pair, native: { ...native, provider } })).rejects.toThrow(
    /^Native video comparison failed or returned incomplete evidence\. Video upload deletion was not confirmed\. Submitted filename comparison-[0-9a-f-]{36}\.mp4\.$/,
  );
  expect(deleteFile).toHaveBeenCalledOnce();
  expect(requests).toEqual([]);
});

it('does not contact the provider without support for cleanup or when it selects another model', async () => {
  const { native, requests } = fixture();
  const files = { specificationVersion: 'v4', provider: 'test', uploadFile: vi.fn(), deleteFile: vi.fn() };
  for (const invalid of [
    null, 'unavailable', {}, { ...files, specificationVersion: 'v3' }, { ...files, provider: null },
    { ...files, uploadFile: null }, { ...files, deleteFile: null },
  ]) {
    const provider = { files: () => invalid, responses: native.provider.responses };
    await expect(compareVideos({ ...pair, native: { ...native, provider } })).rejects.toThrow('deletion');
  }
  expect(preparePair).not.toHaveBeenCalled();
  expect(files.uploadFile).not.toHaveBeenCalled();
  const wrongModel = { files: native.provider.files, responses: () => native.provider.responses('gpt-6.2-sol') };
  await expect(compareVideos({ ...pair, native: { ...native, provider: wrongModel } })).rejects.toThrow('different video model');
  expect(requests).toEqual([]);
});

it('refuses blank native instructions before any media is prepared', async () => {
  const { native, requests } = fixture();
  for (const fields of [{ prompt: ' ' }, { model: ' ' }]) {
    await expect(compareVideos({ ...pair, native: { ...native, ...fields } })).rejects.toThrow('model, prompt');
  }
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it('rejects malformed comparison options without contacting the provider', async () => {
  const { native, requests } = fixture();
  // @ts-expect-error JavaScript callers can omit both routes
  await expect(compareVideos(pair)).rejects.toThrow('requires either native or pixels');
  // @ts-expect-error null cannot enable review
  await expect(compareVideos({ ...pair, native: null })).rejects.toThrow('compareVideos requires native review options');
  // @ts-expect-error an explicit native request cannot silently turn into a pixel comparison
  await expect(compareVideos({ ...pair, native: undefined, pixels })).rejects.toThrow('compareVideos requires native review options');
  for (const invalid of [{ ...native, model: 63 }, { ...native, prompt: null }]) {
    // @ts-expect-error a model and a prompt must both be strings
    await expect(compareVideos({ ...pair, native: invalid })).rejects.toThrow('model, prompt');
  }
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it('rejects invalid local options before probing or decoding the recordings', async () => {
  await expect(compareVideos({ ...pair, pixels: { binary: 'relative' } })).rejects.toThrow('absolute path');
  // @ts-expect-error check the runtime boundary for untyped callers
  await expect(compareVideos({ ...pair, pixels: { binary: null } })).rejects.toThrow('absolute path');
  // @ts-expect-error check the runtime boundary for untyped callers
  await expect(compareVideos({ ...pair, pixels: { ...pixels, mode: 'unknown' } })).rejects.toThrow('pixels.mode');
  expect(preparePair).not.toHaveBeenCalled();
  expect(comparePixels).not.toHaveBeenCalled();
});

it.each([pixels, { ...pixels, mode: 'frames' as const }])('keeps full-frame requests local (%j)', async local => {
  await expect(compareVideos({ ...pair, pixels: local })).resolves.toEqual({ source: 'pixels', outcome: 'same' });
  expect(preparePair).toHaveBeenCalledExactlyOnceWith(side, side, 200, false, undefined);
});

it('keeps explicitly local calls available when the optional video adapter is missing', async () => {
  const { native, requests } = fixture();
  vi.doMock('@ai-sdk/openai', () => { throw new Error('private package path'); });
  try {
    const options = { ...pair, native };
    await expect(compareVideos(options)).rejects.toThrow('No native video support');
    await expect(checkVideo(side).toHaveVideo({ reference: side, durationMs: 200, native })).rejects.toThrow('No native video support');
    expect(preparePair).not.toHaveBeenCalled();
    await expect(compareVideos({ ...pair, pixels: { ...pixels, mode: 'motion' } })).resolves.toMatchObject({ source: 'pixels' });
    expect(comparePixels).toHaveBeenCalledWith(pixels.binary, Buffer.from('silent video'), 200, 'motion', undefined);
    expect(requests).toEqual([]);
  } finally {
    vi.doUnmock('@ai-sdk/openai');
  }
});

it('uses only explicit local comparison when the optional AI SDK cannot upload', async () => {
  const { native, requests } = fixture();
  vi.doMock('@e2e-dev/core/lib/agent/ai-sdk', () => ({ loadAiSdkIfInstalled: async () => undefined }));
  vi.resetModules();
  try {
    const { compareVideos: compare } = await import('../../src/experimental/video.ts');
    await expect(compare({ ...pair, native })).rejects.toThrow('No native video support');
    expect(preparePair).not.toHaveBeenCalled();
    await expect(compare({ ...pair, pixels })).resolves.toMatchObject({ source: 'pixels' });
    expect(requests).toEqual([]);
  } finally {
    vi.doUnmock('@e2e-dev/core/lib/agent/ai-sdk');
    vi.resetModules();
  }
});
