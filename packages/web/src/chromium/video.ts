import { mkdirSync, openAsBlob, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { EngineError, withTimeout, type VideoSegment, type ViewportSize } from '@e2e-dev/core/engine';
import { FrameEncoder, type Ffmpeg } from '@e2e-dev/dom';
import type { Session } from '@e2e-dev/dom/cdp';
import type { WebScreencastOptions } from '../options.ts';
import { answered, maskStartupError, recordMaskedFields } from './video-fields.ts';

const MASKED_FPS = 25;

const CDP_TIMEOUT_MS = 2000;

interface Segment {
  readonly session: Session;
  readonly encoder: FrameEncoder;
  readonly absolute: string;
  readonly startedAt: string;
  readonly capture: { off: () => void } | { stopMasked: Awaited<ReturnType<typeof recordMaskedFields>> };
}

function bounded<T>(answer: Promise<T>): Promise<T> {
  return withTimeout(answer, CDP_TIMEOUT_MS, () => new Error('the browser did not answer a screencast command'));
}

function incompleteCleanup(cause: unknown): EngineError {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new EngineError('ENGINE_FAILURE', `Video cleanup is incomplete. Retry stopping the recording. ${reason}`, { retryable: false, cause });
}

async function viewportOf(session: Session): Promise<ViewportSize> {
  const { frameTree } = await bounded(session.send('Page.getFrameTree'));
  const { executionContextId } = await bounded(session.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'e2e-video' }));
  const { result } = await bounded(session.send('Runtime.evaluate', { expression: '[innerWidth, innerHeight]', contextId: executionContextId, returnByValue: true }));
  const [width, height] = Array.isArray(result.value) ? result.value as unknown[] : [];
  if (typeof width !== 'number' || typeof height !== 'number' || !(width > 0 && height > 0)) throw new Error('the page did not report its viewport size');
  return { width, height };
}

async function visualViewportOf(session: Session): Promise<ViewportSize> {
  const { cssVisualViewport } = await bounded(session.send('Page.getLayoutMetrics'));
  return { width: cssVisualViewport.clientWidth, height: cssVisualViewport.clientHeight };
}

export class VideoRecorder {
  private ffmpeg: string | undefined;
  private current: Segment | undefined;
  private switching: Promise<void> = Promise.resolve();
  private readonly deferred = new Set<() => Promise<void>>();
  private readonly finished: { absolute: string; startedAt: string }[] = [];
  private count = 0;
  private failure: Error | undefined;

