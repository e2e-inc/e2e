/**
 * Downloads: each handle's user context saves every file it downloads into a
 * private directory (`browser.setDownloadBehavior`), and the browser reports
 * each one as it starts and ends (`browsingContext.downloadWillBegin`,
 * `browsingContext.downloadEnd`). `collectDownloads` runs a trigger, takes
 * the downloads it starts in any tab of the handle, copies each finished file
 * into a handle-owned directory, and emits a `download` event carrying a
 * `Blob` of an independent copy for core's artifact folder and secret
 * redaction. The directories go only after the user context is removed.
 */

import { mkdtempSync, openAsBlob, rmSync } from 'node:fs';
import { copyFile, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  EngineError,
  isTimeoutReason,
  TestError,
  withTimeout,
  type EngineCall,
  type EngineEvent,
} from '@e2e-dev/core/engine';
import { waitDeadline } from './budget.ts';
import { unsupported } from './errors.ts';
import { mediaTypeOf } from './media-types.ts';
import type { BidiConnection, BidiEventParams } from './protocol/connection.ts';

/** The download events the worker follows for every user context. */
export const DOWNLOAD_EVENTS: [string, ...string[]] = ['browsingContext.downloadWillBegin', 'browsingContext.downloadEnd'];

/** How long a navigation the browser aborted waits for the download it may have turned into. */
const DOWNLOAD_START_WAIT_MS = 1_000;
/** A navigation failure that a download can cause: Chromium's and Firefox's words for an aborted load. */
const ABORTED = /ERR_ABORTED|NS_BINDING_ABORTED|aborted/i;

/** One download the browser started for the handle. */
export interface BrowserDownload {
  readonly id: string;
  /** The browsing context it started in, as the browser names it. */
  readonly context: string;
  readonly suggestedFilename: string;
  /** Resolves with the path of the finished file; rejects when the download was canceled or the handle ended first. */
  readonly finished: Promise<string>;
}

/** A saved download as `context.waitForDownload` and `context.waitForDownloads` return it. */
export interface Download {
  path: string;
  absolutePath: string;
  suggestedFilename: string;
}

/** Which downloads `turnedIntoDownload` counts as the navigation's. */
export interface DownloadMatch {
  /** How long an aborted navigation waits for its download to start. */
  readonly waitMs?: number;
  /** The navigation id: a download the browser names another navigation for is not this one's. */
  readonly navigation?: string | undefined;
  /** The URLs the navigation requested, its redirect hops included, as `withoutFragment` writes them: a download of another URL is not this one's. */
  readonly urls?: ReadonlySet<string> | undefined;
}

/** Where a download event came from: its browsing context, and its user context when the browser says. */
interface Origin {
  readonly context: string;
  readonly userContext?: string;
}

interface Pending {
  readonly download: BrowserDownload;
  readonly dir: string | undefined;
  readonly settle: (outcome: { readonly file: string } | { readonly failure: Error }) => void;
}

/**
 * One handle's downloads. `belongs` says whether an event is this handle's:
 * its user context when the event names one, else a context of its tabs.
 */
export class DownloadTracker {
  private dir: { readonly path: string; readonly userContext: string } | undefined;
  /** Directories holding files returned to tests and report copies: kept until `dispose`. */
  private savedDirs: string[] = [];
  /** Directories of ended handles with their owning user context: each stays until its context is gone. */
  private readonly ended = new Map<string, string | undefined>();
  private readonly pending = new Map<string, Pending>();
  private readonly watchers = new Set<(download: BrowserDownload) => void>();
  /** Why the browser cannot report downloads, once it refused the events: holds for the browser. */
  private eventsRefusal: string | undefined;
  /** Why the handle's user context cannot save downloads, once the browser refused the behavior: holds for the attempt only. */
  private attemptRefusal: string | undefined;
  /** Bumped by every `allow` and `clear` so a superseded `allow` rejection never poisons a newer context. */
  private allowGeneration = 0;
  /** The downloads that started in each context, with when, the navigation the browser names for each, and the URL: a navigation there may have turned into one. */
  private readonly startedIn = new Map<string, { readonly at: number; readonly navigation: string | null; readonly url: string }[]>();

