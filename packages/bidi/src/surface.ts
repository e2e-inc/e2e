/**
 * The BiDi surface: one browser per worker, launched in `init`; one user
 * context per attempt, made in `startAttempt` and removed in `endAttempt`,
 * so every test starts with no cookies, storage, or tabs of an earlier one.
 * Its tabs are the attempt's top-level browsing contexts, in the order they
 * opened; `screen` reads and acts on the one shown.
 *
 * Everything goes through the engine contract of `@e2e-dev/core/engine` and
 * WebDriver BiDi itself: the engine starts the browser and speaks the
 * protocol with no automation library between.
 */

import { randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, mkdirSync, openSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  Deadline,
  EngineError,
  pollCondition,
  TestError,
  validateComputedStyleProperties,
  withTimeout,
  type ComputedStyleProperty,
  type ComputedStyleValues,
  type EngineAppInfo,
  type EngineAttemptContext,
  type EngineCleanupContext,
  type EngineDoctorCheck,
  type EngineDoctorInfo,
  type EngineInitInfo,
  type EngineObserveOptions,
  type EnginePrepareInfo,
  type EnginePrepareResult,
  type EngineFinishInfo,
  type EngineScreenshotOptions,
  type EngineSnapshot,
  type EngineState,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
  type OperationContext,
  type PointerAction,
  type SemanticNode,
  type ViewportIntersection,
  type ViewportPoint,
  type ViewportSize,
  type VideoSegment,
} from '@e2e-dev/core/engine';
import { appLogEntry } from './app-log.ts';
import { performAtPoint, performOnNode, pressKey, scrollTabTo, swipeTab, typeText, type ActionContext } from './actions.ts';
import { Budget, answerWithin, withBudget } from './budget.ts';
import { screenshotFile, screenshotName } from './capture.ts';
import { AttemptClock } from './clock.ts';
import { sameSiteOf } from './cookies.ts';
import { DialogRouter, type DialogHandler } from './dialogs.ts';
import { DOWNLOAD_EVENTS, DownloadTracker, downloadStarting } from './downloads.ts';
import type { LocalValue } from './evaluation.ts';
import { closedTab, invalidState, notActionable, stale } from './errors.ts';
import { firefoxPreferences } from './emulation.ts';
import { HttpCredentials } from './http-auth.ts';
import { withLibraryCheck } from './install/host-libraries.ts';
import { doctorBrowser, ensureBrowser, installedExecutable, pinnedVersion } from './install/index.ts';
import { launchBrowser, type LaunchedBrowser } from './launch/launch.ts';
import { blockServiceWorkers, installPreloadScripts, suppressNativeContextMenu } from './page-lib.ts';
import { CacheBypass } from './cache-behavior.ts';
import { RemoteBrowsers } from './remote.ts';
import { webmcpLaunch } from './webmcp.ts';
import { PageSetup } from './page-setup.ts';
import { BidiError, type BidiEventName, type BidiEventParams } from './protocol/connection.ts';
import { BidiNetwork } from './network.ts';
import { locateInTab, observeTab, type ReadContext } from './read.ts';
import { observeShown } from './observation.ts';
import { tellUserAgent } from './environment.ts';
import { captureState, loadedOrigin, readState, restoreState } from './state.ts';
import type { ResolvedBidiOptions } from './options.ts';
import { ROOT_ID, Tab, type NodeHome } from './tab.ts';
import { ensureFfmpeg } from './ffmpeg.ts';
import { Recorder } from './video.ts';
import { TabHistory } from './tab-history.ts';
import { NavigationWatch } from './action-settle.ts';

/** How long launching the browser and opening its session may take. */
const LAUNCH_TIMEOUT_MS = 60_000;
/** The size a video takes when a window-sized viewport could not be measured. */
const DEFAULT_WINDOW: ViewportSize = { width: 1280, height: 720 };
/** WebDriver BiDi's id of a browser's default user context, the one a browser of the attempt's own runs it in. */
const DEFAULT_USER_CONTEXT = 'default';

/** How long the read that hands the trace an action's screen may take. */
const TRACE_READ_MS = 1_000;

/** The events the surface follows, for every user context. */
const EVENTS: [string, ...string[]] = [
  'browsingContext.contextCreated',
  'browsingContext.contextDestroyed',
  'browsingContext.userPromptOpened',
  'browsingContext.navigationStarted',
  'browsingContext.load',
  'log.entryAdded',
];

/** The sandbox a history traversal marks the document it leaves in, where the page does not see the mark. */
const TRAVERSAL_SANDBOX = 'e2e-traversal';
/** Marks the document a traversal leaves: another document has no mark, and a traversal inside this one replaces it. */
const MARK_DOCUMENT = "(mark) => { globalThis.e2eTraversal = mark; addEventListener('popstate', () => { globalThis.e2eTraversal = 'popped'; }, { once: true }); }";
/** `here` while the marked document shows the entry it was marked on, else the readiness of the document that shows. */
const TRAVERSAL_STATE = "(mark) => (globalThis.e2eTraversal === mark ? 'here' : document.readyState)";

/** Navigation failures that mean nothing listens where the app should be, in the words the runner's hint reads. */
const UNREACHABLE: readonly [RegExp, string][] = [
  [/NS_ERROR_CONNECTION_REFUSED/, 'ERR_CONNECTION_REFUSED'],
  [/NS_ERROR_UNKNOWN_HOST/, 'ERR_NAME_NOT_RESOLVED'],
  [/NS_ERROR_NET_TIMEOUT/, 'ERR_CONNECTION_TIMED_OUT'],
];

export class BidiSurface {
  private projectRoot = process.cwd();
  private appInfo: EngineAppInfo = {};
  private browser: LaunchedBrowser | undefined;
  private attempt: EngineAttemptContext | undefined;
  /** A token made fresh for each attempt, so a `surfaceOf` handle can tell its own attempt from a later one. */
  private attemptToken: object | undefined;
  private userContext: string | undefined;
  private tabList: Tab[] = [];
  private shown: Tab | undefined;
  /** Openers and showing order, for the tab shown once the shown one closes. */
  private readonly history = new TabHistory<Tab>();
  /**
   * How many tabs the engine is creating itself. The created event can come
   * before `browsingContext.create` answers, so while one is pending the
   * events wait in `heldCreations` and are judged once it answered.
   */
  private creating = 0;
  private heldCreations: { readonly context: string; readonly url: string; readonly userContext: string | undefined; readonly originalOpener?: string | null }[] = [];
  /** Tabs the engine opened for itself (a restore's storage seeding): never the attempt's. */
  private readonly ownContexts = new Set<string>();
  private readonly dialogs = new DialogRouter();
  /** The attempt's requests and responses, routes, and offline state. */
  readonly network: BidiNetwork = new BidiNetwork({
    connection: () => this.connection(),
    tabOf: (context) => this.topLevelOf(context),
    userContext: () => this.userContext,
    browserName: () => this.options.browser,
    configuredHeadersFor: (url) => this.credentials.configuredHeadersFor(url),
    fetchHeadersFor: (url, sent) => this.credentials.fetchHeadersFor(url, sent),
    sharedIntercept: (id) => this.credentials.holdsIntercept(id),
    bypassCache: (bypass) => (bypass ? this.cache.hold('routes') : this.cache.release('routes')),
    appLog: (entry) => {
      try {
        this.attempt?.appLog(entry);
      } catch {
        // The harness's sink never fails a page event.
      }
    },
  });
  /** The attempt's downloads: those of its user context, or of its tabs when an event names no user context. */
  readonly downloads = new DownloadTracker((origin) => (origin.userContext === undefined ? this.topLevelOf(origin.context) !== undefined : origin.userContext === this.userContext));
  /** Navigations of every tab, for the wait after an agent's action. */
  private readonly navigations = new NavigationWatch();
  private nextId = 1;
  private artifactCounter = 0;
  /** Whether the attempt's environment line has the page's user agent, told once after its first navigation. */
  private userAgentTold = false;
  /** Every http(s) origin the attempt's tabs and frames loaded, or a restore put storage in: a saved session keeps the storage of each. */
  private readonly touchedOrigins = new Set<string>();
  /** The size every tab of the attempt shows; null fills the window. */
  private viewport: ViewportSize | null;
  private stopListening: (() => void)[] = [];
  /** What stops the listeners `surfaceOf` added during the attempt: they end with it. */
  private attemptListeners = new Set<() => void>();
  /**
   * Bumped whenever the attempt's user context changes hands: an attempt's
   * start and end, and every replacement. Work that outlived its budget sees
   * a newer count and changes nothing of the surface's.
   */
  private generation = 0;
  /** User contexts asked to go that the browser has not confirmed gone: their tabs may still run, so every teardown asks again. */
  private readonly unremoved = new Set<string>();
  /** How `init` launched the browser, so an attempt can launch it again when it went away. */
  private relaunch: ((signal: AbortSignal) => Promise<LaunchedBrowser>) | undefined;
  /** Where the browsers come from when the engine attaches instead of launching: a provider's leases, or `connect`. */
  readonly remote: RemoteBrowsers | undefined;
  /** The run's environment, where video recording finds its ffmpeg. */
  private env: Readonly<Record<string, string | undefined>> = process.env;
  /** The attempt's recording while one runs, and how many the attempt started, for their file names. */
  private recorder: Recorder | undefined;
  private recordings = 0;

