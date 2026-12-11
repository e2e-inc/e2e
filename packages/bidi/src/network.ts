/**
 * One handle's network, as WebDriver BiDi's `network` module tells it: every
 * request the handle's tabs and their frames send, the responses they get,
 * and the failures. It reports failed requests and error responses as
 * `network` engine events, answers `waitForRequest` and `waitForResponse`,
 * counts what is still in flight for `networkidle`, holds the requests a
 * test route intercepts until the route decides, and takes the handle
 * offline.
 */

import { Deadline, EngineError, InfrastructureError, sleep, TestError, withTimeout, type EngineEvent } from '@e2e-dev/core/engine';
import type { Network } from 'webdriver-bidi-protocol';
import { cdpSend } from './cdp.ts';
import { cookieMatchesUrl } from './cookies.ts';
import { invalidState, unsupported } from './errors.ts';
import { BidiError, type BidiConnection, type BidiEventParams } from './protocol/connection.ts';
import type { Tab } from './tab.ts';

/** The network events one connection subscribes to for network tracking and routing. */
export const NETWORK_EVENTS: readonly [string, ...string[]] = [
  'network.beforeRequestSent',
  'network.responseStarted',
  'network.responseCompleted',
  'network.fetchError',
];

/** How long the network must stay quiet for `networkidle`, as Playwright counts it. */
const IDLE_MS = 500;
/** The largest body the data collector keeps, request or response. */
const MAX_COLLECTED_BYTES = 50 * 1024 * 1024;
/**
 * How long a request body read may take. Chromium never answers one for a
 * navigation POST it holds at an intercept (puppeteer#15607), so the read
 * gives up and the request goes on without its body.
 */
const REQUEST_BODY_READ_MS = 2_000;
/** Why a redirect's body cannot be read, in Playwright's words: the browser keeps only the last hop's. */
const REDIRECT_BODY = 'Response body is unavailable for redirect responses';

type RequestData = BidiEventParams<'network.beforeRequestSent'>['request'];
type ResponseData = BidiEventParams<'network.responseStarted'>['response'];
type Header = RequestData['headers'][number];

/** What the network needs of the surface it serves. */
export interface NetworkHost {
  /** The live protocol connection; throws when the browser is gone. */
  connection(): BidiConnection;
  /** The handle's tab a browsing context belongs to, its own or a frame's. */
  tabOf(context: string): Tab | undefined;
  /** The handle's user context, while open. */
  userContext(): string | undefined;
  /** The browser the engine launched. */
  browserName(): string;
  /** Emits a `network` or `error` engine event for this handle; never throws. */
  emit(event: Extract<EngineEvent, { type: 'network' | 'error' }>): void;
  /**
   * The configured `headers` a request to `url` carries, when the app's
   * credentials cover its origin: a request a route holds is continued with
   * them, since the credential intercept leaves a request another one holds.
   */
  configuredHeadersFor?(url: string): Readonly<Record<string, string>> | undefined;
  /**
   * The headers `route.fetch()` sends to `url` in place of the request's
   * (`sent`): the configured ones and the basic-auth credentials, which the
   * runner's fetch cannot get by answering a challenge.
   */
  fetchHeadersFor?(url: string, sent: Readonly<Record<string, string>>): Readonly<Record<string, string>> | undefined;
  /**
   * Whether an intercept leaves a request it holds beside this module's for
   * this module to decide: the credentials', which answer only the requests
   * no other intercept holds.
   */
  sharedIntercept?(id: string): boolean;
  /**
   * Bypasses the browser's HTTP cache while the handle routes requests, or
   * gives that up: a response from the cache would skip the routes.
   */
  bypassCache?(bypass: boolean): Promise<void>;
  /** Called once a route intercept is removed, so a worker sharing one browser still recognizes late events for it. */
  onInterceptRemoved?(id: string): void;
  /** Called when a `network.addIntercept` starts; the returned callback runs once the intercept is recorded or failed so a worker can replay buffered blocked events. */
  onInterceptPending?(): () => void;
  /** Called when a top-level document navigation request fails at the network layer (excluding cancellations without a route abort). */
  onNavigationFetchError?(tab: Tab, navigation: string, errorText: string): void;
}

/** One request a page of the handle sent, as the browser reported it before it went out. */
export interface RequestRecord {
  /** The browser's request id; a redirect keeps it. */
  readonly id: string;
  readonly tab: Tab;
  /** The browsing context that sent it: the tab's, or one of its frames'. */
  readonly context: string;
  /** Whether it loads a document of `context`. */
  readonly navigation: boolean;
  /** Which hop of a redirect chain this is: 0 for the request the page made. */
  readonly redirectCount: number;
  readonly url: string;
  readonly method: string;
  /** Request headers, lower-cased names; the cookies the browser adds are folded in as `cookie`. */
  readonly headers: Readonly<Record<string, string>>;
  /** The headers as the browser listed them, for a continue that keeps them. */
  readonly rawHeaders: readonly Header[];
  /** Whether the request carries a body. */
  readonly hasBody: boolean;
  /** The body as Chromium puts it on the event, when it is short enough to. */
  readonly inlinePostData: string | undefined;
  /** The order the request started in, for an idle wait that ignores what an earlier document left running. */
  readonly sequence: number;
}

/** One response a request got, as its headers arrived. */
export interface ResponseRecord {
  readonly request: RequestRecord;
  readonly url: string;
  readonly status: number;
  readonly statusText: string;
  /** Response headers, lower-cased names, several values of one name joined. */
  readonly headers: Readonly<Record<string, string>>;
  /** Resolves with the response's body bytes, or rejects with what kept the browser from reading it. */
  body(): Promise<Buffer>;
}

/** A request held at the intercept: what a route reads, and the decisions the browser takes for it. */
export interface InterceptedRequest {
  readonly record: RequestRecord;
  /** The request body as text, when it has one the browser could read. */
  readonly postData: string | undefined;
  /** The request body's bytes as the page sent them, read when first asked for; undefined when `postData` is. */
  body(): Promise<Buffer | undefined>;
}

/** A request body the browser gave: its text, and its bytes when the browser gave bytes rather than text. */
interface RequestBody {
  readonly text: string;
  readonly bytes: Buffer | undefined;
}

/** What decides a request held at the intercept: the routes, newest first. */
export type InterceptDispatcher = (request: InterceptedRequest) => Promise<void>;