  constructor(private readonly dir: string, private readonly binaries: Ffmpeg, private readonly options: WebScreencastOptions = {}, private readonly snapshotScale: () => number = () => 1) {}

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.switching.then(work);
    this.switching = pending.then(() => undefined, () => undefined);
    return pending;
  }

  private async retryCleanup(): Promise<void> {
    for (const retry of this.deferred) {
      await retry().catch((cause: unknown) => { throw incompleteCleanup(cause); });
      this.deferred.delete(retry);
    }
  }

  arm(session: Session | null, signal: AbortSignal = new AbortController().signal): Promise<void> {
    return this.enqueue(async () => {
      signal.throwIfAborted();
      if (this.options.maskFields) {
        await this.retryCleanup();
        if (this.ffmpeg === undefined && (this.failure || this.finished.length)) await this.discard();
      }
      try {
        this.ffmpeg ??= await this.binaries.ensure(process.env, signal);
        signal.throwIfAborted();
        if (session !== null) await this.begin(session, true);
        if (this.options.maskFields) signal.throwIfAborted();
      } catch (cause) {
        if (this.options.maskFields) await this.discard();
        throw cause;
      }
    });
  }

  pageOpened(session: Session): Promise<void> {
    return this.enqueue(() => this.begin(session));
  }

  pageClosing(): Promise<void> {
    return this.enqueue(() => this.end(false));
  }

  pageClosed(next?: Session): Promise<void> {
    return this.enqueue(async () => {
      await this.end(true);
      if (next !== undefined) await this.begin(next);
    });
  }

  private async snap(segment: Segment): Promise<void> {
    const { session } = segment;
    const screen = await bounded((async () => {
      const scale = this.snapshotScale();
      let clip;
      if (scale !== 1) {
        const { cssVisualViewport: view } = await session.send('Page.getLayoutMetrics');
        clip = { x: view.pageX, y: view.pageY, width: view.clientWidth, height: view.clientHeight, scale };
      }
      return session.send('Page.captureScreenshot', { format: 'jpeg', quality: this.options.quality ?? 90, ...(clip === undefined ? {} : { clip }) });
    })()).catch(() => undefined);
    if (screen !== undefined) void segment.encoder.frame(Buffer.from(screen.data, 'base64'));
  }

  private async begin(session: Session, starting = false): Promise<void> {
    if (this.ffmpeg === undefined || this.current?.session === session) return;
    await this.end(false);
    if (this.options.maskFields && this.failure) return;
    try {
      await this.startSegment(session, this.ffmpeg);
    } catch (cause) {
      if (!this.options.maskFields) throw cause;
      const failure = maskStartupError(session, cause);
      if (starting) throw failure;
      this.failure = failure;
    }
  }

  private async startSegment(session: Session, ffmpeg: string): Promise<void> {
    const measure = () => viewportOf(session).catch(() => visualViewportOf(session));
    const size = this.options.size ?? await (this.options.maskFields ? answered(measure()) : measure());
    const width = Math.max(2, Math.floor(size.width / 2) * 2);
    const height = Math.max(2, Math.floor(size.height / 2) * 2);
    mkdirSync(this.dir, { recursive: true });
    const absolute = path.join(this.dir, this.count === 0 ? 'video.webm' : `video-part${this.count + 1}.webm`);
    const encoder = new FrameEncoder(ffmpeg, { width, height }, absolute);
    if (this.options.maskFields) {
      const startedAt = new Date().toISOString();
      try {
        const masked = await recordMaskedFields(session, this.options.quality ?? 90, MASKED_FPS, jpeg => encoder.frame(jpeg), this.deferred);
        this.count += 1;
        this.current = { session, encoder, absolute, startedAt, capture: { stopMasked: masked } };
      } catch (cause) {
        await this.abortEncoder(encoder);
        throw cause;
      }
      return;
    }
    const off = session.on('Page.screencastFrame', (frame) => {
      void encoder.frame(Buffer.from(frame.data, 'base64'))
        .then(() => session.send('Page.screencastFrameAck', { sessionId: frame.sessionId }))
        .catch(() => undefined);
    });
    const segment = { session, encoder, absolute, startedAt: new Date().toISOString(), capture: { off } };
    try {
      await bounded(session.send('Page.startScreencast', { format: 'jpeg', quality: this.options.quality ?? 90, maxWidth: width, maxHeight: height }));
    } catch (cause) {
      off();
      void session.send('Page.stopScreencast').catch(() => undefined);
      await encoder.abort();
      throw cause;
    }
    this.count += 1;
    this.current = segment;
    await this.snap(segment);
  }

  private async abortEncoder(encoder: FrameEncoder): Promise<void> {
    try {
      await encoder.abort();
    } catch (cause) {
      this.deferred.add(() => encoder.abort());
      throw cause;
    }
  }

  private async end(closed: boolean, discard = false): Promise<void> {
    const segment = this.current;
    this.current = undefined;
    if (segment === undefined) return;
    const { session, encoder, absolute, startedAt } = segment;
    if ('stopMasked' in segment.capture) {
      const failure = await segment.capture.stopMasked({ closed, discard });
      if (failure) this.failure ??= failure;
      if (failure || discard) return this.abortEncoder(encoder);
    } else {
      if (!closed && !discard) await this.snap(segment);
      segment.capture.off();
      if (!closed) await bounded(session.send('Page.stopScreencast')).catch(() => undefined);
    }
    if (discard) return encoder.abort();
    try {
      await encoder.close();
      if ((statSync(absolute, { throwIfNoEntry: false })?.size ?? 0) > 0) this.finished.push({ absolute, startedAt });
    } catch (cause) {
      this.failure ??= new EngineError('ENGINE_FAILURE', `video segment ${path.basename(absolute)} could not be finalized: ${cause instanceof Error ? cause.message : String(cause)}`, { retryable: false, cause });
      if (this.options.maskFields) return this.abortEncoder(encoder);
      rmSync(absolute, { force: true });
    }
  }

  private async readFinished(): Promise<VideoSegment[]> {
    const segments = this.options.maskFields ? this.finished : this.finished.splice(0);
    try {
      return await Promise.all(segments.map(async ({ absolute, startedAt }) => ({ data: await openAsBlob(absolute, { type: 'video/webm' }), startedAt })));
    } catch (cause) {
      if (!this.options.maskFields) throw cause;
      this.failure = new EngineError('ENGINE_FAILURE', 'Could not open a video segment.', { retryable: false, cause });
      return [];
    }
  }

  stop(signal?: AbortSignal, finalSession?: Session): Promise<VideoSegment[]> {
    return this.enqueue(async () => {
      if (this.options.maskFields && !this.current) {
        await this.retryCleanup();
        signal?.throwIfAborted();
      }
      if (finalSession && !signal?.aborted) await this.begin(finalSession);
      this.ffmpeg = undefined;
      let files: VideoSegment[];
      try {
        await this.end(false);
        files = this.failure || signal?.aborted ? [] : await this.readFinished();
        if (this.options.maskFields && this.failure) this.discardFinished();
      } catch (cause) {
        if (this.options.maskFields) this.failure ??= new EngineError('ENGINE_FAILURE', 'Video cleanup failed.', { retryable: false, cause });
        throw cause;
      }
      signal?.throwIfAborted();
      const failure = this.failure;
      if (failure) {
        if (!this.options.maskFields) throw failure;
        if (this.deferred.size) {
          throw incompleteCleanup(failure);
        }
        this.failure = undefined;
        throw Object.assign(failure, { videoDiscarded: true });
      }
      this.finished.length = 0;
      return files;
    });
  }

  private discardFinished(): void {
    while (this.finished.length) {
      rmSync(this.finished.at(-1)!.absolute, { force: true });
      this.finished.pop();
    }
  }

  private async discard(): Promise<void> {
    this.ffmpeg = undefined;
    await this.end(false, true);
    this.discardFinished();
    this.failure = undefined;
  }

  abandon(_signal?: AbortSignal): Promise<void> {
    return this.enqueue(async () => {
      await this.discard();
      await this.retryCleanup();
    });
  }
}