  constructor(private readonly belongs: (origin: Origin) => boolean) {}

  /** Records a download that started in the browser when it belongs to this handle. */
  downloadWillBegin(info: BidiEventParams<'browsingContext.downloadWillBegin'>): void {
    if (!this.belongs(info)) return;
    const starts = this.startedIn.get(info.context) ?? [];
    starts.push({ at: Date.now(), navigation: info.navigation, url: info.url });
    this.startedIn.set(info.context, starts);
    let settle!: Pending['settle'];
    const finished = new Promise<string>((resolve, reject) => {
      settle = (outcome) => ('file' in outcome ? resolve(outcome.file) : reject(outcome.failure));
    });
    // A download nobody waits for must not reject unheard.
    finished.catch(() => undefined);
    const download: BrowserDownload = { id: info.download, context: info.context, suggestedFilename: info.suggestedFilename, finished };
    this.pending.set(info.download, { download, dir: this.dir?.path, settle });
    for (const watcher of this.watchers) watcher(download);
  }

  /** Settles a pending download of this handle once the browser finishes or cancels it. */
  downloadEnd(info: BidiEventParams<'browsingContext.downloadEnd'>): void {
    const entry = this.pending.get(info.download);
    if (entry === undefined) return;
    this.pending.delete(info.download);
    if (info.status === 'canceled') {
      entry.settle({ failure: new EngineError('ENGINE_FAILURE', `download failed: the browser canceled ${JSON.stringify(entry.download.suggestedFilename)}`, { retryable: false }) });
      return;
    }
    const file = info.filepath ?? safeFallbackPath(entry.dir, entry.download.suggestedFilename);
    if (file === undefined) entry.settle({ failure: new EngineError('ENGINE_FAILURE', 'download failed: the browser named no file it saved', { retryable: false }) });
    else entry.settle({ file });
  }

  /** The browser refused the download events: no download can be waited for. */
  refuseEvents(cause: unknown): void {
    this.eventsRefusal ??= `the browser reports no downloads over WebDriver BiDi (${cause instanceof Error ? cause.message : String(cause)})`;
  }

  /**
   * Has `userContext` save its downloads into the handle's directory, made on
   * the first call. A browser that refuses leaves downloads unsupported for
   * this attempt, and the handle goes on.
   */
  async allow(connection: BidiConnection, userContext: string): Promise<void> {
    const generation = (this.allowGeneration += 1);
    this.attemptRefusal = undefined;
    // Rotate the directory on every new user context so an older context whose removal failed cannot share it.
    if (this.dir !== undefined) this.ended.set(this.dir.path, this.dir.userContext);
    const destinationFolder = mkdtempSync(path.join(os.tmpdir(), 'e2e-bidi-downloads-'));
    this.dir = { path: destinationFolder, userContext };
    try {
      await connection.send('browser.setDownloadBehavior', { downloadBehavior: { type: 'allowed', destinationFolder }, userContexts: [userContext] });
    } catch (cause) {
      if (generation === this.allowGeneration) {
        this.attemptRefusal = `the browser cannot save downloads for the attempt (${cause instanceof Error ? cause.message : String(cause)})`;
      }
    }
  }