/** What a continue changed of a request's headers: the ones it set to another value, and the ones it dropped. */
interface HeaderChange {
  readonly set: readonly Header[];
  readonly dropped: ReadonlySet<string>;
}

/** A request the network watches until it ends, for an idle wait. */
interface InFlight {
  readonly record: RequestRecord;
  ended: boolean;
}

/** One running `waitForIdle` call: notified on flight changes, and rejected if its tab or handle closes. */
interface IdleWait {
  readonly tab: Tab;
  onFlight(flight: InFlight): void;
  fail(cause: Error): void;
}

/** How one hop of a request ended: the response it completed with, or why it failed. */
type HopEnd = { readonly response: ResponseData } | { readonly failure: string };

/**
 * One hop's response from its headers until it ends. The network lets go
 * of it then; a response record handed out keeps it, and with it the body a
 * route fulfilled the hop with, for its own `body()`.
 */
interface Hop {
  readonly done: Promise<HopEnd>;
  finish(end: HopEnd): void;
  /** The body a route fulfilled the hop with, which the browser may not keep. */
  readonly provided: Buffer | undefined;
}

export class BidiNetwork {
  private sequence = 0;
  private readonly inFlight = new Map<string, InFlight>();
  /** The idle waits running, each told when a request starts or ends or when its tab closes. */
  private readonly idleWaits = new Set<IdleWait>();
  /** The hops whose response started and has not ended, by `hopKey`: a redirect keeps the request id, so the id alone names the last hop only. */
  private readonly hops = new Map<string, Hop>();
  private readonly requestListeners = new Set<(record: RequestRecord) => void>();
  private readonly responseListeners = new Set<(response: ResponseRecord) => void>();
  /** Bodies a route fulfilled a request with until its response starts or the hop ends: by `hopKey`. */
  private readonly provided = new Map<string, Buffer>();
  private intercept: string | undefined;
  /**
   * Intercepts this module removed during the handle's life. Removing one does
   * not resume the requests it blocked, and the browser may report one it
   * blocked after the removal was sent: such a request is still this
   * module's to continue.
   */
  private readonly removed = new Set<string>();
  /** Intercepts whose removal failed and must be retried on cleanup without reactivating removed routes. */
  private readonly unremovedIntercepts = new Set<string>();
  private intercepting: Promise<{ readonly intercept: string; readonly staleRemoval?: Promise<void> }> | undefined;
  /** Concurrent `startIntercepting` calls currently in flight. */
  private interceptStarters = 0;
  /** Whether this handle currently holds the worker's cache bypass for routing. */
  private cacheHeld = false;
  /**
   * Blocked requests that came while `intercepting` was pending, naming an
   * intercept this module does not know: chromium-bidi installs the new
   * intercept before it answers with its id, so a request can stop at it
   * first. They are judged once the id is known.
   */
  private early: BidiEventParams<'network.beforeRequestSent'>[] = [];
  private collector: string | undefined;
  private collecting: Promise<string | undefined> | undefined;
  private offline = false;
  private dispatcher: InterceptDispatcher | undefined;
  /** Failures of route handlers no step awaited, the first of which fails the next step or `flush`. */
  private readonly failures: Error[] = [];
  /** Bumped on `detach`, so a failure reported for an ended handle is dropped. */
  private attempts = 0;
  /** Bumped when `flush` abandons stalled route handlers or `detach` runs, dropping late failures from those handlers. */
  private handlerGeneration = 0;
  /** Route handlers still running, which `flush` waits for. */
  private readonly running = new Set<Promise<unknown>>();
  /** What a route's continue changed of a request's headers, by request id, for each redirect hop to change the same way. */
  private readonly headerChanges = new Map<string, HeaderChange>();
  /** The URL and headers of each request held now, by id, for the configured headers a continue adds. */
  private readonly held = new Map<string, { readonly url: string; readonly headers: readonly Header[] }>();
  /** URLs of navigation requests a route aborted, by tab, for the step whose navigation failed for it. */
  private readonly routeAborts = new WeakMap<Tab, string>();
  /** The sequence of the newest request for each tab's own document (its first hop), for an idle wait that counts that document's requests. */
  private readonly documents = new WeakMap<Tab, number>();
  /** When the last request of each tab's current document ended, and that request's sequence: the quiet the document already had. */
  private readonly lastEnded = new WeakMap<Tab, { readonly sequence: number; readonly at: number }>();

  constructor(private readonly host: NetworkHost) {}

  /** Subscribes to the network events on one standalone connection and routes them; returns what stops listening. */
  async follow(connection: BidiConnection): Promise<(() => void)[]> {
    await connection.send('session.subscribe', { events: [...NETWORK_EVENTS] });
    return [
      connection.on('network.beforeRequestSent', (event) => this.requestSent(event)),
      connection.on('network.responseStarted', (event) => this.handleResponseStarted(event)),
      connection.on('network.responseCompleted', (event) => this.handleResponseCompleted(event)),
      connection.on('network.fetchError', (event) => this.handleFetchError(event)),
      connection.on('browsingContext.contextDestroyed', (event) => this.handleContextDestroyed(event.context)),
    ];
  }

  /** Whether `id` is this handle's active or previously removed route intercept. */
  ownsIntercept(id: string): boolean {
    return this.isOwnIntercept(id);
  }

  /** Starts a user context: offline again when the handle took the browser offline before a context replaced its own. */
  async attach(userContext: string): Promise<void> {
    if (this.offline) await this.applyOffline(userContext, true);
  }

  /** Ends the handle's network: its routes, waits, and offline state go, and the intercept and collector with them. */
  async detach(): Promise<void> {
    this.offline = false;
    this.dispatcher = undefined;
    this.requestListeners.clear();
    for (const wait of Array.from(this.idleWaits)) wait.fail(invalidState('the browser context has closed'));
    this.idleWaits.clear();
    this.responseListeners.clear();
    this.inFlight.clear();
    for (const hop of this.hops.values()) hop.finish({ failure: 'the handle closed' });
    this.hops.clear();
    this.provided.clear();
    this.headerChanges.clear();
    this.held.clear();
    this.removed.clear();
    this.failures.length = 0;
    this.attempts += 1;
    this.handlerGeneration += 1;
    this.running.clear();
    const intercept = this.intercept;
    const collector = this.collector;
    const toRemove = new Set<string>(this.unremovedIntercepts);
    if (intercept !== undefined) toRemove.add(intercept);
    this.unremovedIntercepts.clear();
    this.intercept = undefined;
    this.intercepting = undefined;
    this.cacheHeld = false;
    this.early = [];
    this.collector = undefined;
    this.collecting = undefined;
    for (const id of toRemove) this.host.onInterceptRemoved?.(id);
    let connection: BidiConnection;
    try {
      connection = this.host.connection();
    } catch {
      // A browser that is gone has no intercept to remove, but the routes' hold on the cache is the worker's, and the next browser would start under it.
      await this.host.bypassCache?.(false).catch(() => undefined);
      return;
    }
    for (const id of toRemove) await connection.send('network.removeIntercept', { intercept: id }).catch(() => undefined);
    if (collector !== undefined) await connection.send('network.removeDataCollector', { collector }).catch(() => undefined);
    await this.host.bypassCache?.(false).catch(() => undefined);
  }

