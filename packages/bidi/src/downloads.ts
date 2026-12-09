/**
 * Downloads: the attempt's user context saves every file it downloads into
 * a private directory of the attempt's (`browser.setDownloadBehavior`), and
 * the browser reports each one as it starts and ends
 * (`browsingContext.downloadWillBegin`, `downloadEnd`). `waitForDownloads`
 * runs a trigger, takes the downloads it starts, and copies each finished
 * file into the attempt's artifacts as a `download` artifact, which the
 * harness rewrites when the session's secret ledger holds a value. The
 * directory goes with the attempt.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { copyFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Deadline, EngineError, TestError, withTimeout, type LeaseDownloads, type OperationContext } from '@e2e-dev/core/engine';
import { unsupported } from './errors.ts';
import type { BidiConnection } from './protocol/connection.ts';

/** The download events the tracker follows. */
export const DOWNLOAD_EVENTS: [string, ...string[]] = ['browsingContext.downloadWillBegin', 'browsingContext.downloadEnd'];

/** How long a navigation the browser aborted waits for the download it may have turned into. */
const DOWNLOAD_START_WAIT_MS = 1_000;
/** A navigation failure that a download can cause: Chromium's and Firefox's words for an aborted load. */
const ABORTED = /ERR_ABORTED|NS_BINDING_ABORTED|aborted/i;

/** One download the browser started for the attempt. */
export interface BrowserDownload {
  readonly id: string;
  /** The browsing context it started in, as the browser names it. */
  readonly context: string;
  readonly suggestedFilename: string;
  /** Resolves with the path of the finished file; rejects when the download was canceled or the attempt ended first. */
  readonly finished: Promise<string>;
}

/** A saved download as `waitForDownload` and `waitForDownloads` return it. */
export interface DownloadedFile {
  readonly path: string;
  readonly absolutePath: string;
  readonly suggestedFilename: string;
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
  readonly settle: (outcome: { readonly file: string } | { readonly failure: Error }) => void;
}

/**
 * The attempt's downloads. `belongs` says whether an event is the attempt's:
 * its user context when the event names one, else a context of its tabs.
 */
export class DownloadTracker {
  private dir: string | undefined;
  /** The folder on a leased browser's machine its downloads go to, when its provider serves them. */
  private remoteDir: string | undefined;
  /** Directories of ended attempts still to remove: the browser can write into one until its user context is gone. */
  private readonly ended = new Set<string>();
  private readonly pending = new Map<string, Pending>();
  private readonly watchers = new Set<(download: BrowserDownload) => void>();
  /** Why the browser cannot report downloads, once it refused the events: it holds for the browser. */
  private eventsRefusal: string | undefined;
  /** Why the attempt's user context cannot save downloads, once the browser refused the behavior: it holds for the attempt only. */
  private attemptRefusal: string | undefined;
  /** The downloads that started in each context, with when, the navigation the browser names for each, and the URL: a navigation there may have turned into one. */
  private readonly startedIn = new Map<string, { readonly at: number; readonly navigation: string | null; readonly url: string }[]>();

  constructor(private readonly belongs: (origin: Origin) => boolean) {}

  /** Follows the download events on `connection`; returns what stops following them. */
  follow(connection: BidiConnection): (() => void)[] {
    return [
      connection.on('browsingContext.downloadWillBegin', (info) => {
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
        this.pending.set(info.download, { download, settle });
        for (const watcher of this.watchers) watcher(download);
      }),
      connection.on('browsingContext.downloadEnd', (info) => {
        const entry = this.pending.get(info.download);
        if (entry === undefined) return;
        this.pending.delete(info.download);
        if (info.status === 'canceled') {
          entry.settle({ failure: new EngineError('ENGINE_FAILURE', `download failed: the browser canceled ${JSON.stringify(entry.download.suggestedFilename)}`, { retryable: false }) });
          return;
        }
        const folder = this.remoteDir ?? this.dir;
        const file = info.filepath ?? (folder === undefined ? undefined : path.join(folder, entry.download.suggestedFilename));
        if (file === undefined) entry.settle({ failure: new EngineError('ENGINE_FAILURE', 'download failed: the browser named no file it saved', { retryable: false }) });
        else entry.settle({ file });
      }),
    ];
  }