  /** Makes a temporary directory owned by this handle, kept until `clear` and `sweep`. */
  async makeWorkDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    this.savedDirs.push(dir);
    return dir;
  }

  /** Calls `watcher` for every download that starts from now on, until what it returns is called. */
  watch(watcher: (download: BrowserDownload) => void): () => void {
    const refusal = this.eventsRefusal ?? this.attemptRefusal;
    if (refusal !== undefined) throw unsupported(`context.waitForDownload: ${refusal}`);
    this.watchers.add(watcher);
    return () => {
      this.watchers.delete(watcher);
    };
  }

  /**
   * Whether the failed navigation `cause` in `context`, started at `since`
   * (ms since the epoch), turned into a download. The browser can answer the
   * navigation before it reports the download, so an aborted one waits up to
   * `waitMs` for a download to start there. With `navigation`, only a
   * download the browser names that navigation for (or none) counts. With
   * `urls`, only a download of one of those URLs counts: the navigation's
   * own hops, since a browser can name a pending navigation for a download
   * the page it leaves started.
   */
  async turnedIntoDownload(context: string, since: number, cause: unknown, { waitMs = DOWNLOAD_START_WAIT_MS, navigation, urls }: DownloadMatch = {}): Promise<boolean> {
    const started = (): boolean =>
      this.startedIn
        .get(context)
        ?.some((start) => start.at >= since && (navigation === undefined || start.navigation === null || start.navigation === navigation) && (urls === undefined || urls.has(withoutFragment(start.url)))) === true;
    if (started()) return true;
    if (!(cause instanceof Error) || !ABORTED.test(cause.message)) return false;
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (started()) return true;
    }
    return false;
  }

  /**
   * Ends the handle's downloads: those in flight fail, and the next attempt
   * asks the browser again. The directories go at the next `sweep`, once the
   * user context that saves into them is gone.
   */
  clear(): void {
    this.allowGeneration += 1;
    this.attemptRefusal = undefined;
    for (const { settle } of this.pending.values()) settle({ failure: new EngineError('ENGINE_FAILURE', 'download failed: the attempt ended first', { retryable: false }) });
    this.pending.clear();
    this.watchers.clear();
    this.startedIn.clear();
    if (this.dir !== undefined) this.ended.set(this.dir.path, this.dir.userContext);
    for (const dir of this.savedDirs) this.ended.set(dir, undefined);
    this.dir = undefined;
    this.savedDirs = [];
  }

  /**
   * Removes the directories of ended handles and returns any that could not be
   * removed yet (such as one a browser still writes into or a locked folder),
   * keeping them for the next sweep rather than failing teardown.
   */
  sweep(): readonly string[] {
    for (const dir of this.ended.keys()) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        this.ended.delete(dir);
      } catch {
        // Asked again at the next teardown, and once the browser closes.
      }
    }
    return [...this.ended.keys()];
  }

  /** Hands ended directories with their owning user context to the worker, which sweeps each once its context is gone. */
  takeEnded(): readonly { readonly dir: string; readonly userContext: string | undefined }[] {
    const entries = [...this.ended.entries()].map(([dir, userContext]) => ({ dir, userContext }));
    this.ended.clear();
    return entries;
  }
}

/** Safely joins a response-controlled suggested filename inside `dir`, refusing path separators, NULs, or traversal. */
function safeFallbackPath(dir: string | undefined, suggestedFilename: string): string | undefined {
  if (dir === undefined || suggestedFilename === '' || suggestedFilename === '.' || suggestedFilename === '..' || /[/\\\0]/.test(suggestedFilename)) return undefined;
  const resolved = path.resolve(dir, suggestedFilename);
  const root = path.resolve(dir);
  return resolved.startsWith(`${root}${path.sep}`) ? resolved : undefined;
}

/** What `collectDownloads` needs of the handle. */
export interface DownloadSink {
  readonly tracker: DownloadTracker;
  emit(event: Extract<EngineEvent, { readonly type: 'download' }>): void;
}

/**
 * Runs `trigger` once and saves the first `count` downloads it starts in any
 * tab of the handle or its frames, in start order, reporting each as a
 * `download` event whose `Blob` reads an independent copy for core's artifact
 * folder. One budget bounds the trigger, the start and end of every download,
 * and the copies; the trigger's own errors keep their classification.
 */