  // --- what the fixture asks ---

  /** Starts holding every request at the intercept for `dispatch`, until `stopIntercepting`, with the browser's cache bypassed. */
  async startIntercepting(dispatch: InterceptDispatcher): Promise<void> {
    const attempt = this.attempts;
    this.dispatcher = dispatch;
    this.interceptStarters += 1;
    let acquiredCache = false;
    try {
      await this.ensureCollector();
      if (this.intercept !== undefined || attempt !== this.attempts || this.dispatcher === undefined) return;
      this.cacheHeld = true;
      acquiredCache = true;
      await this.host.bypassCache?.(true);
      // The handle closed or its last route went while the cache answered: an intercept added now would linger.
      if (this.intercept !== undefined || attempt !== this.attempts || this.dispatcher === undefined) {
        if (attempt === this.attempts && this.dispatcher === undefined && this.intercept === undefined && this.intercepting === undefined && this.interceptStarters === 1) {
          await this.releaseCacheHold().catch(() => undefined);
        }
        return;
      }
      if (this.intercepting === undefined) {
        const connection = this.host.connection();
        const settled = this.host.onInterceptPending?.();
        const pending = connection
          .send('network.addIntercept', { phases: ['beforeRequestSent'] })
          .then(({ intercept }) => {
            if (attempt === this.attempts) {
              this.intercept = intercept;
              return { intercept };
            }
            // Record the stale intercept before `settled` replays buffered requests so the worker recognizes it.
            this.host.onInterceptRemoved?.(intercept);
            return { intercept, staleRemoval: this.removeStale((conn) => conn.send('network.removeIntercept', { intercept })) };
          })
          .finally(() => {
            if (attempt === this.attempts && this.intercepting === pending) {
              this.intercepting = undefined;
              const early = this.early;
              this.early = [];
              for (const event of early) this.requestSent(event);
            }
            settled?.();
          });
        this.intercepting = pending;
      }
      const { intercept, staleRemoval } = await this.intercepting;
      if (staleRemoval !== undefined) {
        await staleRemoval;
      } else if (attempt === this.attempts && this.dispatcher === undefined && this.intercept === intercept) {
        // The last route went (`unrouteAll` or registration cancellation) while the browser added the intercept, and found none to remove: it goes now, so requests go out without a stop and the cache answers again.
        await this.stopIntercepting();
      }
    } catch (cause) {
      if (acquiredCache && attempt === this.attempts && this.intercept === undefined && this.intercepting === undefined && this.interceptStarters === 1) {
        this.dispatcher = undefined;
        await this.releaseCacheHold().catch(() => undefined);
      }
      throw cause;
    } finally {
      this.interceptStarters -= 1;
    }
  }

  /** Lets requests go out again without a stop at the intercept. */
  async stopIntercepting(): Promise<void> {
    const intercept = this.intercept;
    this.intercept = undefined;
    this.dispatcher = undefined;
    if (intercept !== undefined) {
      this.removed.add(intercept);
      this.unremovedIntercepts.add(intercept);
      this.host.onInterceptRemoved?.(intercept);
    }
    await this.flushUnremovedIntercepts();
    // A route added while the browser removed the intercept started its own, under the same cache hold: it is that route's to release.
    if (this.dispatcher === undefined && this.intercept === undefined && this.intercepting === undefined) {
      await this.releaseCacheHold();
    }
  }