  /** The browser refused the download events: no download can be waited for. */
  refuseEvents(cause: unknown): void {
    this.eventsRefusal ??= `the browser reports no downloads over WebDriver BiDi (${cause instanceof Error ? cause.message : String(cause)})`;
  }

  /**
   * Has `userContext` save its downloads into the attempt's directory, made
   * on the first call of the attempt. A browser that refuses leaves
   * downloads unsupported for this attempt, and the attempt goes on.
   */
  async allow(connection: BidiConnection, userContext: string, remote?: LeaseDownloads): Promise<void> {
    // A leased browser saves on its own machine, into the folder its provider reads from; it is never removed here.
    let destinationFolder: string;
    if (remote !== undefined) destinationFolder = this.remoteDir = remote.dir;
    else destinationFolder = this.dir ??= mkdtempSync(path.join(os.tmpdir(), 'e2e-bidi-downloads-'));
    try {
      await connection.send('browser.setDownloadBehavior', { downloadBehavior: { type: 'allowed', destinationFolder }, userContexts: [userContext] });
    } catch (cause) {
      this.attemptRefusal ??= `the browser cannot save downloads for the attempt (${cause instanceof Error ? cause.message : String(cause)})`;
    }
  }

  /**
   * Whether `file` is in the folder `allow` named to the browser, links
   * resolved; false when either path cannot be resolved. An attached browser
   * names the path it saved to, and only that folder is the attempt's to
   * copy from: a path elsewhere would put an unrelated file of the runner's
   * machine into the attempt's artifacts.
   */
  async holds(file: string): Promise<boolean> {
    if (this.dir === undefined) return false;
    try {
      const relative = path.relative(await realpath(this.dir), await realpath(file));
      return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    } catch {
      return false;
    }
  }

  /** Calls `watcher` for every download that starts from now on, until what it returns is called. */
  watch(watcher: (download: BrowserDownload) => void): () => void {
    const refusal = this.eventsRefusal ?? this.attemptRefusal;
    if (refusal !== undefined) throw unsupported(`browser.waitForDownload: ${refusal}`);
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
   * Ends the attempt's downloads: those in flight fail, and the next attempt
   * asks the browser again. The directory goes with what it holds at the
   * next `sweep`, once the surface removed the user context that saves into it.
   */
  clear(): void {
    this.attemptRefusal = undefined;
    for (const { settle } of this.pending.values()) settle({ failure: new EngineError('ENGINE_FAILURE', 'download failed: the attempt ended first', { retryable: false }) });
    this.pending.clear();
    this.watchers.clear();
    this.startedIn.clear();
    if (this.dir !== undefined) this.ended.add(this.dir);
    this.dir = undefined;
    this.remoteDir = undefined;
  }

  /**
   * Removes the directories of ended attempts. One a browser still writes
   * into (its user context outlived the teardown) stays for the next sweep
   * rather than fail the teardown.
   */
  sweep(): void {
    for (const dir of this.ended) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        this.ended.delete(dir);
      } catch {
        // Asked again at the next attempt's end, and at dispose.
      }
    }
  }
}

/** What `collectDownloads` needs of the attempt. */
export interface DownloadSink {
  readonly tracker: DownloadTracker;
  /** A fresh artifact path under `folder`, named after `label`. */
  artifactPath(folder: string, label: string): { readonly relative: string; readonly absolute: string };
  /** Attaches a saved file as a `download` artifact. */
  attach(relative: string): void;
  /** A leased browser's downloads, read through its provider: the file is on the browser's machine, not the runner's. */
  readonly remote?: LeaseDownloads | undefined;
  /** Whether the browser was attached rather than launched (`connect`, or a provider): it may save on a machine the runner cannot read. */
  readonly attachedBrowser: boolean;
}