  /** What every document of the attempt starts with: init scripts, replayed on each user context it opens. */
  readonly setup: PageSetup;
  /** The configured headers and basic-auth credentials, scoped to the app's origin and `credentialOrigins`. */
  readonly credentials: HttpCredentials;
  /** `browser.clock`: the attempt's page clock. */
  readonly clock: AttemptClock;
  /** The browser's HTTP cache: bypassed under configured `headers`, and while the attempt has routes. */
  private readonly cache = new CacheBypass(() => this.connection());

  constructor(private readonly options: ResolvedBidiOptions) {
    this.viewport = options.viewport;
    this.remote = options.remote === undefined ? undefined : new RemoteBrowsers(options.remote);
    this.setup = new PageSetup(options, { connection: () => this.connection(), userContext: () => this.userContext });
    this.credentials = new HttpCredentials(
      options,
      (request) => (request.context === null ? this.userContext !== undefined && request.userContext === this.userContext : this.topLevelOf(request.context) !== undefined),
      options.browser === 'firefox',
    );
    this.clock = new AttemptClock(options.browser, {
      connection: () => this.connection(),
      userContext: () => this.userContext,
      addPreload: (declaration) => this.setup.addPreload(declaration),
    });
    if (options.headers !== undefined) this.cache.require('headers');
  }

  // --- run and worker lifecycle ---

  /** Installs the pinned browser build the run takes (Chromium's headless shell unless it is headed), unless `executablePath` names one. */
  async prepare(info: EnginePrepareInfo): Promise<EnginePrepareResult | void> {
    if (this.remote !== undefined) return this.remote.prepare(info);
    if (this.options.executablePath !== undefined) return;
    await ensureBrowser(this.options.browser, info.headed, { env: info.env, log: info.log, signal: info.signal });
  }

  /** For `e2e doctor`: whether a run has a browser to start. */
  async doctor(info: EngineDoctorInfo): Promise<readonly EngineDoctorCheck[]> {
    return [...(await this.browserCheck(info)), ...(await this.setup.doctor(info.projectRoot))];
  }

  /** The `browser` check of `e2e doctor`. */
  private browserCheck(info: EngineDoctorInfo): Promise<readonly EngineDoctorCheck[]> {
    if (this.remote !== undefined) return Promise.resolve([this.remote.doctorCheck()]);
    if (this.options.executablePath !== undefined) {
      const executable = path.resolve(info.projectRoot, this.options.executablePath);
      if (!isExecutableFile(executable)) {
        return Promise.resolve([{ id: 'browser', status: 'fail', message: `bidi({ executablePath }) names ${executable}, which is not an executable file` }]);
      }
      return withLibraryCheck({ id: 'browser', status: 'pass', message: `${this.options.browser} at ${executable}` }, this.options.browser, executable, info.env).then((check) => [check]);
    }
    return doctorBrowser(this.options.browser, info.headed, info.env).then((check) => [check]);
  }

  /** Releases the browsers `prepare` leased, once the run is over; a launch or a `connect` has nothing to release. */
  async finish(info: EngineFinishInfo): Promise<void> {
    await this.remote?.finish(info);
  }

  /** Launches the worker's browser, or attaches to it; a browser per attempt is attached in `startAttempt` instead. */
  async init(info: EngineInitInfo): Promise<void> {
    this.projectRoot = info.projectRoot;
    this.appInfo = info.app;
    this.env = info.env;
    await this.setup.load(info.projectRoot, info.app);
    this.credentials.init(info.app.origin);
    if (this.remote !== undefined) {
      await this.initRemote(this.remote, info);
      return;
    }
    const executable =
      this.options.executablePath !== undefined
        ? path.resolve(info.projectRoot, this.options.executablePath)
        : (installedExecutable(this.options.browser, info.headed, info.env) ?? (await ensureBrowser(this.options.browser, info.headed, { env: info.env, log: info.log, signal: info.signal })));
    const webmcp = this.options.webmcp === true ? webmcpLaunch(this.options.browser) : undefined;
    const launch = (signal: AbortSignal): Promise<LaunchedBrowser> =>
      launchBrowser({
        browser: this.options.browser,
        executable,
        headed: info.headed,
        args: webmcp === undefined ? this.options.args : [...this.options.args, ...webmcp.args],
        firefoxPrefs: { ...firefoxPreferences(this.options), ...webmcp?.firefoxPrefs },
        ...(this.options.chromiumSandbox === undefined ? {} : { chromiumSandbox: this.options.chromiumSandbox }),
        env: info.env,
        timeoutMs: LAUNCH_TIMEOUT_MS,
        signal,
      });
    this.relaunch = launch;
    const browser = await this.start(() => launch(info.signal));
    if (this.options.executablePath === undefined && !browser.version.startsWith(pinnedVersion(this.options.browser).split('.')[0]!)) {
      info.log(`${this.options.browser} reports version ${browser.version}`);
    }
  }

  /** Attaches the worker's shared browser, and attaches again for an attempt that finds it gone; nothing yet when each attempt has its own. */
  private async initRemote(remote: RemoteBrowsers, info: EngineInitInfo): Promise<void> {
    remote.init(info);
    if (remote.perAttempt) return;
    this.relaunch = (signal) => remote.attachShared(signal);
    await this.start(() => remote.attachShared(info.signal));
  }

  /**
   * Ends an attempt that had a browser of its own: detaches, and gives the
   * lease back, whatever the detach did. The attempt ran in the browser's
   * default user context, which stays; the browser goes with the lease, or
   * with whoever started it.
   */
  private async endAttemptBrowser(remote: RemoteBrowsers, context: EngineCleanupContext): Promise<void> {
    const browser = this.browser;
    this.browser = undefined;
    for (const stop of this.stopListening) stop();
    this.stopListening = [];
    this.unremoved.clear();
    try {
      await browser?.close();
    } finally {
      await remote.endAttempt(context);
    }
  }

  /** The BiDi connection to the running browser, for what speaks the protocol beside the surface (`browser.webmcp`, `surfaceOf`). */
  liveConnection(): LaunchedBrowser['connection'] {
    return this.connection();
  }

  /** The BiDi connection for `surfaceOf`'s commands: throws `INVALID_STATE` outside an attempt, so a surface a test kept cannot reach the browser after its attempt ended. */
  attemptConnection(): LaunchedBrowser['connection'] {
    if (this.attempt === undefined) throw invalidState('the live browser is used inside a test: no attempt is running');
    return this.connection();
  }