  private async flushUnremovedIntercepts(): Promise<void> {
    if (this.unremovedIntercepts.size === 0) return;
    let firstError: unknown;
    for (const intercept of Array.from(this.unremovedIntercepts)) {
      try {
        await this.host.connection().send('network.removeIntercept', { intercept });
        this.unremovedIntercepts.delete(intercept);
      } catch (cause) {
        if (cause instanceof BidiError && cause.error === 'no such intercept') {
          this.unremovedIntercepts.delete(intercept);
        } else if (firstError === undefined) {
          firstError = cause;
        }
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  private async releaseCacheHold(): Promise<void> {
    if (!this.cacheHeld) return;
    await this.host.bypassCache?.(false);
    if (this.dispatcher === undefined && this.intercept === undefined && this.intercepting === undefined) {
      this.cacheHeld = false;
    }
  }

  /** Calls `listener` with every request a page of the handle sends, until the returned function is called. */
  onRequest(listener: (record: RequestRecord) => void): () => void {
    this.requestListeners.add(listener);
    return () => this.requestListeners.delete(listener);
  }

  /** Calls `listener` with every response a page of the handle gets, until the returned function is called. */
  onResponse(listener: (response: ResponseRecord) => void): () => void {
    this.responseListeners.add(listener);
    return () => this.responseListeners.delete(listener);
  }

  /**
   * Starts collecting request and response bodies, so a response a wait
   * returns can be read and an intercepted request's body is there. Bodies
   * of requests that started before are not kept. A browser without data
   * collection leaves bodies unread, not the wait failing.
   */
  async ensureCollector(): Promise<void> {
    if (this.collector !== undefined) return;
    const userContext = this.host.userContext();
    if (userContext === undefined) return;
    const attempt = this.attempts;
    const collecting = (this.collecting ??= this.addCollector());
    let collector: string | undefined;
    try {
      collector = await collecting;
    } catch (cause) {
      if (this.collecting === collecting) this.collecting = undefined;
      throw cause;
    }
    if (attempt === this.attempts) this.collector = collector;
    // The handle closed before the browser answered, so its detach removed no collector: this one goes now, or it would keep bodies for the rest of the browser's life.
    else if (collector !== undefined) await this.removeStale((connection) => connection.send('network.removeDataCollector', { collector }));
  }

  /** Removes an intercept or data collector added for a handle that closed before the browser answered; a browser that is gone took it along. */
  private async removeStale(remove: (connection: BidiConnection) => Promise<unknown>): Promise<void> {
    try {
      await remove(this.host.connection());
    } catch {
      // The browser is gone or already dropped it with the user context.
    }
  }

  private async addCollector(): Promise<string | undefined> {
    const connection = this.host.connection();
    const userContext = this.host.userContext();
    if (userContext === undefined) return undefined;
    for (const dataTypes of [['request', 'response'], ['response']] as const) {
      try {
        const { collector } = await connection.send('network.addDataCollector', {
          dataTypes: [...dataTypes] as ['response'],
          maxEncodedDataSize: MAX_COLLECTED_BYTES,
          userContexts: [userContext],
        });
        return collector;
      } catch {
        // A browser that collects no request bodies may still collect responses.
      }
    }
    return undefined;
  }

  /** `context.setNetwork`: the handle's user context offline or back online, its tabs and the ones it opens after. */
  async setOffline(offline: boolean): Promise<void> {
    const userContext = this.host.userContext();
    if (userContext === undefined) throw new EngineError('INVALID_STATE', 'the browser context has closed', { retryable: false });
    await this.applyOffline(userContext, offline);
    this.offline = offline;
  }

  private async applyOffline(userContext: string, offline: boolean): Promise<void> {
    try {
      await this.host.connection().send('emulation.setNetworkConditions', { networkConditions: offline ? { type: 'offline' } : null, userContexts: [userContext] });
    } catch (cause) {
      if (cause instanceof BidiError && (cause.error === 'unknown command' || cause.error === 'unsupported operation')) {
        throw unsupported(`context.setNetwork needs emulation.setNetworkConditions, which this ${this.host.browserName()} build does not support`);
      }
      throw cause;
    }
  }

  /** The `cookie` header the handle's cookie store holds for `url` now, or undefined when it holds none for it. */
  async cookieHeader(url: string): Promise<string | undefined> {
    const userContext = this.host.userContext();
    if (userContext === undefined) return undefined;
    const { cookies } = await this.host.connection().send('storage.getCookies', { partition: { type: 'storageKey', userContext } });
    const sent = cookies.filter((cookie) => cookieMatchesUrl(cookie, url));
    return sent.length === 0 ? undefined : sent.map((cookie) => `${cookie.name}=${bytesText(cookie.value)}`).join('; ');
  }

  /**
   * A request's body as text: the event's on Chromium, the collector's copy
   * on Firefox, read within the body read's time; undefined without one.
   */
  async postData(record: RequestRecord): Promise<string | undefined> {
    return record.hasBody ? (await this.requestBody(record))?.text : undefined;
  }

  /** The headers `route.fetch()` sends for `record` in place of its own: the configured ones and the basic-auth credentials. */
  fetchHeadersFor(record: RequestRecord): Readonly<Record<string, string>> | undefined {
    return this.host.fetchHeadersFor?.(record.url, record.headers);
  }

  /** Records that a route aborts a request, so a navigation that fails for it says so. */
  noteRouteAbort(record: RequestRecord): void {
    if (record.navigation && record.context === record.tab.context) this.routeAborts.set(record.tab, record.url);
  }

  /** Whether a route aborted the current document navigation on `tab`. */
  wasRouteAborted(tab: Tab): boolean {
    return this.routeAborts.has(tab);
  }

  /**
   * Runs one navigation of `tab` the test asked for. When it fails after a
   * test route aborted its document request, or while the test holds the
   * browser offline, it failed because of what the test did: an action
   * failure, not an engine fault.
   */
  async navigating<T>(tab: Tab, work: () => Promise<T>): Promise<T> {
    this.routeAborts.delete(tab);
    try {
      return await work();
    } catch (cause) {
      const aborted = this.routeAborts.get(tab);
      const reason = aborted !== undefined ? `a route aborted the request for ${aborted}` : this.offline ? "the browser is offline (context.setNetwork('offline'))" : undefined;
      if (reason === undefined || (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT')) throw cause;
      // A handler that failed aborted the request: its own error says why, the browser's only that it was aborted.
      if (aborted !== undefined) this.failOnLatched();
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new TestError('ACTION_FAILED', `navigation failed: ${reason}: ${message.split('\n')[0]}`, { cause });
    } finally {
      this.routeAborts.delete(tab);
    }
  }

  /** A mark of now: an idle wait from it ignores the requests that started before. */
  mark(): number {
    return this.sequence;
  }

  /**
   * The mark an idle wait after a navigation of `tab` that started at
   * `since` counts from: just before the request for the tab's document
   * now, so the document's requests count, its own pending ones too, and a
   * document it replaced is left out. A navigation that kept the document
   * (to a fragment) sent no such request, so the requests the document
   * started before it still count. Without a document request seen, `since`.
   */
  documentMark(tab: Tab, since: number): number {
    const document = this.documents.get(tab);
    return document === undefined ? since : document - 1;
  }

  /**
   * Waits until no request of `tab` that started after `since` has been in
   * flight for 500ms, Playwright's `networkidle`. A request that ends
   * because its frame went away ends here too; an event stream counts as
   * ended once its headers arrived.
   *
   * As in Playwright, the quiet is a 500ms timer started when the last
   * request ended, in the event that says so, not a clock a poll reads: a
   * test that starts its own 500ms timer before it lets the last request end
   * sees that timer fire first. A wait that starts with none open counts the
   * quiet since the last counted request ended (a document a fragment
   * navigation kept may have been idle for a while), else starts the timer
   * then.
   */
  async waitForIdle(tab: Tab, since: number, deadline: Deadline, signal: AbortSignal, api: string): Promise<void> {
    if (tab.closed) throw invalidState(`the tab closed while waiting for the network to go idle in ${api}`);
    const counted = (flight: InFlight): boolean => flight.record.tab === tab && flight.record.sequence > since;
    const open = new Map<string, InFlight>();
    for (const [id, flight] of this.inFlight) {
      if (!flight.ended && counted(flight)) open.set(id, flight);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { promise: idle, resolve: quiet, reject: failIdle } = Promise.withResolvers<void>();
    const restart = (quietFor = 0): void => {
      clearTimeout(timer);
      timer = open.size === 0 ? setTimeout(quiet, Math.max(0, IDLE_MS - quietFor)) : undefined;
    };
    const wait: IdleWait = {
      tab,
      onFlight: (flight) => {
        if (!counted(flight)) return;
        if (flight.ended) {
          if (open.get(flight.record.id) === flight) open.delete(flight.record.id);
        } else {
          open.set(flight.record.id, flight);
        }
        restart();
      },
      fail: (cause) => {
        clearTimeout(timer);
        failIdle(cause);
      },
    };
    this.idleWaits.add(wait);
    const stop = new AbortController();
    try {
      const ended = this.lastEnded.get(tab);
      restart(ended !== undefined && ended.sequence > since ? Date.now() - ended.at : 0);
      const outOfTime = sleep(deadline.remaining(), AbortSignal.any([signal, stop.signal])).then(() => {
        const urls: string[] = [];
        for (const flight of open.values()) {
          urls.push(flight.record.url);
          if (urls.length === 3) break;
        }
        throw new EngineError(
          'OPERATION_TIMEOUT',
          `timed out in ${api} waiting for the network to go idle: ${open.size === 0 ? 'requests kept starting' : `${String(open.size)} request${open.size === 1 ? '' : 's'} still open (${urls.join(', ')})`}`,
          { retryable: false },
        );
      });
      // The race's loser settles unwatched: the deadline's sleep rejects once it is stopped.
      outOfTime.catch(() => undefined);
      idle.catch(() => undefined);
      await Promise.race([idle, outOfTime]);
    } finally {
      clearTimeout(timer);
      this.idleWaits.delete(wait);
      stop.abort();
    }
  }

  // --- what a route handler failed with ---

  /** Tracks a route handler still running, so `flush` waits for it. */
  track(work: Promise<unknown>): void {
    const settled = work.catch(() => undefined);
    this.running.add(settled);
    void settled.then(() => this.running.delete(settled));
  }

  /**
   * Where the current handle's work reports a failure no step awaited, for
   * the handle's next step or `flush` to report. A failure reported once the
   * handle closed is dropped: a handler that outlived the cleanup budget
   * must not fail another handle.
   */
  latchForAttempt(): (failure: Error) => void {
    const attempt = this.attempts;
    const generation = this.handlerGeneration;
    return (failure) => {
      if (attempt === this.attempts && generation === this.handlerGeneration) this.failures.push(failure);
    };
  }

  /** Throws the first failure a route handler latched, once. */
  failOnLatched(): void {
    const failure = this.failures.shift();
    if (failure !== undefined) {
      this.failures.length = 0;
      throw failure;
    }
  }

  /** Reports any latched route handler failures no step took as `error` events. */
  report(): void {
    for (const error of this.failures.splice(0)) this.host.emit({ type: 'error', error });
  }

  /**
   * Waits, within `ms` (and `signal`), for the route handlers running when
   * called. A handler that outlives the cleanup budget fails closed: if no
   * failure is already latched, `CLEANUP_TIMEOUT` is latched for `report()`,
   * and anything those abandoned handlers throw afterwards is dropped.
   */
  async settled(ms: number, signal?: AbortSignal): Promise<void> {
    if (this.running.size === 0) return;
    const waited = [...this.running];
    const all = Promise.all(waited);
    const { promise: done, resolve } = Promise.withResolvers<'done' | 'timeout'>();
    const timer = setTimeout(() => resolve('timeout'), Math.max(1, ms));
    const onAbort = (): void => resolve('timeout');
    if (signal?.aborted) {
      resolve('timeout');
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
      void all.then(() => resolve('done'));
    }
    const outcome = await done;
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (outcome === 'done') return;
    if (!waited.some((work) => this.running.has(work))) return;
    this.running.clear();
    if (this.failures.length === 0) {
      this.failures.push(new InfrastructureError('CLEANUP_TIMEOUT', 'a route handler was still running when the cleanup budget ended; anything it throws now is dropped'));
    }
    this.handlerGeneration += 1;
  }

  // --- protocol decisions for a held request ---

  /**
   * Sends a held request on, unchanged or with overrides. New headers for a
   * request whose `original` headers are given are remembered, and every
   * redirect hop of it changes the same headers the same way, as the request
   * the page made would have: the browser builds a hop from the headers it
   * had, not the ones a route sent.
   */
  async continueRequest(id: string, overrides: { url?: string; method?: string; headers?: Header[]; body?: string } = {}, original?: readonly Header[]): Promise<void> {
    if (overrides.headers !== undefined && original !== undefined) this.headerChanges.set(id, headerChange(original, overrides.headers));
    const held = this.held.get(id);
    this.held.delete(id);
    // Added after the change is remembered: a redirect hop to another origin must not carry them.
    const added = held === undefined ? undefined : this.host.configuredHeadersFor?.(overrides.url ?? held.url);
    const headers = added === undefined || held === undefined ? overrides.headers : withHeaders(overrides.headers ?? held.headers, added);
    await this.decide(() =>
      this.host.connection().send('network.continueRequest', {
        request: id,
        ...(overrides.url === undefined ? {} : { url: overrides.url }),
        ...(overrides.method === undefined ? {} : { method: overrides.method }),
        ...(headers === undefined ? {} : { headers }),
        ...(overrides.body === undefined ? {} : { body: { type: 'string', value: overrides.body } }),
      }),
    );
  }

  /** Answers a held request without the network. */
  async provideResponse(record: RequestRecord, response: { status: number; reasonPhrase: string; headers: Header[]; body: Buffer }): Promise<void> {
    this.held.delete(record.id);
    this.provided.set(hopKey(record.id, record.redirectCount), response.body);
    await this.decide(() =>
      this.host.connection().send('network.provideResponse', {
        request: record.id,
        statusCode: response.status,
        reasonPhrase: response.reasonPhrase,
        headers: response.headers,
        body: { type: 'base64', value: response.body.toString('base64') },
      }),
    );
  }

  /** Fails a held request, as a network error. */
  async failRequest(id: string): Promise<void> {
    this.held.delete(id);
    await this.decide(() => this.host.connection().send('network.failRequest', { request: id }));
  }

  /** Sends one decision; a request the page cancelled meanwhile is no longer held, which is no failure. */
  private async decide(send: () => Promise<unknown>): Promise<void> {
    try {
      await send();
    } catch (cause) {
      if (gone(cause)) return;
      throw cause;
    }
  }

  // --- events (standalone `follow` and worker-routed handlers) ---

  /**
   * Handles a `network.beforeRequestSent` event for one of this handle's own
   * tabs or frames (as routed by `BidiWorker`). Returns whether this handle
   * took responsibility for deciding the blocked request.
   */
  handleBeforeRequestSent(event: BidiEventParams<'network.beforeRequestSent'>): boolean {
    const tab = event.context === null ? undefined : this.host.tabOf(event.context);
    if (tab === undefined || event.context === null) return false;
    const held = event.isBlocked && event.intercepts?.some((id) => this.isOwnIntercept(id)) === true;
    const active = event.isBlocked && this.intercept !== undefined && event.intercepts?.includes(this.intercept) === true;
    if (held) this.held.set(event.request.request, { url: event.request.url, headers: event.request.headers });
    if (isBrowserFavicon(event.request)) {
      if (held && event.intercepts?.every((id) => this.isOwnIntercept(id) || this.host.sharedIntercept?.(id) === true) === true) {
        void this.continueRequest(event.request.request).catch(() => undefined);
        return true;
      }
      return false;
    }
    this.recordAndDispatch(event, tab, event.context, held, active);
    return held;
  }

  /** Handles `network.beforeRequestSent` on a standalone single-handle connection (`follow`). */
  private requestSent(event: BidiEventParams<'network.beforeRequestSent'>): void {
    if (this.intercepting !== undefined && event.isBlocked && event.intercepts?.some((id) => !this.isOwnIntercept(id) && this.host.sharedIntercept?.(id) !== true) === true) {
      this.early.push(event);
      return;
    }
    const tab = event.context === null ? undefined : this.host.tabOf(event.context);
    const held = event.isBlocked && event.intercepts?.some((id) => this.isOwnIntercept(id)) === true;
    const active = event.isBlocked && this.intercept !== undefined && event.intercepts?.includes(this.intercept) === true;
    const userContext = this.host.userContext();
    // The configured headers go only on the handle's requests: its tabs' and frames', and its workers', which name no context.
    const own = tab !== undefined || (event.context === null && userContext !== undefined && event.userContext === userContext);
    if (held && own) this.held.set(event.request.request, { url: event.request.url, headers: event.request.headers });
    if (tab === undefined || event.context === null || isBrowserFavicon(event.request)) {
      // A request of no tab of the handle (another user context's), or the browser's own: no route, wait, or idle count sees it.
      // One an intercept of another holds too (a saved session's seed tab, which the engine answers itself) is that one's to decide.
      if (held && event.intercepts?.every((id) => this.isOwnIntercept(id) || this.host.sharedIntercept?.(id) === true) === true) void this.continueRequest(event.request.request).catch(() => undefined);
      return;
    }
    this.recordAndDispatch(event, tab, event.context, held, active);
  }

  private recordAndDispatch(event: BidiEventParams<'network.beforeRequestSent'>, tab: Tab, context: string, held: boolean, active: boolean): void {
    const record = toRecord(event, tab, context, (this.sequence += 1));
    if (record.navigation && record.context === tab.context && record.redirectCount === 0) this.documents.set(tab, record.sequence);
    // The next hop of a redirect ends the previous one, which Firefox reports no response for when a route fulfilled it.
    if (record.redirectCount > 0) this.ended(record.id, record.redirectCount - 1, { failure: REDIRECT_BODY });
    if (!isEventStream(event.request)) {
      const flight: InFlight = { record, ended: false };
      this.inFlight.set(record.id, flight);
      for (const wait of Array.from(this.idleWaits)) wait.onFlight(flight);
    }
    // A copy: a listener that removes itself must not skip the next one.
    for (const listener of Array.from(this.requestListeners)) listener(record);
    if (!held) return;
    const dispatch = this.dispatcher;
    // A redirect's next hop goes on as the route that took the first decided; the route saw the request once.
    // A request blocked only by a retired intercept (not the active intercept) is continued without invoking route handlers.
    if (!active || dispatch === undefined || record.redirectCount > 0) {
      const change = record.redirectCount > 0 ? this.headerChanges.get(record.id) : undefined;
      void this.continueRequest(record.id, change === undefined ? {} : { headers: changed(record.rawHeaders, change) }).catch(() => undefined);
      return;
    }
    const latch = this.latchForAttempt();
    const work = (async () => {
      const body = record.hasBody ? await this.requestBody(record) : undefined;
      let bytes: Promise<Buffer | undefined> | undefined;
      await dispatch({ record, postData: body?.text, body: () => (bytes ??= this.requestBytes(record, body)) });
    })();
    this.track(work);
    work.catch((cause: unknown) => {
      latch(cause instanceof Error ? cause : new Error(String(cause)));
      void this.failRequest(record.id).catch(() => undefined);
    });
  }

  /** Whether an intercept is this module's: the one it holds now, or one it removed during the handle's life. */
  private isOwnIntercept(id: string): boolean {
    return id === this.intercept || this.removed.has(id);
  }

  /**
   * A request's body: what Chromium put on the event, else the collector's
   * copy, else nothing within the read's time. Chromium's mapper tags the
   * collector's copy as text even when DevTools gave base64 (a multipart body
   * with a file), so on Chromium a text copy is read again from DevTools,
   * whose answer says which it is.
   */
  private async requestBody(record: RequestRecord): Promise<RequestBody | undefined> {
    if (record.inlinePostData !== undefined) return { text: record.inlinePostData, bytes: undefined };
    const collector = this.collector;
    if (collector === undefined) return undefined;
    let collected: { readonly type: 'string' | 'base64'; readonly value: string };
    try {
      ({ bytes: collected } = await withTimeout(
        this.host.connection().send('network.getData', { dataType: 'request', request: record.id, collector }),
        REQUEST_BODY_READ_MS,
        () => new Error('the request body read timed out'),
      ));
    } catch {
      return undefined;
    }
    if (collected.type === 'base64') {
      const read = Buffer.from(collected.value, 'base64');
      return { text: read.toString('utf8'), bytes: read };
    }
    const read = (this.host.browserName() === 'chromium' ? await this.devtoolsBody(record) : undefined) ?? Buffer.from(collected.value, 'utf8');
    return { text: read.toString('utf8'), bytes: read };
  }

  /**
   * A request body's bytes. Chromium's event text decodes bytes that are not
   * UTF-8 one to a character, so on Chromium the bytes come from DevTools.
   * That read never answers for a navigation POST held at an intercept
   * (puppeteer#15607): past the read's time, the text's bytes are what there
   * is.
   */
  private async requestBytes(record: RequestRecord, body: RequestBody | undefined): Promise<Buffer | undefined> {
    if (body === undefined || body.bytes !== undefined) return body?.bytes;
    return (await this.devtoolsBody(record)) ?? Buffer.from(body.text, 'utf8');
  }

  /**
   * A request body's bytes as DevTools gives them, with the flag that says
   * whether its text is base64; undefined on Firefox, which has no DevTools,
   * or when the read fails or takes longer than the read's time.
   */
  private async devtoolsBody(record: RequestRecord): Promise<Buffer | undefined> {
    try {
      const answer = await withTimeout(
        cdpSend(this.host.connection(), record.context, 'Network.getRequestPostData', { requestId: record.id }, 'a request body read needs the DevTools protocol'),
        REQUEST_BODY_READ_MS,
        () => new Error('the request body read timed out'),
      );
      const { postData, base64Encoded } = (answer ?? {}) as { postData?: unknown; base64Encoded?: unknown };
      return typeof postData === 'string' ? Buffer.from(postData, base64Encoded === true ? 'base64' : 'utf8') : undefined;
    } catch {
      return undefined;
    }
  }

  handleResponseStarted(event: BidiEventParams<'network.responseStarted'>): void {
    const tab = event.context === null ? undefined : this.host.tabOf(event.context);
    if (tab === undefined || event.context === null || isBrowserFavicon(event.request)) return;
    const record = toRecord(event, tab, event.context, this.sequence);
    if (isEventStream(event.request, event.response)) this.forget(record.id);
    let finish!: (end: HopEnd) => void;
    const done = new Promise<HopEnd>((resolve) => {
      finish = resolve;
    });
    const key = hopKey(record.id, record.redirectCount);
    this.hops.get(key)?.finish({ response: event.response });
    const hop: Hop = { done, finish, provided: this.provided.get(key) };
    this.provided.delete(key);
    this.hops.set(key, hop);
    const response: ResponseRecord = {
      request: record,
      url: withoutFragment(event.response.url),
      status: event.response.status,
      statusText: event.response.statusText,
      headers: headerRecord(event.response.headers, '\n'),
      body: () => this.responseBody(record.id, hop),
    };
    for (const listener of Array.from(this.responseListeners)) listener(response);
  }

  handleResponseCompleted(event: BidiEventParams<'network.responseCompleted'>): void {
    if (event.response.status < 300 || event.response.status >= 400) this.headerChanges.delete(event.request.request);
    this.ended(event.request.request, event.redirectCount ?? 0, { response: event.response });
    if (this.ownContext(event.context)) this.reportResponse(event.request, event.response);
  }

  handleFetchError(event: BidiEventParams<'network.fetchError'>): void {
    this.headerChanges.delete(event.request.request);
    this.ended(event.request.request, event.redirectCount ?? 0, { failure: event.errorText });
    if (event.navigation !== null && event.context !== null) {
      const tab = this.host.tabOf(event.context);
      if (tab !== undefined && event.context === tab.context && (!isCancelled(event.errorText) || this.routeAborts.has(tab))) {
        this.host.onNavigationFetchError?.(tab, event.navigation, event.errorText);
      }
    }
    if (this.ownContext(event.context)) this.reportFailure(event.request, event.errorText);
  }

  handleContextDestroyed(context: string): void {
    // Reject idle waits whose top-level tab closed before clearing its requests; destroyed child frames drop requests silently.
    for (const wait of Array.from(this.idleWaits)) {
      if (wait.tab.context === context) wait.fail(invalidState('the tab closed while waiting for the network to go idle'));
    }
    for (const [id, flight] of this.inFlight) {
      if (flight.record.tab.context === context) {
        flight.ended = true;
        this.inFlight.delete(id);
      } else if (flight.record.context === context) {
        this.forget(id);
      }
    }
  }

  /**
   * The body of a hop's response once it finished: the bytes a route
   * provided, else the collector's copy. A redirect has none: the collector
   * keeps one body per request id, the last hop's. Firefox's collector hands
   * back no bytes for a text body in a charset it does not decode (such as
   * ISO-8859-1): an empty copy of a response that had a body fails rather
   * than read as a body the server never sent.
   */
  private async responseBody(id: string, hop: Hop): Promise<Buffer> {
    const end = await hop.done;
    if ('response' in end && isRedirect(end.response)) throw new Error(REDIRECT_BODY);
    if (hop.provided !== undefined) return Buffer.from(hop.provided);
    if ('failure' in end) throw new Error(end.failure);
    const collector = this.collector;
    if (collector === undefined) throw new Error('the browser keeps no response bodies (network.addDataCollector failed)');
    const { bytes } = await this.host.connection().send('network.getData', { dataType: 'response', request: id, collector });
    const read = bytes.type === 'base64' ? Buffer.from(bytes.value, 'base64') : Buffer.from(bytes.value, 'utf8');
    const length = bodyLength(end.response);
    if (read.length === 0 && length > 0) throw new Error(`${this.host.browserName()} did not hand over the ${String(length)}-byte body (network.getData returned none)`);
    return read;
  }

  /** Ends one hop of a request: it leaves the idle count, and the network lets go of its hop and the body a route fulfilled it with. */
  private ended(id: string, redirectCount: number, end: HopEnd): void {
    this.forget(id);
    const key = hopKey(id, redirectCount);
    this.hops.get(key)?.finish(end);
    this.hops.delete(key);
    this.provided.delete(key);
  }

  private forget(id: string): void {
    const flight = this.inFlight.get(id);
    if (flight === undefined) return;
    flight.ended = true;
    this.inFlight.delete(id);
    const { tab, sequence } = flight.record;
    const document = this.documents.get(tab);
    // A request of a document the tab no longer shows ends no quiet period of the current one.
    if (document === undefined || sequence >= document) this.lastEnded.set(tab, { sequence, at: Date.now() });
    for (const wait of Array.from(this.idleWaits)) wait.onFlight(flight);
  }

  // --- the app log ---

  /** Whether a request's context is one of the handle's tabs or their frames: only those requests reach the app log. */
  private ownContext(context: string | null): boolean {
    return context !== null && this.host.tabOf(context) !== undefined;
  }

  private reportFailure(request: RequestData, errorText: string): void {
    if (this.host.userContext() === undefined || isCancelled(errorText)) return;
    this.host.emit({ type: 'network', method: request.method, url: request.url, error: errorText });
  }

  private reportResponse(request: RequestData, response: ResponseData): void {
    if (this.host.userContext() === undefined) return;
    const { status } = response;
    if (status < 400 || isMissingFavicon(response)) return;
    this.host.emit({ type: 'network', method: request.method, url: request.url, status });
  }
}

/** A request's headers with `added` in place of any of the same name. */
export function withHeaders(headers: readonly Network.Header[], added: Readonly<Record<string, string>>): Network.Header[] {
  const names = new Set(Object.keys(added));
  return [...headers.filter((header) => !names.has(header.name.toLowerCase())), ...Object.entries(added).map(([name, value]): Network.Header => ({ name, value: { type: 'string', value } }))];
}

/**
 * Whether a decision failed because the request is no longer held: the page
 * cancelled it, or its frame went away. Chromium's mapper passes the
 * DevTools text on as an `unknown error`.
 */
export function isGoneRequest(cause: unknown): boolean {
  return gone(cause);
}

function gone(cause: unknown): boolean {
  if (!(cause instanceof BidiError)) return false;
  return cause.error === 'no such request' || /Invalid InterceptionId|Invalid state for continue|No such request|no such frame/i.test(cause.message);
}

/** What `sent` changed of `original`: the headers set to a value the request did not have, and the names left out. */
function headerChange(original: readonly Header[], sent: readonly Header[]): HeaderChange {
  const before = headerRecord(original, ', ');
  const after = headerRecord(sent, ', ');
  return {
    set: sent.filter((header) => before[header.name.toLowerCase()] !== after[header.name.toLowerCase()]),
    dropped: new Set(Object.keys(before).filter((name) => after[name] === undefined && name !== 'cookie' && name !== 'origin')),
  };
}

/** A redirect hop's headers with a continue's change applied. */
function changed(headers: readonly Header[], change: HeaderChange): Header[] {
  const replaced = new Set(change.set.map((header) => header.name.toLowerCase()));
  return [...headers.filter((header) => !replaced.has(header.name.toLowerCase()) && !change.dropped.has(header.name.toLowerCase())), ...change.set];
}

/** The key of one hop of a request: BiDi keeps the request id across redirects and counts the hops. */
function hopKey(id: string, redirectCount: number): string {
  return `${id}#${String(redirectCount)}`;
}

/** Whether a response is a redirect the browser follows: a 3xx status naming where to. */
function isRedirect(response: ResponseData): boolean {
  return response.status >= 300 && response.status < 400 && response.headers.some((header) => header.name.toLowerCase() === 'location');
}

/**
 * How many bytes a response's body had, as the browser counted them:
 * Chromium's decoded size, else the bytes it received, which Firefox gives
 * alone. A content encoding can shrink received bytes to an empty body, so
 * then only the decoded size counts.
 */
function bodyLength(response: ResponseData): number {
  if (response.content.size > 0) return response.content.size;
  return response.headers.some((header) => header.name.toLowerCase() === 'content-encoding') ? 0 : (response.bodySize ?? 0);
}

/** A URL without its fragment, which no request sends: the URL the request is for. */
function withoutFragment(url: string): string {
  const hash = url.indexOf('#');
  return hash < 0 ? url : url.slice(0, hash);
}

/** A request as the fixture reads it, from the event that carried it. */
function toRecord(event: BidiEventParams<'network.beforeRequestSent'>, tab: Tab, context: string, sequence: number): RequestRecord {
  const { request } = event;
  const headers = headerRecord(request.headers, ', ');
  // The connection's, which Firefox lists and Chromium does not: a test reads the request the page made.
  delete headers['host'];
  if (headers['cookie'] === undefined && request.cookies.length > 0) {
    // Chromium adds cookies after the intercept, so the event lists them apart from the headers.
    headers['cookie'] = request.cookies.map((cookie) => `${cookie.name}=${bytesText(cookie.value)}`).join('; ');
  }
  const inline = (request as { readonly 'goog:hasPostData'?: unknown })['goog:hasPostData'];
  const inlinePostData = (request as { readonly 'goog:postData'?: unknown })['goog:postData'];
  return {
    id: request.request,
    tab,
    context,
    navigation: event.navigation !== null,
    redirectCount: event.redirectCount ?? 0,
    url: withoutFragment(request.url),
    method: request.method,
    headers,
    rawHeaders: request.headers,
    hasBody: inline === true || (request.bodySize ?? 0) > 0,
    inlinePostData: typeof inlinePostData === 'string' ? inlinePostData : undefined,
    sequence,
  };
}

/**
 * Headers as a record of lower-cased names; several values of one name are
 * joined with `join`, `set-cookie` always with a line break. The record has
 * no prototype, so a header named `constructor` or `__proto__` is a header
 * like any other.
 */
function headerRecord(headers: readonly Header[], join: string): Record<string, string> {
  const record = Object.create(null) as Record<string, string>;
  for (const header of headers) {
    const name = header.name.toLowerCase();
    const value = bytesText(header.value);
    const known = record[name];
    record[name] = known === undefined ? value : `${known}${name === 'set-cookie' ? '\n' : join}${value}`;
  }
  return record;
}

/** A protocol byte value as text. */
function bytesText(value: { readonly type: 'string' | 'base64'; readonly value: string }): string {
  return value.type === 'string' ? value.value : Buffer.from(value.value, 'base64').toString('utf8');
}

/** Whether a request is an event stream, which stays open for good and so never counts against `networkidle`. */
function isEventStream(request: RequestData, response?: ResponseData): boolean {
  if ((request as { readonly 'goog:resourceType'?: unknown })['goog:resourceType'] === 'EventSource') return true;
  return response !== undefined && response.mimeType.split(';')[0]?.trim().toLowerCase() === 'text/event-stream';
}

/**
 * Whether a failed request is one the browser cancelled because the page
 * moved on, not the app failing: Chromium's and Firefox's abort codes, read
 * as `@e2e-dev/web` reads them.
 */
function isCancelled(errorText: string): boolean {
  return errorText.includes('ERR_ABORTED') || errorText.includes('NS_BINDING_ABORTED') || errorText.includes('cancelled');
}

/**
 * Whether a request is Firefox fetching the site's icon for its tab strip:
 * an image no element of the page asked for. Chromium sends no such request
 * in a session it automates.
 */
function isBrowserFavicon(request: RequestData): boolean {
  if (request.destination !== 'image' || request.initiatorType !== null) return false;
  try {
    return new URL(request.url).pathname === '/favicon.ico';
  } catch {
    return false;
  }
}

/** A browser's own request for a site icon the app never served: noise on every page of most apps. */
function isMissingFavicon(response: ResponseData): boolean {
  if (response.status !== 404) return false;
  try {
    return new URL(response.url).pathname === '/favicon.ico';
  } catch {
    return false;
  }
}
