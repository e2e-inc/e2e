import { execFile } from 'node:child_process';
import { lstat, stat } from 'node:fs/promises';
import path from 'node:path';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import { ConfigurationError, TestError } from '@e2e-dev/core/lib/internal/errors';
import { recordedVideoInfo } from '@e2e-dev/core/lib/run/recordings';
import type { RecordedVideo } from '@e2e-dev/core/lib/types';
import { z } from 'zod';

export interface VideoWindow {
  /** The original array from screen.stopRecording(), with one local WebM. */
  readonly videos: readonly RecordedVideo[];
  /** Start of the aligned action on this recording's own clock. */
  readonly startMs: number;
}

const metadata = z.object({
  streams: z.tuple([z.object({ width: z.number().int().positive().max(1280), height: z.number().int().positive().max(720) })]),
  frames: z.array(z.object({ best_effort_timestamp_time: z.string().trim().min(1).transform(Number).pipe(z.number().nonnegative()) })).min(2).max(500),
});

const TOOL_TIMEOUT_MS = 15_000;

function invalid(message: string): TestError {
  return new TestError('INVALID_ARGUMENT', `Video review ${message}`);
}

function toolFailure(tool: string, error: { readonly code?: unknown; readonly killed?: boolean | undefined }): Error {
  if (error.code === 'ENOENT') return new ConfigurationError('UNSUPPORTED_CAPABILITY', `Video review: ${tool} was not found.`);
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return new TestError('ACTION_FAILED', `Video review: ${tool} exceeded the output limit.`);
  if (error.killed) return new TestError('ACTION_FAILED', `Video review: ${tool} timed out after ${TOOL_TIMEOUT_MS / 1000} seconds.`);
  return new TestError('ACTION_FAILED', `Video review: ${tool} failed. Check the executable and recording format.`);
}

function run(tool: string, program: string, args: string[], signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, {
      encoding: 'buffer', signal, timeout: TOOL_TIMEOUT_MS, maxBuffer: 36_000_000, windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot },
    }, (error, stdout) => {
      if (signal?.aborted) reject(signal.reason);
      else if (error) reject(toolFailure(tool, error));
      else resolve(stdout);
    });
    child.stdin?.end();
  });
}

function input(file: string): string[] {
  return ['-protocol_whitelist', 'file', '-f', 'matroska,webm', '-threads', '1', '-i', file];
}

function uploadableRecording(videos: readonly RecordedVideo[]) {
  const recording = recordedVideoInfo(videos);
  if (!recording?.http) return undefined;
  if (recording.hasAppSecrets !== false) {
    throw new AgentError('POLICY_DENIED', 'Video review cannot upload video from a process with known app secrets.');
  }
  return recording;
}

function sourceWindow({ videos, startMs: start }: VideoWindow, durationMs: number) {
  if (!Number.isSafeInteger(start) || start < 0) throw invalid('needs a nonnegative integer startMs.');
  const recording = uploadableRecording(videos);
  if (!recording?.file.endsWith('.webm')) throw invalid('requires an original single local WebM from an HTTP(S) app.');
  const { file, capturedMs } = recording;
  const end = start + durationMs;
  if (!Number.isFinite(capturedMs) || end > capturedMs) {
    throw invalid('needs continuous coverage up to the end of each window. Keep recording until then.');
  }
  return { videos, file, start, end };
}

type SourceWindow = ReturnType<typeof sourceWindow>;