  /**
   * Calls `handler` for each `event` until the returned function is called or
   * the attempt ends, for `surfaceOf`; throws `INVALID_STATE` outside an attempt.
   */
  followForAttempt<E extends BidiEventName>(event: E, handler: (params: BidiEventParams<E>) => void): () => void {
    const off = this.attemptConnection().on(event, handler);
    const stop = (): void => {
      this.attemptListeners.delete(stop);
      off();
    };
    this.attemptListeners.add(stop);
    return stop;
  }

  /** The token of the attempt running now, which a `surfaceOf` handle is bound to; undefined outside an attempt. */
  attemptIdentity(): object | undefined {
    return this.attemptToken;
  }

  /** Throws `INVALID_STATE` unless `identity` is the token of the attempt running now: a `surfaceOf` handle reaches only the attempt it was made in. */
  requireAttemptIdentity(identity: object | undefined): void {
    if (identity === undefined) throw invalidState('surfaceOf(engine) was called outside an attempt: call it inside the test that uses it');
    if (identity !== this.attemptToken) throw invalidState('the attempt this surfaceOf(engine) handle was made in has ended: call surfaceOf(engine) again inside the running test');
  }

  /** The attempt's user context, for `surfaceOf`; throws outside an attempt. */
  attemptUserContext(): string {
    return this.requireUserContext();
  }

  /** The attempt running now, for what records it beside the surface (a provider's recording). */
  attemptContext(): EngineAttemptContext | undefined {
    return this.attempt;
  }

  /** Launches the browser and follows its events. */
  private async start(launch: () => Promise<LaunchedBrowser>): Promise<LaunchedBrowser> {
    const browser = await launch();
    this.browser = browser;
    try {
      await this.follow(browser);
      this.stopListening.push(await this.credentials.attach(browser.connection));
      this.cache.browserStarted();
      await this.cache.sync();
    } catch (cause) {
      await browser.close();
      this.browser = undefined;
      throw cause;
    }
    return browser;
  }

  /**
   * A browser that went away (it crashed, or its connection closed) is
   * launched again for the next attempt; the attempt it took down failed with
   * it. A relaunch that failed left no browser, and the next attempt tries
   * again.
   */
  private async ensureRunning(): Promise<void> {
    const browser = this.browser;
    if (browser?.running === true || this.relaunch === undefined) return;
    for (const stop of this.stopListening) stop();
    this.stopListening = [];
    await browser?.close();
    this.browser = undefined;
    // The user contexts of the browser that went away went with it.
    this.unremoved.clear();
    const relaunch = this.relaunch;
    // The run's init signal is spent by now; the launch has its own timeout, and this bounds it as a whole.
    await this.start(() => relaunch(AbortSignal.timeout(LAUNCH_TIMEOUT_MS * 2)));
  }

  /** Ends the attempt that is still running and closes the browser. */
  async dispose(context: EngineCleanupContext): Promise<void> {
    await this.endAttempt(context);
    for (const stop of this.stopListening) stop();
    this.stopListening = [];
    const browser = this.browser;
    this.browser = undefined;
    try {
      await browser?.close();
    } finally {
      await this.remote?.dispose(context);
    }
  }

  /** Subscribes to the events the surface follows and routes them. */
  private async follow(browser: LaunchedBrowser): Promise<void> {
    const { connection } = browser;
    await connection.send('session.subscribe', { events: EVENTS });
    // A file chooser a control opens, which `setInputFiles` waits for; a browser without the event leaves such controls unsupported.
    await connection.send('session.subscribe', { events: ['input.fileDialogOpened'] }).catch(() => undefined);
    this.stopListening.push(...(await this.network.follow(connection)));
    // Downloads a trigger starts, which `waitForDownload` waits for; a browser without the events leaves it unsupported.
    await connection.send('session.subscribe', { events: DOWNLOAD_EVENTS }).catch((cause: unknown) => this.downloads.refuseEvents(cause));
    this.stopListening.push(...this.downloads.follow(connection));
    this.stopListening.push(...(await this.navigations.follow(connection)));
    this.stopListening.push(
      connection.on('browsingContext.contextCreated', (info) => {
        if (info.parent !== null && info.parent !== undefined) {
          this.topLevelOf(info.parent)?.addFrame(info.context);
          return;
        }
        const created = { context: info.context, url: info.url, userContext: info.userContext, originalOpener: info.originalOpener };
        if (this.creating > 0) this.heldCreations.push(created);
        else this.adoptPopup(created);
      }),
      connection.on('browsingContext.contextDestroyed', (info) => {
        this.heldCreations = this.heldCreations.filter((held) => held.context !== info.context);
        this.ownContexts.delete(info.context);
        const index = this.tabList.findIndex((tab) => tab.context === info.context);
        if (index < 0) {
          this.topLevelOf(info.context)?.dropFrame(info.context);
          return;
        }
        const [tab] = this.tabList.splice(index, 1);
        if (tab === undefined) return;
        tab.closed = true;
        tab.forget();
        if (this.shown === tab) this.shown = this.history.returnTo(tab, this.tabList);
        this.history.shown(this.shown);
      }),
      connection.on('browsingContext.userPromptOpened', (info) => {
        if (this.topLevelOf(info.context) === undefined) return;
        this.dialogs.dispatch({
          type: info.type,
          message: info.message,
          defaultValue: info.defaultValue ?? '',
          answer: async (accept, text) => {
            await connection.send('browsingContext.handleUserPrompt', { context: info.context, accept, ...(text === undefined ? {} : { userText: text }) });
          },
        });
      }),
      connection.on('browsingContext.navigationStarted', (info) => {
        this.noteOrigin(info.context, info.url);
        this.tabList.find((tab) => tab.context === info.context)?.navigationStarted(info.navigation);
      }),
      connection.on('browsingContext.load', (info) => {
        this.noteOrigin(info.context, info.url);
        const tab = this.tabList.find((each) => each.context === info.context);
        if (tab === undefined) {
          // A frame's load, as @e2e-dev/web tells it; a blank or data: document is no place.
          if (this.topLevelOf(info.context) !== undefined && info.url !== 'about:blank' && info.url !== 'about:srcdoc' && !info.url.startsWith('data:')) this.attempt?.navigation(`frame loaded ${info.url}`);
          return;
        }
        if (!tab.loaded(info.navigation, info.url)) return;
        this.attempt?.navigation(tab === this.shown ? `navigated to ${info.url}` : `a background tab navigated to ${info.url}`);
      }),
      connection.on('log.entryAdded', (entry) => {
        if (this.attempt === undefined || this.topLevelOf(entry.source.context ?? '') === undefined) return;
        const line = appLogEntry(entry);
        if (line !== undefined) this.attempt.appLog(line);
      }),
    );
  }

  /** A top-level context nothing of the engine's created: a tab the app opened (window.open, a link with a target), the attempt's, shown only when asked. */
  private adoptPopup(info: { readonly context: string; readonly url: string; readonly userContext: string | undefined; readonly originalOpener?: string | null }): void {
    if (info.userContext !== this.userContext || this.ownContexts.has(info.context)) return;
    if (this.tabList.some((tab) => tab.context === info.context)) return;
    const tab = new Tab(this.connection(), info.context);
    this.tabList.push(tab);
    this.history.opened(tab, info.originalOpener === null || info.originalOpener === undefined ? undefined : this.topLevelOf(info.originalOpener));
    void this.sizeTab(tab).catch(() => undefined);
    this.attempt?.navigation(`the app opened a new tab${info.url === '' || info.url === 'about:blank' ? '' : ` at ${info.url}`}`);
  }

  /** Creates a top-level context in the attempt's user context, holding the created events until it answered so it is not taken for a popup. */
  private async createContext(background: boolean): Promise<string> {
    if (this.userContext === undefined) throw invalidState('a tab is opened inside a test: no attempt is running');
    this.creating += 1;
    let context: string | undefined;
    try {
      ({ context } = await this.connection().send('browsingContext.create', { type: 'tab', userContext: this.userContext, background }));
      this.ownContexts.add(context);
      return context;
    } finally {
      this.creating -= 1;
      if (this.creating === 0) {
        const held = this.heldCreations;
        this.heldCreations = [];
        for (const info of held) this.adoptPopup(info);
      }
    }
  }