export async function collectDownloads(
  sink: DownloadSink,
  trigger: () => Promise<void>,
  count: number,
  call: EngineCall,
  api: 'context.waitForDownload' | 'context.waitForDownloads',
): Promise<Download[]> {
  if (typeof trigger !== 'function') throw new TestError('INVALID_ARGUMENT', `${api}() takes the function that starts the download`);
  const deadline = waitDeadline(call.timeoutMs);
  const waitMs = Math.round(deadline.remaining());
  const started: BrowserDownload[] = [];
  let allStarted!: () => void;
  const received = new Promise<void>((resolve) => {
    allStarted = resolve;
  });
  let triggerFailure: { cause: unknown } | undefined;
  let triggerMs: number | undefined;
  let closed = false;
  const timedOut = (): TestError =>
    new TestError(
      'ACTION_FAILED',
      triggerMs === undefined
        ? `${api} exceeded its timeout of ${waitMs}ms`
        : started.length < count
          ? `${count === 1 ? 'no download' : `${started.length} of ${count} downloads`} started within ${waitMs}ms; the trigger resolved after ${triggerMs}ms`
          : `${count === 1 ? 'the download' : `${count} downloads`} did not finish within ${waitMs}ms`,
    );
  const requireOpen = (): void => {
    if (closed || call.signal.aborted || deadline.expired()) throw timedOut();
  };
  const stop = sink.tracker.watch((download) => {
    if (closed || started.length === count) return;
    started.push(download);
    if (started.length === count) allStarted();
  });
  const aborted = new Promise<never>((_, reject) => {
    const fail = (): void => reject(timedOut());
    if (call.signal.aborted) fail();
    else call.signal.addEventListener('abort', fail, { once: true });
  });
  aborted.catch(() => undefined);
  try {
    const work = (async () => {
      requireOpen();
      const triggerStart = Date.now();
      try {
        await trigger();
      } catch (cause) {
        triggerFailure = { cause };
        throw cause;
      }
      triggerMs = Date.now() - triggerStart;
      await Promise.race([received, aborted]);
      const dir = await sink.tracker.makeWorkDir('e2e-bidi-download-');
      const files: Download[] = [];
      for (const [index, download] of started.entries()) {
        const saved = await Promise.race([download.finished, aborted]);
        requireOpen();
        const file = path.join(dir, `${String(index + 1)}-${sanitizeFilename(download.suggestedFilename)}`);
        await copyFile(saved, file);
        requireOpen();
        files.push({ path: file, absolutePath: file, suggestedFilename: download.suggestedFilename });
      }
      // Every file is opened before any is reported, and none once the wait gave up: a late one reports nothing into a later step.
      // The report reads a copy of its own, so a test that moves or deletes its file right away loses nothing.
      const copies = await sink.tracker.makeWorkDir('e2e-bidi-download-report-');
      const opened: Blob[] = [];
      for (const [index, { absolutePath, suggestedFilename }] of files.entries()) {
        requireOpen();
        const copy = path.join(copies, path.basename(absolutePath) || String(index + 1));
        await copyFile(absolutePath, copy);
        opened.push(await openAsBlob(copy, { type: mediaTypeOf(suggestedFilename) }));
      }
      requireOpen();
      for (const [index, { suggestedFilename }] of files.entries()) {
        sink.emit({ type: 'download', data: opened[index]!, suggestedFilename });
      }
      return files;
    })();
    // A trigger that rejects after cancellation won must not become an unhandled rejection.
    work.catch(() => undefined);
    return await withTimeout(
      Promise.race([work, aborted]),
      Math.max(1, deadline.remaining()),
      timedOut,
    );
  } catch (cause) {
    if (triggerFailure !== undefined) throw triggerFailure.cause;
    if (call.signal.aborted && isTimeoutReason(call.signal.reason)) throw timedOut();
    throw cause;
  } finally {
    closed = true;
    stop();
  }
}

/** A navigation the browser turned into a download, said as the web engine says it. */
export function downloadStarting(url: string, cause: unknown): EngineError {
  return new EngineError('ENGINE_FAILURE', `navigation to ${url} failed: Download is starting`, { retryable: false, cause });
}

/** `url` without its fragment, which a request never carries, so a navigation's URL and its download's compare. */
export function withoutFragment(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return url;
  }
}

/** Constrains a suggested filename to a safe path component: no separators, no leading dots. */
function sanitizeFilename(name: string): string {
  return name.replaceAll(/[^A-Za-z0-9._-]/g, '_').slice(0, 64).replace(/^\.+/, '') || 'download';
}
