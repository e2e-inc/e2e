/**
 * The contexts a test made beside its own with `context.create()`, as one
 * attempt keeps them: their steps in its record, each under the context's
 * name, the videos and screenshots they produced among its artifacts, and
 * their end. What the test made and left open is closed with it.
 */

import { existsSync } from 'node:fs';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { hostedVideoUrl } from '@e2e-dev/core/lib/internal/urls';
import { markAbandonedRejection } from '@e2e-dev/core/lib/internal/abandoned';
import { classifyError, classifyErrors, InfrastructureError, TestError, withHint, type E2EError } from '@e2e-dev/core/lib/internal/errors';
import { keeps, type Keep } from '@e2e-dev/core/lib/internal/recording-modes';
import { withTimeout } from '@e2e-dev/core/lib/internal/time';
import type { ArtifactSink } from '@e2e-dev/core/lib/run/client';
import { mirrorGuestSteps, type GuestMirror } from './guest-steps.ts';
import type { AttemptRecord, SessionDownload, SessionRecording, SessionRecordingLink, SessionScreenshot, SessionVideo } from './records.ts';
import type { StepRecorder } from '@e2e-dev/core/lib/run/steps';

/** Where an attempt's videos go, beside its own `video.webm`; a report path, so POSIX. */
const VIDEO_DIR = 'video';
/** Where an attempt's screenshots go, beside its own; a report path, so POSIX. */
const SCREENSHOT_DIR = 'screenshots';
/** Where a session's `screen.startRecording` recordings go, as the test's own do. */
const RECORDING_DIR = 'recordings';
/** Where a session's downloads go, as the test's own do. */
const DOWNLOAD_DIR = 'downloads';

export interface GuestName {
  readonly name: string;
  /** Reopening a closed context with the same name must keep its files separate. */
  readonly key: string;
}

interface GuestSession {
  readonly root: string;
  busy(): boolean;
  abandonRunning(): Error | undefined;
  close(): Promise<void>;
  /** Secrets remain shared until the entire test ends, even after an early close. */
  release(): void;
}

interface GuestSteps extends Pick<GuestMirror, 'progress' | 'verified' | 'placed'> {
  video(recording: SessionVideo): Promise<void>;
  screenshot(capture: SessionScreenshot): Promise<void>;
  recording(capture: SessionRecording): Promise<void>;
  download(capture: SessionDownload): Promise<void>;
  recordingLink(link: SessionRecordingLink): Promise<void>;
}

/** A video a session handed over: the attempt's own copy of a file, or a hosted link. */
type HeldVideo = { readonly actor: string } & (
  | { readonly file: string; readonly key: string; readonly startedAt: string | undefined }
  | { readonly url: string; readonly mediaType: string; readonly startedAt: string }
);

/** A context's session the attempt closes, with what the test made it with: a close that fails names it. */
interface Held {
  readonly opened: GuestSession;
  readonly label: string;
  /** The close the attempt asked for: asked again, it is the same wait, not a second budget. */
  closing?: Promise<void>;
}

export interface AttemptGuestOptions {
  /** The attempt's own video rule, undefined when it records none: a session's video is kept, or dropped, by the same rule. */
  readonly keep: Keep | undefined;
  /** Goes before a video's file name. A serial group's members share one artifact directory and name their sessions alike, so each passes its own. */
  readonly videoPrefix: string;
  /** How long closing one context may take, every phase of its own cleanup included. */
  readonly cleanupTimeout: number;
}

export class AttemptGuestSessions {
  /** The sessions of the contexts the test made, which the attempt closes. */
  private readonly sessions: Held[] = [];
  private readonly mirrors: GuestMirror[] = [];
  /** Opening a context starts before the first await so teardown can cancel it. */
  private readonly opening = new Set<AbortController>();
  /** A cancelled opening may still be closing its session. */
  private readonly unsettled = new Set<Promise<void>>();
  private readonly videos: HeldVideo[] = [];
  /** Screenshot and recording paths reserved under the attempt's artifacts so concurrent or repeated captures never collide. */
  private readonly reserved = new Set<string>();
  /** Serializes guest screenshot copies so report artifact order matches capture order. */
  private screenshotQueue: Promise<void> = Promise.resolve();
  /** Copies still being written; `settle` waits for them, so none outlives it unregistered. */
  private readonly copying = new Set<Promise<void>>();
  private readonly failures: E2EError[] = [];
  /** Whether the attempt still takes contexts; false from the start of `settle`. */
  private taking = true;
  /** Whether a session may still hand over a video: until the ones `settle` closes have. */
  private holding = true;