  /** Records the origin a tab or frame of the attempt loaded, for a saved session to read. */
  private noteOrigin(context: string, url: string): void {
    const origin = loadedOrigin(url);
    if (origin !== undefined && this.topLevelOf(context) !== undefined) this.touchedOrigins.add(origin);
  }

  /** The attempt's tab a browsing context belongs to, its own or a frame's. */
  private topLevelOf(context: string): Tab | undefined {
    return this.tabList.find((tab) => tab.holds(context));
  }

  private connection(): LaunchedBrowser['connection'] {
    if (this.browser === undefined) throw invalidState('the bidi engine was not initialized');
    if (!this.browser.running) throw new EngineError('INVALID_STATE', `the browser is no longer running${this.browser.lostReason === undefined ? '' : `: ${this.browser.lostReason}`}`, { retryable: false });
    return this.browser.connection;
  }

  /** Opens the attempt's user context and its first tab, launching the browser again if it went away. */
  async startAttempt(context: EngineAttemptContext): Promise<void> {
    const generation = (this.generation += 1);
    await this.ensureRunning();
    if (this.remote?.perAttempt === true) {
      const remote = this.remote;
      await this.start(() => remote.attachForAttempt(context));
    }
    // A relaunch that outlived the launch timeout: the harness has ended this attempt, so nothing of it is installed.
    if (generation !== this.generation || context.signal.aborted) throw superseded();
    this.attempt = context;
    this.attemptToken = {};
    this.artifactCounter = 0;
    this.recordings = 0;
    this.userAgentTold = false;
    this.touchedOrigins.clear();
    this.dialogs.reset();
    this.viewport = this.options.viewport;
    this.setup.startAttempt();
    this.clock.startAttempt();
    await this.credentials.startAttempt(context);
    await this.openUserContext(generation);
    if (this.browser !== undefined) context.environment({ browser: `${this.browser.name} ${this.browser.version}` });
  }

  /** Removes the attempt's user context with its tabs, and asks again for every one an earlier removal left. */
  async endAttempt(context: EngineCleanupContext): Promise<void> {
    this.generation += 1;
    // A recording the attempt never collected: its file goes, within the teardown's budget.
    const recorder = this.recorder;
    this.recorder = undefined;
    if (recorder !== undefined) await answerWithin(recorder.abandon(), Math.max(1, context.timeoutMs));
    const userContext = this.userContext;
    this.userContext = undefined;
    for (const tab of this.tabList) {
      tab.closed = true;
      tab.forget();
    }
    this.tabList = [];
    this.shown = undefined;
    this.ownContexts.clear();
    this.attempt = undefined;
    this.attemptToken = undefined;
    for (const stop of this.attemptListeners) stop();
    this.dialogs.reset();
    await this.network.detach().catch(() => undefined);
    this.downloads.clear();
    this.credentials.endAttempt();
    if (this.remote?.perAttempt === true) {
      await this.endAttemptBrowser(this.remote, context);
      return;
    }
    if (userContext !== undefined) this.unremoved.add(userContext);
    if (this.unremoved.size === 0 || this.browser?.running !== true) return;
    const removals = Promise.allSettled([...this.unremoved].map((each) => this.removeUserContext(each)));
    await withTimeout(removals, Math.max(1, context.timeoutMs), () => new Error('removing the user context timed out')).catch(() => undefined);
  }

  /**
   * Removes a user context with its tabs. It stays in `unremoved` until the
   * browser confirms, so a removal that failed or timed out is asked again at
   * the next teardown instead of leaving its tabs running unseen.
   */
  private async removeUserContext(userContext: string): Promise<void> {
    this.unremoved.add(userContext);
    try {
      await this.connection().send('browser.removeUserContext', { userContext });
    } catch (cause) {
      if (!(cause instanceof BidiError && cause.error === 'no such user context')) throw cause;
    }
    this.unremoved.delete(userContext);
  }

  /** A dialog the test's last step opened has no next step to fail: the attempt fails with it, as a step would. */
  async settleAttempt(context: EngineCleanupContext): Promise<void> {
    await answerWithin(this.dialogs.settled(), context.timeoutMs);
    await this.network.settled(context.timeoutMs);
    this.failOnDialog();
  }

  /**
   * Makes the attempt's user context, with the preload script, and its first
   * tab, for `generation`: once a newer one took over (the attempt ended, or
   * its state was cleared again), it removes what it made and changes nothing.
   * An attempt with a browser of its own (a provider's `attempt` scope,
   * `connect` with `reconnectEndpoint`) runs in that browser's default user
   * context, on its first tab, as the web engine's does: a service can
   * refuse new contexts, and a persistent profile lives in the default one.
   */
  private async openUserContext(generation: number): Promise<void> {
    const connection = this.connection();
    if (generation !== this.generation) throw superseded();
    const ownBrowser = this.remote?.perAttempt === true;
    const userContext = ownBrowser ? DEFAULT_USER_CONTEXT : (await connection.send('browser.createUserContext', {})).userContext;
    if (generation !== this.generation) {
      if (!ownBrowser) await this.removeUserContext(userContext).catch(() => undefined);
      throw superseded();
    }
    // From here the context is the surface's: whoever takes over removes it.
    this.userContext = userContext;
    await installPreloadScripts(connection, userContext);
    if (this.options.browser === 'firefox') await suppressNativeContextMenu(connection, userContext);
    if (this.options.headers !== undefined) await blockServiceWorkers(connection, userContext);
    await this.setup.install(connection, userContext);
    await this.network.attach(userContext);
    await this.downloads.allow(connection, userContext, this.remote?.downloads());
    const tab = ownBrowser ? await this.firstTab(generation) : await this.newTab(generation);
    if (generation !== this.generation) throw superseded();
    this.shown = tab;
    this.history.shown(tab);
  }

  /**
   * The browser's own first tab of its default user context, as the
   * attempt's first tab instead of a second one beside it, which a hosted
   * browser's live view and recording would show behind the test's. It is
   * navigated to `about:blank` first, so its document runs the preload
   * scripts as a new tab's does. A browser with no such tab gets a new one.
   */
  private async firstTab(generation: number): Promise<Tab> {
    const { contexts } = await this.connection().send('browsingContext.getTree', { maxDepth: 0 });
    const first = contexts.find((info) => info.userContext === DEFAULT_USER_CONTEXT);
    if (first === undefined) return await this.newTab(generation);
    if (generation !== this.generation) throw superseded();
    await this.connection().send('browsingContext.navigate', { context: first.context, url: 'about:blank', wait: 'complete' });
    return await this.takeTab(first.context, generation);
  }

  /** Opens a blank tab in the attempt's user context, while `generation` holds it. */
  private async newTab(generation = this.generation): Promise<Tab> {
    if (generation !== this.generation) throw superseded();
    return await this.takeTab(await this.createContext(false), generation);
  }

  /** Makes `context` one of the attempt's tabs, sized and with its pointer at the corner, while `generation` holds it. */
  private async takeTab(context: string, generation: number): Promise<Tab> {
    if (generation !== this.generation) throw superseded();
    const tab = new Tab(this.connection(), context);
    this.tabList.push(tab);
    await this.sizeTab(tab);
    // Firefox starts a new tab's pointer where the previous attempt left it, so the first page it loads sees a hover there; a move puts it at the corner, where `Mouse` says it is.
    await tab.mouse.move(0, 0);
    // A teardown while the tab was set up closed it; a later attempt holds the surface now.
    if (generation !== this.generation) throw superseded();
    return tab;
  }

  private async sizeTab(tab: Tab): Promise<void> {
    await this.setup.sizeTab(tab.context, this.viewport);
  }

  // --- the app ---