/**
 * Runs `trigger` once and saves the first `count` downloads it starts in any
 * tab of the attempt or its frames, in start order, each attached as a
 * `download` artifact, as the web engine waits on every page of its context.
 * One budget bounds the trigger, the start and end of every download, and
 * the copies; the trigger's own errors keep their classification.
 */
export async function collectDownloads(
  sink: DownloadSink,
  trigger: () => Promise<void>,
  count: number,
  operation: OperationContext,
  api: 'browser.waitForDownload' | 'browser.waitForDownloads',
): Promise<DownloadedFile[]> {
  if (typeof trigger !== 'function') throw new TestError('INVALID_ARGUMENT', `${api}() takes the function that starts the download`);
  const waitMs = operation.timeoutMs;
  const deadline = new Deadline(waitMs);
  const started: BrowserDownload[] = [];
  let allStarted!: () => void;
  const received = new Promise<void>((resolve) => {
    allStarted = resolve;
  });
  let triggerMs: number | undefined;
  let closed = false;
  // Ends with the call: the operation's signal outlives it, and a provider read still running then has nothing to give.
  const ended = new AbortController();
  const timedOut = (): TestError =>
    new TestError(
      'ACTION_FAILED',
      triggerMs === undefined
        ? `${api} exceeded its timeout of ${waitMs}ms`
        : started.length < count
          ? `${count === 1 ? 'no download' : `${started.length} of ${count} downloads`} started within ${waitMs}ms; the trigger resolved after ${triggerMs}ms`
          : `${count === 1 ? 'the download' : `${count} downloads`} did not finish within ${waitMs}ms`,
    );
  const stop = sink.tracker.watch((download) => {
    if (closed || started.length === count) return;
    started.push(download);
    if (started.length === count) allStarted();
  });
  const aborted = new Promise<never>((_, reject) => {
    const fail = (): void => reject(timedOut());
    if (operation.signal.aborted) fail();
    else operation.signal.addEventListener('abort', fail, { once: true });
  });
  aborted.catch(() => undefined);
  try {
    return await withTimeout(
      (async () => {
        const triggerStart = Date.now();
        await trigger();
        triggerMs = Date.now() - triggerStart;
        await Promise.race([received, aborted]);
        const files: DownloadedFile[] = [];
        for (const download of started) {
          const saved = await Promise.race([download.finished, aborted]);
          if (closed) throw timedOut();
          const { relative, absolute } = sink.artifactPath('downloads', download.suggestedFilename);
          if (sink.remote === undefined) {
            if (sink.attachedBrowser && existsSync(saved) && !(await sink.tracker.holds(saved))) {
              throw unsupported(`${api}: the browser named a file outside the attempt's download folder for ${JSON.stringify(download.suggestedFilename)}, which the runner does not copy`);
            }
            await copyFile(saved, absolute).catch((cause: unknown) => {
              if (sink.attachedBrowser && cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') {
                throw unsupported(`${api}: the browser saved ${JSON.stringify(download.suggestedFilename)} on its own machine, where the runner cannot read it; attach to a browser on this machine, or use a browser provider that serves downloads`);
              }
              throw cause;
            });
          } else {
            const bytes = await sink.remote.read(saved, AbortSignal.any([operation.signal, ended.signal]), download.suggestedFilename);
            // A read that finished after the call failed writes nothing into the attempt's folder.
            if (closed) throw timedOut();
            await writeFile(absolute, bytes);
          }
          // Late work attaches nothing once the call has failed.
          if (closed) throw timedOut();
          sink.attach(relative);
          files.push({ path: relative, absolutePath: absolute, suggestedFilename: download.suggestedFilename });
        }
        return files;
      })(),
      Math.max(1, deadline.remaining()),
      timedOut,
    );
  } finally {
    closed = true;
    ended.abort();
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

/** A download's artifact name: its number in the attempt and its suggested name, kept to letters, digits, dots, dashes, and underscores so it cannot become a path. */
export function downloadName(counter: number, suggestedFilename: string): string {
  const safe = suggestedFilename.replaceAll(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'download';
  return `${String(counter).padStart(3, '0')}-${safe}`;
}