  constructor(private readonly steps: StepRecorder, private readonly artifacts: ArtifactSink, private readonly options: AttemptGuestOptions) {}

  get recordsVideo(): boolean {
    return this.options.keep !== undefined;
  }

  /**
   * Fails the steps the body left running on the contexts it made and
   * closes those contexts, which cancels the steps: teardown starts with
   * none of them running, as it does for the test's own. Returns the errors
   * naming them.
   */
  async abandonRunning(): Promise<E2EError[]> {
    const errors: E2EError[] = this.sessions.flatMap(({ opened }) => {
      const error = opened.abandonRunning();
      return error === undefined ? [] : [classifyError(error)];
    });
    // An opening still in flight was not awaited either; `quiesce` cancels it, and its rejection is expected.
    for (let i = 0; i < this.opening.size; i++) {
      errors.push(new TestError('STEP_NOT_AWAITED', withHint('the test body returned before context.create() finished', 'put `await` in front of it')));
    }
    await this.quiesce();
    return errors;
  }

  /**
   * Stops what the body left in flight once it is over, however it ended:
   * an opening still under way is cancelled, and a context the test made
   * with a step still running is closed, which cuts the step. A timeout or
   * an interrupt cuts the test's own steps at once, and a session's must not
   * go on driving the app through teardown.
   */
  async quiesce(): Promise<void> {
    this.cancelOpenings();
    await Promise.all(this.sessions.filter(({ opened }) => opened.busy()).map((session) => this.close(session)));
  }

  /**
   * Ends the attempt's part in the contexts the test made: closes them, then
   * keeps or drops the videos they handed over by how the attempt ended.
   * Returns what closing found. Call it once the status is set and before
   * the artifacts settle.
   */
  async settle(status: AttemptRecord['status']): Promise<readonly E2EError[]> {
    this.taking = false;
    this.cancelOpenings();
    // A cancelled opening closes what it had opened by itself: the attempt only waits for that, so none of it runs into the next test.
    await Promise.all([...this.sessions.map((session) => this.close(session)), ...[...this.unsettled].map((opening) => this.waitOut(opening))]);
    this.holding = false;
    while (this.copying.size > 0) await Promise.all(this.copying);
    for (const mirror of this.mirrors) mirror.cut();
    const kept = this.options.keep !== undefined && keeps(this.options.keep, status);
    for (const video of this.videos.splice(0)) {
      if ('url' in video) {
        if (kept) this.artifacts.link(video.url, { mediaType: video.mediaType, startedAt: video.startedAt, actor: video.actor });
      } else if (kept) {
        this.artifacts.register('video', video.file, { actor: video.actor, ...(video.startedAt === undefined ? {} : { startedAt: video.startedAt }) });
      } else {
        await rm(path.join(this.artifacts.dir, video.file), { force: true });
      }
    }
    return this.failures;
  }

  /**
   * Stops sharing the secrets of the contexts the test made. Call it last,
   * once the artifacts have settled: a download still being rewritten is
   * redacted with them.
   */
  release(): void {
    for (const { opened } of this.sessions) opened.release();
  }

  private cancelOpenings(): void {
    for (const opening of this.opening) opening.abort();
  }

  /** Register a context before it opens so teardown can cancel it and wait for cleanup. */
  session(made: GuestName) {
    let steps: GuestSteps | undefined;
    const opening = new AbortController();
    if (this.taking) this.opening.add(opening);
    else opening.abort();
    return {
      signal: opening.signal,
      get steps() { return steps; },
      take: (opened: GuestSession) => {
        this.opening.delete(opening);
        if (!this.taking || opening.signal.aborted) return undefined;
        this.sessions.push({ opened, label: `the context "${made.name}" the test made with context.create()` });
        steps = this.mirror(made, opened.root);
        return steps;
      },
      failed: (error: unknown) => {
        this.opening.delete(opening);
        if (opening.signal.aborted) markAbandonedRejection(error);
      },
      wait: (work: Promise<unknown>) => {
        // Only the caller should see the rejection.
        const settled = work.then(() => undefined, () => undefined);
        this.unsettled.add(settled);
        void settled.then(() => this.unsettled.delete(settled));
      },
    };
  }