  /**
   * `app.open(url)`: the shown tab navigates there and the step ends once it
   * loaded. A navigation a route made fail fails as `browser.goto`'s does:
   * with the error of the handler that threw, or as an action failure.
   */
  async open(url: string, operation: OperationContext): Promise<void> {
    this.failOnDialog();
    const tab = this.requireTab();
    const since = Date.now();
    await this.network.navigating(tab, () =>
      withBudget(operation, 'navigation', (budget) =>
        tab.exclusive(() =>
          tab.navigating(async () => {
            await this.navigateTab(tab, url, 'complete', budget, since);
            tab.keyboard.reset();
            tab.mouse.reset();
          }),
        ),
      ),
    );
    this.navigated(tab);
    await this.traceShown();
  }

  /** `app.back()`: the shown tab's previous history entry, once it loaded. */
  async back(operation: OperationContext): Promise<void> {
    this.failOnDialog();
    const tab = this.requireTab();
    await withBudget(operation, 'back', (budget) => tab.exclusive(() => tab.navigating(() => this.traverseHistory(tab, -1, budget))));
    await this.traceShown();
  }

  /**
   * Moves the tab `delta` entries through its history and waits until it
   * shows the entry it went to, loaded. The browser can answer the command
   * while the document being left still says `complete`, so that document is
   * marked first: the traversal happened once a document without the mark
   * shows, or a `popstate` in the marked one says it moved to an entry of its
   * own, which can have the same URL. Every read is bounded by the budget, so
   * a reply that never comes holds the tab no longer than the operation.
   */
  private async traverseHistory(tab: Tab, delta: number, budget: Budget): Promise<void> {
    const mark = randomUUID();
    const inSandbox = (functionDeclaration: string): Promise<string | undefined> =>
      this.connection()
        .send('script.callFunction', {
          functionDeclaration,
          target: { context: tab.context, sandbox: TRAVERSAL_SANDBOX },
          arguments: [{ type: 'string', value: mark }],
          awaitPromise: false,
          resultOwnership: 'none',
        })
        .then((answer) => (answer.type === 'success' && answer.result.type === 'string' ? answer.result.value : undefined));
    await withTimeout(inSandbox(MARK_DOCUMENT), Math.max(1, budget.waits.remaining()), () => new EngineError('OPERATION_TIMEOUT', 'the tab did not answer before its history was traversed', { retryable: false }));
    await budget.send(() => this.connection().send('browsingContext.traverseHistory', { context: tab.context, delta })).catch((cause: unknown) => {
      if (cause instanceof Error && /no such history entry/i.test(cause.message)) throw notActionable(`the tab has no page to go ${delta < 0 ? 'back' : 'forward'} to`);
      throw cause;
    });
    await pollCondition({
      deadline: budget.waits,
      signal: budget.operation.signal,
      negated: false,
      evaluate: async () => (await answerWithin(inSandbox(TRAVERSAL_STATE), budget.waits.remaining())) === 'complete',
      onTimeout: () => new EngineError('OPERATION_TIMEOUT', `the tab did not show its ${delta < 0 ? 'previous' : 'next'} page in time`, { retryable: false }),
    });
  }

  /** `app.restart()`: closes every tab of the attempt and opens a blank one, keeping cookies and storage. */
  async restart(operation: OperationContext): Promise<void> {
    this.failOnDialog();
    await withBudget(operation, 'app.restart', async (budget) => {
      const { generation } = this;
      const old = [...this.tabList];
      // Each command goes through the budget: once the step ended, nothing more reaches the browser.
      const tab = await budget.send(() => this.newTab(generation));
      // A teardown can land between the tab's last check and here: then a later attempt holds the surface.
      if (generation !== this.generation) throw superseded();
      try {
        // The step may have ended while the tab opened: then it shows nothing and keeps no tab the step did not finish.
        budget.check();
      } catch (cause) {
        await this.closeContext(tab).catch(() => undefined);
        throw cause;
      }
      this.shown = tab;
      this.history.shown(tab);
      for (const each of old) await budget.send(() => this.closeContext(each));
    });
  }

  /** `app.clearState()`: a fresh user context, with nothing of the attempt's cookies, storage, or tabs. */
  async reset(operation: OperationContext): Promise<void> {
    this.failOnDialog();
    await withBudget(operation, 'app.clearState', () => this.replaceUserContext());
  }

  /** Removes the attempt's user context with its tabs and opens a fresh one in its place. */
  private async replaceUserContext(): Promise<void> {
    const generation = (this.generation += 1);
    const old = this.userContext;
    for (const tab of this.tabList) {
      tab.closed = true;
      tab.forget();
    }
    this.tabList = [];
    this.shown = undefined;
    this.ownContexts.clear();
    this.userContext = undefined;
    // A removal that fails stays in `unremoved`, which the attempt's teardown asks again.
    if (old !== undefined) await this.removeUserContext(old).catch(() => undefined);
    await this.openUserContext(generation);
  }

  /** `resize`: the viewport of the shown tab and of every tab opened after it. */
  async resize(size: ViewportSize, operation: OperationContext): Promise<void> {
    this.viewport = size;
    await withBudget(operation, 'resize', async (budget) => {
      for (const tab of this.tabList) await budget.send(() => this.sizeTab(tab));
    });
    await this.traceShown();
  }

  private async closeContext(tab: Tab): Promise<void> {
    tab.closed = true;
    tab.forget();
    this.tabList = this.tabList.filter((each) => each !== tab);
    await this.connection()
      .send('browsingContext.close', { context: tab.context, promptUnload: false })
      .catch((cause: unknown) => {
        if (!closedTab(cause)) throw cause;
      });
  }

  // --- saved sessions ---

  /** `session.save`: the attempt's cookies and the storage of every origin its tabs and frames loaded. */
  async captureState(operation: OperationContext): Promise<EngineState> {
    const userContext = this.requireUserContext();
    const { generation } = this;
    return await withBudget(operation, 'state capture', () =>
      captureState(this.connection(), userContext, {
        contexts: this.tabList.filter((tab) => !tab.closed).map((tab) => tab.context),
        origins: [...this.touchedOrigins],
        browser: this.options.browser,
        tabs: {
          // A capture that outlived its budget opens no seed tab in a later attempt's context.
          open: async () => {
            if (generation !== this.generation) throw superseded();
            return await this.createContext(true);
          },
          close: async (context) => {
            await this.connection()
              .send('browsingContext.close', { context, promptUnload: false })
              .catch(() => undefined);
            this.ownContexts.delete(context);
          },
        },
      }),
    );
  }

  /** A restored session: a fresh user context with the snapshot's cookies and storage, replacing everything of the attempt's. */
  async restoreState(state: EngineState, operation: OperationContext): Promise<void> {
    const data = readState(state);
    await withBudget(operation, 'state restore', async () => {
      await this.replaceUserContext();
      const generation = this.generation;
      const userContext = this.requireUserContext();
      for (const { origin } of data.origins) this.touchedOrigins.add(origin);
      await restoreState(this.connection(), userContext, data, {
        // A restore that outlived its budget opens no seed tab in a later attempt's context.
        open: async () => {
          if (generation !== this.generation) throw superseded();
          return await this.createContext(true);
        },
        close: async (context) => {
          await this.connection()
            .send('browsingContext.close', { context, promptUnload: false })
            .catch(() => undefined);
          this.ownContexts.delete(context);
        },
      });
    });
  }

  // --- reading ---

  private readContext(): ReadContext {
    return {
      testIdAttribute: this.options.testIdAttribute,
      site: this.appInfo.site,
      reserveIds: (count) => {
        const first = this.nextId;
        this.nextId += count;
        return first;
      },
    };
  }

  private tabsFact(tab: Tab): EngineSnapshot['tabs'] {
    const active = this.tabList.indexOf(tab);
    return this.tabList.length > 1 && active >= 0 ? { count: this.tabList.length, active } : undefined;
  }

