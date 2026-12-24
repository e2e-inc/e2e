import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { preparePair } from '../../src/expect/video-media.ts';

const { execute, eligible, stat, executable } = vi.hoisted(() => ({ execute: vi.fn(), eligible: vi.fn(), stat: vi.fn(), executable: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile: execute }));
vi.mock('node:fs/promises', () => ({ lstat: stat, stat: executable }));
vi.mock('@e2e-dev/core/lib/run/recordings', () => ({ recordedVideoInfo: eligible }));

const reference = { videos: [], startMs: 0 };
const candidate = { videos: [], startMs: 40 };
const ffmpeg = path.resolve('trusted tools', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const ffprobe = path.resolve('trusted tools', process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
const clip = Buffer.from('silent clip');
const left = { file: '/left.webm', capturedMs: 400, http: true, hasAppSecrets: false };
const right = { ...left, file: '/right.webm' };

function probe(times = [0, 40, 80, 120, 160, 200, 240], width = 800, height = 480) {
  return Buffer.from(JSON.stringify({
    streams: [{ width, height }],
    frames: times.map(ms => ({ best_effort_timestamp_time: String(ms / 1000) })),
  }));
}

function outputs(...results: (Buffer | Error | string)[]) {
  execute.mockImplementation((_program, _args, _options, done) => {
    const next = results.shift();
    if (next === undefined) throw new Error('Unexpected subprocess');
    if (next instanceof Error) done(next);
    else done(null, Buffer.from(next));
    return {};
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('E2E_FFMPEG_PATH', ffmpeg);
  eligible.mockImplementation(videos => videos === reference.videos ? left : right);
  stat.mockResolvedValue({ isFile: () => true, size: 1 });
  executable.mockResolvedValue({ isFile: () => true });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it.each([ffprobe, ffmpeg])('cancels %s when the video assertion ends', async tool => {
  const controller = new AbortController();
  const reasons: unknown[] = [];
  execute.mockImplementation((program, _args, options, done) => {
    expect(options.signal.aborted).toBe(false);
    if (program === tool) {
      controller.abort();
      reasons.push(options.signal.reason);
      done(new Error('private tool details'));
    } else {
      done(null, probe());
    }
    return {};
  });

  await expect(preparePair(reference, candidate, 200, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(reasons.length).toBeGreaterThan(0);
  expect(reasons.every(reason => reason === controller.signal.reason)).toBe(true);
  expect(execute.mock.calls.at(-1)?.[0]).toBe(tool);
});

it.each([0, 1])('stops the other probe when input %i fails and preserves the first error', async failed => {
  const stopped = vi.fn();
  let index = 0;
  execute.mockImplementation((_program, _args, options, done) => {
    if (index++ === failed) queueMicrotask(() => done(null, Buffer.from('invalid metadata')));
    else options.signal?.addEventListener('abort', () => {
      stopped();
      done(new Error('cancelled'));
    }, { once: true });
    return {};
  });

  await expect(preparePair(reference, candidate, 200)).rejects.toThrow('ffprobe returned invalid JSON');
  expect(stopped).toHaveBeenCalledOnce();
  expect(execute.mock.calls.map(([program]) => program)).toEqual([ffprobe, ffprobe]);
});

it('never starts a media tool if the phase ends during file checks', async () => {
  const controller = new AbortController();
  stat.mockImplementation(async () => {
    controller.abort();
    return { isFile: () => true, size: 1 };
  });
  await expect(preparePair(reference, candidate, 200, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(execute).not.toHaveBeenCalled();
});

it('requires an explicit installation before starting any tool', async () => {
  const invalid = [undefined, '', 'ffmpeg', path.join('bin', 'ffmpeg')];
  if (process.platform === 'win32') invalid.push('C:ffmpeg.exe', '\\bin\\ffmpeg.exe');
  for (const value of invalid) {
    vi.stubEnv('E2E_FFMPEG_PATH', value);
    outputs(probe(), probe(), clip);
    await expect(preparePair(reference, candidate, 200)).rejects.toThrow(/E2E_FFMPEG_PATH/);
    expect(executable).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  }
});

it('rejects a directory or missing encoder before selecting a probe', async () => {
  executable.mockResolvedValueOnce({ isFile: () => false }).mockRejectedValueOnce(new Error('private path'));
  for (const value of [path.dirname(ffmpeg) + path.sep, ffmpeg]) {
    vi.stubEnv('E2E_FFMPEG_PATH', value);
    outputs(probe(), probe(), 'silent');
    await expect(preparePair(reference, candidate, 200)).rejects.toThrow(
      /^Video review: set E2E_FFMPEG_PATH to the absolute path of an ffmpeg executable with ffprobe in the same directory\.$/,
    );
    expect(execute).not.toHaveBeenCalled();
  }
});

it('uses only the selected installation even if PATH or the setting changes', async () => {
  vi.stubEnv('PATH', path.resolve('other tools'));
  outputs(probe(), probe(), clip);
  const pending = preparePair(reference, candidate, 200);
  vi.stubEnv('E2E_FFMPEG_PATH', path.resolve('other tools', 'ffmpeg'));
  await expect(pending).resolves.toMatchObject({ bytes: clip });
  expect(executable).toHaveBeenCalledWith(ffmpeg);
  expect(execute.mock.calls.map(([program]) => program)).toEqual([ffprobe, ffprobe, ffmpeg]);
  for (const [, , options] of execute.mock.calls) expect(options.env).toEqual({ SystemRoot: process.env.SystemRoot });
});

it('selects the two requested windows and removes audio and metadata from native review', async () => {
  outputs(probe(), probe(), 'silent');
  await expect(preparePair(reference, candidate, 200)).resolves.toEqual({ bytes: Buffer.from('silent'), width: 1600, height: 480 });
  const [tool, args, options] = execute.mock.calls[2]!;
  expect(tool).toBe(ffmpeg);
  expect(args).toEqual(expect.arrayContaining(['-an', '-map_metadata', '-1', 'libx264', 'mp4', '/left.webm', '/right.webm']));
  expect(args.join(' ')).toContain('-map_chapters -1');
  expect(args.join(' ')).toContain('-preset superfast -maxrate 24M -bufsize 12M');
  expect(args[args.lastIndexOf('-threads') + 1]).toBe('2');
  expect(args.join(' ')).toMatch(/setpts=PTS-0\/TB.*setpts=PTS-0\.04\/TB.*hstack/);
  expect(eligible).toHaveBeenCalledWith(reference.videos);
  expect(options.shell).toBeUndefined();
});

it.each([
  [119, 'hstack=shortest=1,format=yuv444p,pad=iw:ih+1'],
  [120, 'hstack=shortest=1'],
] as const)('limits padding to odd-height video (%i rows)', async (height, stack) => {
  const metadata = probe(undefined, 200, height);
  outputs(metadata, metadata, clip);
  const { width, height: rows } = await preparePair(reference, candidate, 200);
  expect([width, rows]).toEqual([400, 120]);
  const args = execute.mock.calls[2]![1];
  expect(args[args.indexOf('-filter_complex') + 1]).toContain(`[v0][v1]${stack}[pair]`);
});

it.each([
  ['late start', [40, 80, 120, 160, 200]],
  ['truncated end', [0, 40, 80, 120]],
  ['gap', [0, 121, 160, 200]],
  ['gap before the final frame', [0, 40, 165, 210]],
  ['backwards frame', [0, 40, 35, 120, 160, 200]],
  ['duplicate frame', [0, 40, 40, 120, 160, 200]],
] as const)('rejects a %s before resampling', async (_, times) => {
  outputs(probe([...times]), probe());
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow('continuous coverage');
  expect(execute).toHaveBeenCalledTimes(2);
});

it('checks each window against the unpadded span including its offset', async () => {
  for (const capturedMs of [Number.NaN, -1, 239]) {
    eligible.mockReturnValue({ ...right, capturedMs });
    await expect(preparePair(candidate, candidate, 200)).rejects.toThrow('continuous coverage');
    expect(execute).not.toHaveBeenCalled();
  }
  eligible.mockReturnValue({ ...right, capturedMs: 240 });
  outputs(probe(), probe(), clip);
  await expect(preparePair(candidate, candidate, 200)).resolves.toMatchObject({ bytes: clip });
});

it('checks dimensions before combining recordings', async () => {
  outputs(probe(), probe(undefined, 801));
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow('equal recording dimensions');
  outputs(probe(), probe(undefined, 1281));
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow('1280x720');
});

it('rejects a recording replaced while FFmpeg reads it', async () => {
  eligible.mockReturnValueOnce(left).mockReturnValueOnce(right).mockReturnValueOnce(undefined);
  outputs(probe(), probe(), 'changed');
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow('altered recording');
});

it('checks the candidate for newly known secrets after encoding', async () => {
  eligible.mockReturnValueOnce(left).mockReturnValueOnce(right).mockReturnValueOnce(left)
    .mockReturnValueOnce({ ...right, hasAppSecrets: true });
  outputs(probe(), probe(), 'encoded');
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow('process with known app secrets');
  expect(execute).toHaveBeenCalledTimes(3);
});

it.each(['private diagnostic', '{"frames": private diagnostic', ''])('keeps malformed probe output out of the error (%#)', async output => {
  outputs(output, output);
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow(/^Video review: ffprobe returned invalid JSON\.$/);
  expect(execute).toHaveBeenCalledTimes(2);
});

it('identifies a missing executable without disclosing its path', async () => {
  const missing = Object.assign(new Error('/private/recording'), { code: 'ENOENT' });
  outputs(missing, missing);
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow(/^Video review: ffprobe was not found\.$/);
  expect(execute.mock.calls.map(([program]) => program)).toEqual([ffprobe, ffprobe]);
  outputs(probe(), probe(), missing);
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow(/^Video review: ffmpeg was not found\.$/);
});

it.each([
  [{ killed: true, signal: 'SIGTERM' }, 'timed out after 15 seconds'],
  [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, 'exceeded the output limit'],
] as const)('distinguishes subprocess limits without exposing diagnostics (%j)', async (details, reason) => {
  outputs(probe(), probe(), Object.assign(new Error('private recording'), details));
  await expect(preparePair(reference, candidate, 200)).rejects.toMatchObject({ code: 'ACTION_FAILED', message: `Video review: ffmpeg ${reason}.` });
});

it('does not expose subprocess diagnostics or accept empty output', async () => {
  outputs(probe(), probe(), new Error('private recording'));
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow(/^Video review: ffmpeg failed\. Check the executable and recording format\.$/);
  outputs(probe(), probe(), '');
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow('ffmpeg returned no video');
});

it.each([0, 160, 201, 200.5, 10_040])('refuses an invalid duration of %d ms without reading a file', async duration => {
  await expect(preparePair(reference, candidate, duration)).rejects.toThrow('durationMs');
  expect(eligible).not.toHaveBeenCalled();
});

it('rejects a file or clock outside the supported recording bounds', async () => {
  await expect(preparePair({ ...reference, startMs: 0.5 }, { ...candidate, startMs: -1 }, 200)).rejects.toThrow('startMs');
  eligible.mockReturnValue({ ...left, file: '/video.mp4' });
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow('from an HTTP(S) app.');
  eligible.mockReturnValue(left);
  stat.mockResolvedValue({ isFile: () => true, size: 32 * 1024 * 1024 + 1 });
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow('32 MiB');
  expect(execute).not.toHaveBeenCalled();
  stat.mockResolvedValue({ isFile: () => true, size: 32 * 1024 * 1024 });
  outputs(probe(), probe(), 'ok');
  await expect(preparePair(reference, candidate, 200)).resolves.toEqual({ bytes: Buffer.from('ok'), width: 1600, height: 480 });
});

it('allows a 120 ms gap and ignores pauses entirely outside the requested window', async () => {
  const offset = { ...reference, startMs: 200 };
  const metadata = probe([0, 200, 320, 360, 400, 560]);
  outputs(metadata, metadata, 'native');
  await expect(preparePair(offset, offset, 200)).resolves.toEqual({ bytes: Buffer.from('native'), width: 1600, height: 480 });
});

it('keeps the frame already on screen when a window starts between frames', async () => {
  outputs(probe([0, 120, 160, 200, 240]), probe(), clip);
  const between = { ...reference, startMs: 20 };
  await preparePair(between, candidate, 200);
  const filter = execute.mock.calls[2]![1].join(' ');
  expect(filter).toContain('setpts=PTS-0.02/TB,fps=25:start_time=0:round=up,trim=end_frame=5');
  expect(eligible).toHaveBeenCalledWith(between.videos);
});