  /** Waits for an opening the attempt cancelled within the cleanup budget; one still closing past it is the attempt's cleanup failure. */
  private waitOut(opening: Promise<void>): Promise<void> {
    return withTimeout(opening, this.options.cleanupTimeout, () => new InfrastructureError('CLEANUP_TIMEOUT', 'context.create() was cancelled when the test ended, and did not finish closing what it had opened')).catch(
      (cause: unknown) => {
        this.failures.push(classifyError(cause));
      },
    );
  }

  private mirror(guest: GuestName, root: string): GuestSteps {
    const mirror = mirrorGuestSteps(this.steps, guest.name, root);
    this.mirrors.push(mirror);
    return {
      progress: mirror.progress,
      verified: mirror.verified,
      placed: mirror.placed,
      video: (recording) => this.hold(guest, recording),
      screenshot: (capture) => this.holdScreenshot(guest, mirror, capture),
      recording: (capture) => this.holdRecording(guest, mirror, capture),
      recordingLink: (link) => this.holdRecordingLink(guest, mirror, link),
      download: (capture) => this.holdDownload(guest, mirror, capture),
    };
  }

  /** Closes a context within the cleanup budget, once; a failure is the attempt's cleanup failure, not a throw. */
  private close(held: Held): Promise<void> {
    held.closing ??= withTimeout(held.opened.close(), this.options.cleanupTimeout, () => new InfrastructureError('CLEANUP_TIMEOUT', `${held.label} did not close`)).catch(
      (cause: unknown) => {
        // A close throws what it found as one `AggregateError`: each failure keeps its own code.
        this.failures.push(...classifyErrors(cause));
      },
    );
    return held.closing;
  }

  /** Takes a video a session recorded. A file is copied under the attempt's artifacts first: its host deletes the original when it closes. */
  private hold({ name: actor, key }: GuestName, recording: SessionVideo): Promise<void> {
    if (!this.holding || this.options.keep === undefined) return Promise.resolve();
    if ('url' in recording) {
      this.videos.push({ actor, ...recording });
      return Promise.resolve();
    }
    // By key, not by actor: a context made again under a closed one's name has its own video, not a later part of that one's.
    const earlier = this.videos.filter((video) => 'file' in video && video.key === key).length;
    // `~` is in no session's name, so a part's file is no other session's: one named `guest-part2` keeps `guest-part2.webm`.
    const name = `${this.options.videoPrefix}${key}${earlier === 0 ? '' : `~part${earlier + 1}`}${path.extname(recording.path)}`;
    const file = path.posix.join(VIDEO_DIR, name);
    // Counted before the copy starts, so a second part of the same session takes the next name.
    this.videos.push({ actor, key, file, startedAt: recording.startedAt });
    const copying = (async () => {
      await mkdir(path.join(this.artifacts.dir, VIDEO_DIR), { recursive: true });
      await copyFile(recording.path, path.join(this.artifacts.dir, VIDEO_DIR, name));
    })().catch((cause: unknown) => {
      this.failures.push(classifyError(cause));
      const failed = this.videos.findIndex((video) => 'file' in video && video.file === file);
      if (failed !== -1) this.videos.splice(failed, 1);
    });
    this.copying.add(copying);
    void copying.finally(() => this.copying.delete(copying));
    return copying;
  }

  /**
   * Takes a screenshot a session captured. The file is copied under the
   * attempt's artifacts first, since its host removes the temporary
   * directory on close, then registered on the attempt's sink and attached
   * to the mirrored step that captured it.
   */
  private holdScreenshot({ name: actor, key }: GuestName, mirror: GuestMirror, capture: SessionScreenshot): Promise<void> {
    if (!this.holding) return Promise.resolve();
    const step = mirror.step(capture.stepId);
    const file = this.reserveScreenshotPath(key, capture);
    const copying = this.screenshotQueue
      .then(async () => {
        await mkdir(path.join(this.artifacts.dir, SCREENSHOT_DIR), { recursive: true });
        await copyFile(capture.path, path.join(this.artifacts.dir, file));
        const id = this.artifacts.register('screenshot', file, { actor, ...(step === undefined ? {} : { stepId: step.id }) });
        step?.attachArtifact(id);
      })
      .catch((cause: unknown) => {
        this.failures.push(classifyError(cause));
      });
    this.screenshotQueue = copying;
    this.copying.add(copying);
    void copying.finally(() => this.copying.delete(copying));
    return copying;
  }