  /** Reads the shown tab's screen, with its pixels when asked. */
  async observe(operation: OperationContext, options?: EngineObserveOptions): Promise<EngineSnapshot> {
    this.failOnDialog();
    return await withBudget(operation, 'observe', async (budget) => {
      const tab = this.shown;
      if (tab === undefined || tab.closed) return { root: { ref: { id: ROOT_ID, revision: '' }, role: 'document' }, viewport: this.viewport ?? { width: 0, height: 0 } };
      return await observeShown(tab, { context: this.readContext(), deadline: Date.now() + budget.deadline.remaining(), tabs: this.tabsFact(tab), viewport: this.viewport, location: () => this.urlOf(tab) }, options);
    });
  }

  /** Finds the nodes a locator matches in the shown tab, handing the trace the screen it read. */
  async locate(expression: LocatorExpression, operation: OperationContext): Promise<readonly SemanticNode[]> {
    this.failOnDialog();
    return await withBudget(operation, 'locate', async (budget) => {
      const tab = this.shown;
      if (tab === undefined || tab.closed) return [];
      const { nodes, screen } = await locateInTab(tab, this.readContext(), expression, Date.now() + budget.deadline.remaining());
      const sink = this.attempt?.screen;
      if (sink !== undefined) {
        try {
          sink(screen);
        } catch {
          // The trace is evidence; a sink that throws never fails the step.
        }
      }
      return nodes;
    });
  }

  /** Hands the trace the screen an action left: bounded to a second, and never failing the action. */
  private async traceScreen(tab: Tab): Promise<void> {
    const sink = this.attempt?.screen;
    if (sink === undefined || tab.closed) return;
    try {
      const snapshot = await answerWithin(observeTab(tab, this.readContext(), Date.now() + TRACE_READ_MS), TRACE_READ_MS);
      if (snapshot !== undefined) sink(snapshot);
    } catch {
      // The trace is evidence; a read that fails or a sink that throws never fails the step.
    }
  }

  /** Hands the trace the screen the shown tab is left on, after a move of the session's (`open`, `back`, a tab switch or close, a resize), as after an action. */
  private async traceShown(): Promise<void> {
    const tab = this.shown;
    if (tab !== undefined) await this.traceScreen(tab);
  }

  /** After the attempt's first navigation, tells its environment line the user agent the page reports. */
  private navigated(tab: Tab): void {
    const attempt = this.attempt;
    if (this.userAgentTold || attempt === undefined || this.browser?.running !== true) return;
    this.userAgentTold = true;
    tellUserAgent(this.browser.connection, tab.context, attempt.environment);
  }

  // --- acting ---

  private actions(): ActionContext {
    return { projectRoot: this.projectRoot, remoteBrowser: this.remote !== undefined, home: (ref) => this.home(ref) };
  }

  /** Where a node of the attempt lives; stale when no tab of the attempt has it. */
  private home(ref: { readonly id: string }): NodeHome {
    if (ref.id === ROOT_ID) return this.requireTab().home(ROOT_ID);
    const tab = this.tabList.find((each) => each.owns(ref.id));
    if (tab === undefined) throw stale(`node ${ref.id} is in no open tab`);
    return tab.home(ref.id);
  }

  /** Fails the step that follows a dialog nothing answered, or whose handler failed. */
  failOnDialog(): void {
    const unhandled = this.dialogs.take();
    if (unhandled !== undefined) throw unhandled;
    this.network.failOnLatched();
  }

  private requireTab(): Tab {
    this.failOnDialog();
    const tab = this.shown;
    if (tab === undefined || tab.closed) throw invalidState('no tab is open');
    return tab;
  }

  /**
   * Every action goes through here: its input within the operation's budget,
   * one gesture at a time per tab, then, when an agent acts, the wait for a
   * navigation it started (`action-settle.ts`), then the screen it left for
   * the trace.
   */
  private async act(operation: OperationContext, label: string, tab: Tab, input: (budget: Budget) => Promise<void>): Promise<void> {
    const since = this.navigations.mark();
    const began = Date.now();
    await withBudget(operation, label, (budget) => tab.exclusive(() => input(budget)));
    if (operation.origin === 'agent' && this.options.settleMs > 0) await this.navigations.settle(tab.context, since, this.options.settleMs, operation.timeoutMs - (Date.now() - began), operation.signal);
    await this.traceScreen(tab);
  }

  /** Runs one action on a node, or on the page for its root. */
  async perform(ref: NodeRef, action: LocatorAction, operation: OperationContext): Promise<void> {
    this.failOnDialog();
    if (ref.id === ROOT_ID) {
      const tab = this.requireTab();
      if (action.kind === 'scrollIntoView') return;
      if (action.kind === 'swipe') return await this.act(operation, 'swipe', tab, (budget) => swipeTab(tab, action, budget));
      if (action.kind === 'scrollTo') return await this.act(operation, 'scrollTo', tab, (budget) => scrollTabTo(tab, action.edge, budget));
      throw notActionable(`the page takes swipe, scrollTo, and scrollIntoView only, not ${action.kind}; act on a node`);
    }
    const home = this.home(ref);
    await this.act(operation, action.kind, home.tab, (budget) => performOnNode(this.actions(), home, action, budget));
  }

  /** Runs one pointer action at a point of the shown tab's viewport. */
  async performAt(point: ViewportPoint, action: PointerAction, operation: OperationContext): Promise<void> {
    const tab = this.requireTab();
    await this.act(operation, action.kind, tab, (budget) => performAtPoint(tab, point, action, budget));
  }

  /** Types text into the shown tab's focused element. */
  async typeText(text: string, options: { readonly replace: boolean }, operation: OperationContext): Promise<void> {
    const tab = this.requireTab();
    await this.act(operation, 'keyboard.type', tab, (budget) => typeText(tab, text, options.replace, budget));
  }

  /** Presses one key chord in the shown tab. */
  async pressKey(key: string, operation: OperationContext): Promise<void> {
    const tab = this.requireTab();
    await this.act(operation, 'keyboard.press', tab, (budget) => pressKey(tab, key, budget));
  }

  /** The fixture's keyboard and mouse: input to the shown tab, taking its turn after the gestures before it. */
  async input(label: string, send: (tab: Tab, budget: Budget) => Promise<void>, operation: OperationContext): Promise<void> {
    const tab = this.requireTab();
    await this.act(operation, label, tab, (budget) => send(tab, budget));
  }

  // --- reads of one node ---

  /** Reads computed style properties of a node. */
  async readStyle(ref: NodeRef, properties: readonly ComputedStyleProperty[], operation: OperationContext): Promise<ComputedStyleValues> {
    const requested = validateComputedStyleProperties(properties);
    this.failOnDialog();
    const home = this.home(ref);
    return await withBudget(operation, 'read computed style', () => home.tab.op(home, 'readStyle', requested) as Promise<ComputedStyleValues>);
  }

  /** Measures how much of a node is inside its tab's viewport. */
  async viewportIntersection(ref: NodeRef, operation: OperationContext): Promise<ViewportIntersection> {
    this.failOnDialog();
    const home = this.home(ref);
    return await withBudget(operation, 'measure viewport intersection', () => home.tab.op(home, 'viewportIntersection'));
  }

  // --- tabs ---

  /** Shows the tab at `index`. */
  async switchTab(index: number, operation: OperationContext): Promise<void> {
    const tab = this.tabList[index];
    if (tab === undefined) throw noTab(index, this.tabList.length);
    await withBudget(operation, 'switch tab', async () => {
      // The engine acts on a tab by its context, so one the browser could not bring to the front can still be shown; one that closed cannot.
      await this.connection().send('browsingContext.activate', { context: tab.context }).catch(() => undefined);
      if (tab.closed) throw new TestError('ACTION_FAILED', `tab ${String(index + 1)} closed while it was being shown`);
      this.shown = tab;
      this.history.shown(tab);
    });
    await this.traceShown();
  }

  /** Closes the tab at `index`; its opener is shown next, else the tab shown most recently. */
  async closeTab(index: number, operation: OperationContext): Promise<void> {
    const tab = this.tabList[index];
    if (tab === undefined) throw noTab(index, this.tabList.length);
    if (this.tabList.length === 1) throw new TestError('ACTION_FAILED', 'the last open tab cannot be closed');
    await withBudget(operation, 'close tab', async () => {
      await this.closeContext(tab);
      if (this.shown === tab) this.shown = this.history.returnTo(tab, this.tabList);
      this.history.shown(this.shown);
    });
    await this.traceShown();
  }