async function inspect({ videos, file, start, end }: SourceWindow, ffprobe: string, signal?: AbortSignal) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > 32 * 1024 * 1024) throw invalid('requires a regular WebM up to 32 MiB.');
  const bytes = await run('ffprobe', ffprobe, [
    '-v', 'error', '-select_streams', 'v', '-show_entries', 'frame=best_effort_timestamp_time:stream=width,height',
    '-of', 'json', ...input(file),
  ], signal);
  let data: unknown;
  try {
    data = JSON.parse(bytes.toString());
  } catch {
    throw new TestError('ACTION_FAILED', 'Video review: ffprobe returned invalid JSON.');
  }
  const parsed = metadata.safeParse(data);
  if (!parsed.success) throw invalid('requires one video stream up to 1280x720 and at most 500 frames.');
  const { streams: [stream], frames } = parsed.data;
  const times = frames.map(frame => Math.round(frame.best_effort_timestamp_time * 1000));
  if (
    times[0]! > start || times.at(-1)! < end - 40 ||
    times.some((time, i) => i > 0 && (time <= times[i - 1]! || (time > start && times[i - 1]! < end && time - times[i - 1]! > 120)))
  ) {
    throw invalid('cannot verify continuous coverage of the requested window.');
  }
  return { videos, file, start, ...stream };
}

async function encoderTools() {
  const ffmpeg = process.env.E2E_FFMPEG_PATH ?? '';
  const absolute = path.isAbsolute(ffmpeg) && (process.platform !== 'win32' || path.parse(ffmpeg).root.length > 1);
  const encoder = absolute ? await stat(ffmpeg).catch(() => undefined) : undefined;
  if (!encoder?.isFile()) {
    throw new ConfigurationError('UNSUPPORTED_CAPABILITY', 'Video review: set E2E_FFMPEG_PATH to the absolute path of an ffmpeg executable with ffprobe in the same directory.');
  }
  const ffprobe = path.format({ dir: path.dirname(ffmpeg), base: process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe' });
  return { ffmpeg, ffprobe };
}

async function inspectBoth(before: SourceWindow, after: SourceWindow, ffprobe: string, signal?: AbortSignal) {
  const probes = new AbortController();
  const probeSignal = signal ? AbortSignal.any([signal, probes.signal]) : probes.signal;
  try {
    return await Promise.all([inspect(before, ffprobe, probeSignal), inspect(after, ffprobe, probeSignal)]);
  } catch (error) {
    probes.abort();
    throw error;
  }
}

export async function preparePair(reference: VideoWindow, candidate: VideoWindow, durationMs: number, signal?: AbortSignal) {
  if (!Number.isInteger(durationMs) || durationMs < 200 || durationMs > 10_000 || durationMs % 40 !== 0) {
    throw invalid('needs a durationMs of 200 to 10000 in 40 ms steps.');
  }
  const before = sourceWindow(reference, durationMs);
  const after = sourceWindow(candidate, durationMs);
  const { ffmpeg, ffprobe } = await encoderTools();
  const [left, right] = await inspectBoth(before, after, ffprobe, signal);
  if (left.width !== right.width || left.height !== right.height) throw invalid('requires equal recording dimensions.');
  const count = durationMs / 40;
  const filter = [left, right].map((side, i) =>
    `[${i}:v]setpts=PTS-${side.start / 1000}/TB,fps=25:start_time=0:round=up,trim=end_frame=${count},setsar=1[v${i}]`,
  );
  const oddHeight = left.height % 2;
  const evenHeightPadding = oddHeight === 1 ? ',format=yuv444p,pad=iw:ih+1' : '';
  filter.push(`[v0][v1]hstack=shortest=1${evenHeightPadding}[pair]`);
  const bytes = await run('ffmpeg', ffmpeg, [
    '-v', 'error', '-nostdin', '-xerror', '-copyts', ...input(left.file), ...input(right.file), '-filter_complex_threads', '1',
    '-filter_complex', filter.join(';'), '-map', '[pair]', '-an', '-map_metadata', '-1', '-map_chapters', '-1', '-threads', '2',
    '-frames:v', String(count), '-c:v', 'libx264', '-crf', '18', '-bf', '0', '-preset', 'superfast', '-maxrate', '24M', '-bufsize', '12M',
    '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1',
  ], signal);
  if ([left, right].some(side => uploadableRecording(side.videos)?.file !== side.file)) throw invalid('cannot use an altered recording.');
  if (!bytes.length) throw new TestError('ACTION_FAILED', 'Video review: ffmpeg returned no video.');
  return { bytes, width: left.width * 2, height: left.height + oddHeight };
}