  /**
   * Takes a recording `screen.startRecording` made in a session, whatever the
   * test's `video` says: the test asked for this one by name. Copied for the
   * reason a screenshot is, and filed as the test's own recordings are.
   */
  private holdRecording({ name: actor, key }: GuestName, mirror: GuestMirror, capture: SessionRecording): Promise<void> {
    if (!this.holding) return Promise.resolve();
    const step = mirror.step(capture.stepId);
    const file = this.reservePath(RECORDING_DIR, key, capture, { name: 'recording', ext: '.webm' });
    const copying = (async () => {
      await mkdir(path.join(this.artifacts.dir, RECORDING_DIR), { recursive: true });
      await copyFile(capture.path, path.join(this.artifacts.dir, file));
      const id = this.artifacts.register('video', file, {
        actor,
        ...(step === undefined ? {} : { stepId: step.id }),
        ...(capture.startedAt === undefined ? {} : { startedAt: capture.startedAt }),
      });
      step?.attachArtifact(id);
    })().catch((cause: unknown) => {
      this.failures.push(classifyError(cause));
    });
    this.copying.add(copying);
    void copying.finally(() => this.copying.delete(copying));
    return copying;
  }

  /**
   * Takes a file the app downloaded in a session. Copied for the reason a
   * screenshot is, then registered on the attempt's sink, which scans a text
   * download against the test's secret ledger, and attached to the mirrored
   * step it came in.
   */
  private holdDownload({ name: actor, key }: GuestName, mirror: GuestMirror, capture: SessionDownload): Promise<void> {
    if (!this.holding) return Promise.resolve();
    const step = mirror.step(capture.stepId);
    const file = this.reservePath(DOWNLOAD_DIR, key, capture, { name: 'download', ext: '' });
    const copying = (async () => {
      await mkdir(path.join(this.artifacts.dir, DOWNLOAD_DIR), { recursive: true });
      await copyFile(capture.path, path.join(this.artifacts.dir, file));
      const id = this.artifacts.register('download', file, { actor, ...(step === undefined ? {} : { stepId: step.id }) });
      step?.attachArtifact(id);
    })().catch((cause: unknown) => {
      this.failures.push(classifyError(cause));
    });
    this.copying.add(copying);
    void copying.finally(() => this.copying.delete(copying));
    return copying;
  }

  /**
   * Takes a recording `screen.startRecording` made in a session that a hosted
   * service keeps, whatever the test's `video` says, as `holdRecording`
   * takes a file: linked on the attempt's sink under the session's actor and
   * attached to the mirrored step that stopped it. Nothing is copied, since
   * the service keeps the video; a link that is not `http(s)` is refused.
   */
  private holdRecordingLink({ name: actor }: GuestName, mirror: GuestMirror, link: SessionRecordingLink): Promise<void> {
    if (!this.holding) return Promise.resolve();
    const url = hostedVideoUrl(link.url);
    if (url === undefined) {
      this.failures.push(new InfrastructureError('ENGINE_FAILURE', `session "${actor}" handed on a recording link that is not an http(s) URL`));
      return Promise.resolve();
    }
    const step = mirror.step(link.stepId);
    const id = this.artifacts.link(url, { mediaType: link.mediaType, startedAt: link.startedAt, actor, ...(step === undefined ? {} : { stepId: step.id }) });
    step?.attachArtifact(id);
    return Promise.resolve();
  }

  /** Reserves a report-relative path under `screenshots/` for one guest screenshot. */
  private reserveScreenshotPath(key: string, capture: SessionScreenshot): string {
    return this.reservePath(SCREENSHOT_DIR, key, capture, { name: 'screenshot', ext: '.png' });
  }

  /** Reserves a report-relative path under `dir` for one file a guest hands on, deduplicating collisions; `fallback` names one that has no usable name. */
  private reservePath(dir: string, key: string, capture: SessionScreenshot, fallback: { readonly name: string; readonly ext: string }): string {
    const rawBase = path.posix.basename(capture.relativePath.replaceAll('\\', '/'));
    const safeBase = rawBase === '' || rawBase === '.' || rawBase === '..' ? `${fallback.name}${fallback.ext}` : rawBase;
    const ext = path.posix.extname(safeBase) || path.extname(capture.path) || fallback.ext;
    const stem = safeBase.endsWith(ext) ? safeBase.slice(0, -ext.length) : safeBase;
    const prefix = `${this.options.videoPrefix}${key}-${stem}`;
    let file = path.posix.join(dir, `${prefix}${ext}`);
    for (let n = 2; this.reserved.has(file) || existsSync(path.join(this.artifacts.dir, file)); n += 1) {
      file = path.posix.join(dir, `${prefix}-${n}${ext}`);
    }
    this.reserved.add(file);
    return file;
  }
}