  /** The attempt's open tabs, in the order they opened. */
  openTabs(): readonly Tab[] {
    return this.tabList;
  }

  /** The tab `screen` reads. */
  shownTab(): Tab {
    return this.requireTab();
  }

  /** Shows one of the attempt's tabs. */
  async showTab(tab: Tab, operation: OperationContext): Promise<void> {
    const index = this.tabList.indexOf(tab);
    if (index < 0) throw new TestError('ACTION_FAILED', 'the tab has closed');
    await this.switchTab(index, operation);
  }

  /** Opens a blank tab and shows it. */
  async openTab(operation: OperationContext): Promise<Tab> {
    return await withBudget(operation, 'new tab', async () => {
      const { generation } = this;
      const tab = await this.newTab(generation);
      // As in `restart`: a teardown after the tab's last check leaves nothing to show.
      if (generation !== this.generation) throw superseded();
      this.shown = tab;
      this.history.shown(tab);
      return tab;
    });
  }

  /** Closes one tab, any one: the shown one next is its opener, else the tab shown most recently. */
  async closeOne(tab: Tab, operation: OperationContext): Promise<void> {
    if (tab.closed) return;
    await withBudget(operation, 'close tab', async () => {
      await this.closeContext(tab);
      if (this.shown === tab) this.shown = this.history.returnTo(tab, this.tabList);
      this.history.shown(this.shown);
    });
  }

  /** Runs `trigger` and waits for a tab the app opens, then shows it. */
  async waitForPopup(trigger: () => Promise<void>, operation: OperationContext): Promise<Tab> {
    const before = new Set(this.tabList);
    const deadline = new Deadline(operation.timeoutMs);
    await trigger();
    let opened: Tab | undefined;
    await pollCondition({
      deadline,
      signal: operation.signal,
      negated: false,
      evaluate: () => {
        opened = this.tabList.find((tab) => !before.has(tab));
        return Promise.resolve(opened !== undefined);
      },
      onTimeout: () => new TestError('ACTION_FAILED', `no tab opened within ${operation.timeoutMs}ms`),
    });
    if (opened === undefined) throw invalidState('the tab was lost');
    this.shown = opened;
    this.history.shown(opened);
    return opened;
  }

  // --- what the fixture asks ---

  /** The project root, which a route's `fulfill({ path })` resolves against. */
  projectDir(): string {
    return this.projectRoot;
  }

  /** The browser's name and version. */
  identity(): { readonly name: string; readonly version: string } {
    if (this.browser === undefined) throw invalidState('the bidi engine was not initialized');
    return { name: this.browser.name, version: this.browser.version };
  }

  /** The URL a tab shows, as the browser reports it. */
  async urlOf(tab: Tab): Promise<string> {
    const { contexts } = await this.connection().send('browsingContext.getTree', { root: tab.context, maxDepth: 0 });
    return contexts[0]?.url ?? '';
  }

  /** `browser.goto()`: the tab navigates to `url` and the step ends once the page loaded (`complete`) or its DOM is parsed (`interactive`). */
  async navigate(tab: Tab, url: string, wait: 'complete' | 'interactive', operation: OperationContext): Promise<void> {
    this.failOnDialog();
    const since = Date.now();
    await withBudget(operation, 'browser.goto', (budget) =>
      tab.exclusive(() =>
        tab.navigating(async () => {
          await this.navigateTab(tab, url, wait, budget, since);
          tab.keyboard.reset();
          tab.mouse.reset();
        }),
      ),
    );
    this.navigated(tab);
  }

  /**
   * Navigates `tab` to `url` until `wait`, for `app.open` and `browser.goto`.
   * A navigation that turned into a download fails as Playwright's does
   * ("Download is starting"): Chromium aborts it, and Firefox answers it as
   * one that loaded without committing a document. A download the loaded
   * document starts while it loads is not the navigation's: the page loads,
   * and the download is reported as any other.
   */
  private async navigateTab(tab: Tab, url: string, wait: 'complete' | 'interactive', budget: Budget, since: number): Promise<void> {
    const connection = this.connection();
    const committed = new Set<string>();
    const note = (info: { readonly context: string; readonly navigation: string | null }): void => {
      if (info.context === tab.context && info.navigation !== null) committed.add(info.navigation);
    };
    const stop = [connection.on('browsingContext.domContentLoaded', note), connection.on('browsingContext.load', note), connection.on('browsingContext.fragmentNavigated', note)];
    try {
      let navigation: string | null;
      try {
        ({ navigation } = await budget.send(() => connection.send('browsingContext.navigate', { context: tab.context, url, wait })));
      } catch (cause) {
        if (await this.downloads.turnedIntoDownload(tab.context, since, cause)) throw downloadStarting(url, cause);
        throw unreachable(cause);
      }
      if (navigation !== null && committed.has(navigation)) return;
      if (await this.downloads.turnedIntoDownload(tab.context, since, undefined, 0, navigation ?? undefined)) throw downloadStarting(url, undefined);
    } finally {
      for (const each of stop) each();
    }
  }

  /** The title of the tab's document. */
  async titleOf(tab: Tab, operation: OperationContext): Promise<string> {
    return await withBudget(operation, 'title', async (budget) => {
      const answer = await budget.send(() =>
        this.connection().send('script.evaluate', { expression: 'document.title', target: { context: tab.context }, awaitPromise: false, resultOwnership: 'none' }),
      );
      return answer.type === 'success' && answer.result.type === 'string' ? answer.result.value : '';
    });
  }

  /** The URL the tab shows, within the operation's budget. */
  async currentUrl(tab: Tab, operation: OperationContext): Promise<string> {
    return await withBudget(operation, 'url', () => this.urlOf(tab));
  }

  /** `browser.reload()`: the tab's document loaded again. */
  async reload(tab: Tab, operation: OperationContext): Promise<void> {
    this.failOnDialog();
    await withBudget(operation, 'browser.reload', (budget) => tab.exclusive(() => tab.navigating(() => budget.send(() => this.connection().send('browsingContext.reload', { context: tab.context, wait: 'complete' })))));
  }

  /** `browser.back()` and `browser.forward()`: the tab's history entry `delta` away, once it loaded. */
  async traverse(tab: Tab, delta: number, operation: OperationContext): Promise<void> {
    this.failOnDialog();
    await withBudget(operation, delta < 0 ? 'browser.back' : 'browser.forward', (budget) => tab.exclusive(() => tab.navigating(() => this.traverseHistory(tab, delta, budget))));
  }

  /**
   * Runs test code in the tab's page behind the boundary of
   * `evaluationDeclaration` and answers the JSON text it resolved to, which
   * `decodeEvaluation` reads.
   */
  async evaluate(tab: Tab, declaration: string, arg: LocalValue, operation: OperationContext): Promise<string> {
    this.failOnDialog();
    return await withBudget(operation, 'browser.evaluate', async (budget) => {
      const answer = await budget.send(() =>
        this.connection().send('script.callFunction', {
          functionDeclaration: declaration,
          target: { context: tab.context },
          arguments: [arg],
          awaitPromise: true,
          resultOwnership: 'none',
          userActivation: true,
        }),
      );
      if (answer.type === 'exception') throw new TestError('EVALUATE_FAILED', `browser.evaluate: ${answer.exceptionDetails.text}`);
      const { result } = answer;
      if (result.type !== 'string') throw new TestError('EVALUATE_FAILED', 'page evaluation returned an unreadable result');
      return result.value;
    });
  }

  /** The attempt's cookies, as the browser stores them for its user context. */
  async cookies(operation: OperationContext): Promise<readonly BrowserCookie[]> {
    const userContext = this.requireUserContext();
    return await withBudget(operation, 'browser.cookies', async () => {
      const { cookies } = await this.connection().send('storage.getCookies', { partition: { type: 'storageKey', userContext } });
      return cookies.map((cookie) => ({
        name: cookie.name,
        value: cookie.value.type === 'string' ? cookie.value.value : Buffer.from(cookie.value.value, 'base64').toString('utf8'),
        domain: cookie.domain,
        path: cookie.path,
        httpOnly: cookie.httpOnly,
        secure: cookie.secure,
        ...sameSiteOf(cookie.sameSite, this.options.browser),
        ...(cookie.expiry === undefined ? {} : { expires: cookie.expiry }),
      }));
    });
  }

  /** Sets cookies in the attempt's user context. */
  async setCookies(cookies: readonly BrowserCookie[], operation: OperationContext): Promise<void> {
    const userContext = this.requireUserContext();
    await withBudget(operation, 'browser.setCookies', async (budget) => {
      for (const cookie of cookies) {
        await budget.send(() => this.connection().send('storage.setCookie', {
          partition: { type: 'storageKey', userContext },
          cookie: {
            name: cookie.name,
            value: { type: 'string', value: cookie.value },
            domain: cookie.domain,
            ...(cookie.path === undefined ? {} : { path: cookie.path }),
            ...(cookie.httpOnly === undefined ? {} : { httpOnly: cookie.httpOnly }),
            ...(cookie.secure === undefined ? {} : { secure: cookie.secure }),
            ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite === 'Strict' ? 'strict' : cookie.sameSite === 'Lax' ? 'lax' : 'none' }),
            ...(cookie.expires === undefined ? {} : { expiry: Math.round(cookie.expires) }),
          },
        }));
      }
    });
  }

  /** Deletes cookies of the attempt's user context: every one, or those listed. */
  async clearCookies(only: readonly BrowserCookie[] | undefined, operation: OperationContext): Promise<void> {
    const userContext = this.requireUserContext();
    await withBudget(operation, 'browser.clearCookies', async (budget) => {
      const partition = { type: 'storageKey', userContext } as const;
      if (only === undefined) {
        await budget.send(() => this.connection().send('storage.deleteCookies', { partition }));
        return;
      }
      for (const cookie of only) {
        await budget.send(() => this.connection().send('storage.deleteCookies', { partition, filter: { name: cookie.name, domain: cookie.domain, ...(cookie.path === undefined ? {} : { path: cookie.path }) } }));
      }
    });
  }

  private requireUserContext(): string {
    if (this.userContext === undefined) throw invalidState('the browser is used inside a test: no attempt is running');
    return this.userContext;
  }

  /** `browser.onDialog()`: answers the page's dialogs from now on, until what it returns is called. */
  onDialog(handler: DialogHandler): () => void {
    return this.dialogs.add(handler);
  }

  /** A fresh path under the attempt's artifacts, in `folder`, numbered with its screenshots: `name` gets the number. */
  artifactPath(folder: string, name: (counter: number) => string): { readonly relative: string; readonly absolute: string } {
    const attempt = this.attempt;
    if (attempt === undefined) throw invalidState('an artifact is written inside a test');
    this.artifactCounter += 1;
    const relative = path.posix.join(folder, name(this.artifactCounter));
    const absolute = path.join(attempt.artifactsDir, relative);
    mkdirSync(path.dirname(absolute), { recursive: true });
    return { relative, absolute };
  }

  // --- video ---

  /** Starts recording the shown tab, and whichever tab is shown after it, into the attempt's artifacts. */
  async startVideo(operation: OperationContext): Promise<void> {
    const attempt = this.attempt;
    if (attempt === undefined) throw invalidState('a video is recorded inside a test');
    if (this.recorder !== undefined) throw invalidState('a video is already recording');
    const ffmpeg = await ensureFfmpeg(this.env, operation.signal);
    const connection = this.connection();
    // A teardown while ffmpeg was found: the attempt it was for has ended.
    if (this.attempt !== attempt || this.recorder !== undefined) throw invalidState('the attempt ended while its video started');
    this.recordings += 1;
    const relative = `video/video${this.recordings === 1 ? '' : `-${String(this.recordings)}`}.webm`;
    const { size, quality } = this.options.screencast ?? {};
    const recorder = new Recorder(ffmpeg, { connection, shown: () => this.shown, screencast: this.options.browser === 'chromium' }, attempt.artifactsDir, relative, size ?? this.viewport ?? (await this.windowViewport()), quality);
    this.recorder = recorder;
    recorder.start();
  }

  /** The shown tab's viewport as the window sizes it (`viewport: null`), measured in the page; the default size when no tab answers. */
  private async windowViewport(): Promise<ViewportSize> {
    const tab = this.shown;
    if (tab !== undefined && !tab.closed) {
      const answer = await answerWithin(
        this.connection().send('script.evaluate', { expression: '[innerWidth, innerHeight]', target: { context: tab.context }, awaitPromise: false, resultOwnership: 'none' }),
        TRACE_READ_MS,
      ).catch(() => undefined);
      if (answer?.type === 'success' && answer.result.type === 'array') {
        const [width, height] = (answer.result.value ?? []).map((each) => (each.type === 'number' && typeof each.value === 'number' ? each.value : 0));
        if (width !== undefined && height !== undefined && width > 0 && height > 0) return { width, height };
      }
    }
    return DEFAULT_WINDOW;
  }

  /** Stops the recording and returns its file: one segment, or none when no tab was shown. */
  async stopVideo(_operation: OperationContext): Promise<readonly VideoSegment[]> {
    const recorder = this.recorder;
    this.recorder = undefined;
    return recorder === undefined ? [] : await recorder.stop();
  }

  // --- pixels ---

  /** Writes the shown tab's screenshot into the attempt's artifacts. */
  async screenshot(label: string | undefined, operation: OperationContext, options?: EngineScreenshotOptions): Promise<string> {
    const tab = this.requireTab();
    const attempt = this.attempt;
    if (attempt === undefined) throw invalidState('a screenshot is taken inside a test');
    return await withBudget(operation, 'screenshot', async (budget) => {
      this.artifactCounter += 1;
      return await screenshotFile(tab, attempt.artifactsDir, screenshotName(this.artifactCounter, label), options, Date.now() + budget.waits.remaining());
    });
  }
}

/** A cookie, as the fixture reads and writes it. */
export interface BrowserCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path?: string;
  /** Seconds since the epoch; absent for a session cookie. */
  readonly expires?: number;
  readonly httpOnly?: boolean;
  readonly secure?: boolean;
  readonly sameSite?: 'Strict' | 'Lax' | 'None';
}

/** A navigation failure with the browser's words for nothing listening said the way the runner's hint reads them. */
function unreachable(cause: unknown): unknown {
  if (!(cause instanceof Error)) return cause;
  for (const [pattern, word] of UNREACHABLE) {
    if (pattern.test(cause.message)) return new EngineError('ENGINE_FAILURE', `navigation failed: ${word} (${cause.message.split('\n')[0]})`, { retryable: false, cause });
  }
  return cause;
}

/** The failure of work that outlived its operation: a newer attempt, or a newer clear of its state, holds the browser now. */
/** A tab the step named by its 0-based index is not open; the message counts from 1, as the web engine's does, so the model reads one numbering. */
function noTab(index: number, open: number): TestError {
  return new TestError('ACTION_FAILED', `there is no tab ${String(index + 1)}: ${String(open)} tab${open === 1 ? ' is' : 's are'} open`);
}

function superseded(): EngineError {
  return invalidState("the attempt's browser context was replaced while a fresh one opened");
}

/**
 * Whether a path names a file this process may run: on Windows, a file that
 * opens with the `MZ` signature of an executable, which a shortcut or a
 * script does not, as `@e2e-dev/electron` checks it.
 */
function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform !== 'win32') {
      accessSync(file, constants.X_OK);
      return true;
    }
    const handle = openSync(file, 'r');
    try {
      const signature = Buffer.alloc(2);
      return readSync(handle, signature, 0, 2, 0) === 2 && signature.toString('latin1') === 'MZ';
    } finally {
      closeSync(handle);
    }
  } catch {
    return false;
  }
}
