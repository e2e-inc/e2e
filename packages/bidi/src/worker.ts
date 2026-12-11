/**
 * The worker scope of the BiDi engine: one browser, launched in `start` and
 * shared by every handle `open` makes, each a user context of its own with
 * no cookies, storage, or tabs of another. The browser reports every user
 * context's events on its one connection; the worker routes each to the
 * handle whose user context or tab it names.
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  EngineError,
  raceAbort,
  type EngineApp,
  type EngineDisposeOptions,
  type EngineOpenOptions,
  type EngineSessionHandle,
  type EngineStartOptions,
  type EngineWorker,
} from '@e2e-dev/core/engine';
import { invalidState, unsupported } from './errors.ts';
import type { BidiExtension } from './fixtures.ts';
import { sessionHandle } from './handle.ts';
import { ensureBrowser, installedExecutable, pinnedVersion } from './install/index.ts';
import { launchBrowser, type LaunchedBrowser } from './launch/launch.ts';
import type { ResolvedBidiOptions } from './options.ts';
import { Foreground } from './foreground.ts';
import { BidiError } from './protocol/connection.ts';
import { RemoteBrowsers, type OwnedBrowser } from './remote.ts';
import { BidiSurface } from './surface.ts';

/** How long launching the browser and opening its session may take. */
const LAUNCH_TIMEOUT_MS = 60_000;

/** The events the worker follows, for every user context. */
const EVENTS: [string, ...string[]] = [
  'browsingContext.contextCreated',
  'browsingContext.contextDestroyed',
  'browsingContext.userPromptOpened',
  'browsingContext.navigationStarted',
  'browsingContext.load',
  'log.entryAdded',
];

/** What a browser may lack; each is subscribed on its own, and one it refuses leaves its feature out. */
const OPTIONAL_EVENTS: readonly (readonly [string, ...string[]])[] = [
  // A file chooser a control opens, which `setInputFiles` waits for.
  ['input.fileDialogOpened'],
  // A request that failed or was answered with an error status, for the handle's log.
  ['network.fetchError', 'network.responseCompleted'],
];

export class BidiWorker implements EngineWorker<BidiExtension> {
  private browser: LaunchedBrowser | undefined;
  private relaunching: Promise<void> | undefined;
  private stopListening: (() => void)[] = [];
  private readonly handles = new Set<BidiSurface>();
  /** Every handle opening or open, in the order each began: only the first on a shared browser records through the provider. */
  private readonly members = new Set<BidiSurface>();
  /** User contexts asked to go that the browser has not confirmed gone: their tabs may still run, so every teardown asks again. */
  private readonly unremoved = new Set<string>();
  /** Pending user-context removals retained per remote browser instance so reattaching to the same Chrome cleans them up without touching replacement browsers. */
  private readonly unremovedByInstance = new Map<string, Set<string>>();
  /** Reserves the single persistent handle slot while `attachForHandle` is in flight for `connect.reconnectEndpoint`. */
  private persistentHandleReserved = false;
  private disposed = false;
  /** Aborted by `dispose`, so a relaunch under way stops rather than outlive the worker. */
  private readonly closing = new AbortController();
  /**
   * The front of the browser's window, one for every handle: the tabs of
   * all user contexts share it, so a gesture on one handle's tab and a call
   * that shows another's take turns across handles.
   */
  readonly foreground: Foreground;

  private constructor(
    readonly options: ResolvedBidiOptions,
    readonly app: EngineApp,
    readonly projectRoot: string,
    private readonly launch: (signal: AbortSignal) => Promise<LaunchedBrowser>,
    readonly remote?: RemoteBrowsers,
  ) {
    this.foreground = new Foreground(options.browser === 'firefox');
  }

  /** Launches the worker's browser (or attaches to a remote one): the pinned build, `executablePath`, a provider's lease, or `connect`. */
  static async start(options: ResolvedBidiOptions, start: EngineStartOptions<unknown>): Promise<BidiWorker> {
    const notice = (message: string): void => start.onEvent({ type: 'notice', message });
    if (options.remote !== undefined) {
      const remote = new RemoteBrowsers(options.remote, start.worker, notice);
      const launch = (signal: AbortSignal): Promise<LaunchedBrowser> => remote.attachShared(signal);
      const worker = new BidiWorker(options, start.app, start.projectRoot, launch, remote);
      if (!remote.perAttempt) {
        try {
          await worker.run(() => launch(start.signal), start.signal);
        } catch (cause) {
          await worker.dispose({ signal: AbortSignal.timeout(LAUNCH_TIMEOUT_MS) }).catch(() => undefined);
          throw cause;
        }
      }
      return worker;
    }
    const executable =
      options.executablePath !== undefined
        ? path.resolve(start.projectRoot, options.executablePath)
        : (installedExecutable(options.browser, start.headed, process.env) ?? (await ensureBrowser(options.browser, start.headed, { env: process.env, log: notice, signal: start.signal })));
    const launch = (signal: AbortSignal): Promise<LaunchedBrowser> =>
      launchBrowser({ browser: options.browser, executable, headed: start.headed, args: options.args, env: process.env, timeoutMs: LAUNCH_TIMEOUT_MS, signal });
    const worker = new BidiWorker(options, start.app, start.projectRoot, launch);
    const browser = await worker.run(() => launch(start.signal), start.signal);
    if (options.executablePath === undefined && !browser.version.startsWith(pinnedVersion(options.browser).split('.')[0]!)) {
      notice(`${options.browser} reports version ${browser.version}`);
    }
    return worker;
  }

  /** The browser's name and version. */
  identity(): { readonly name: string; readonly version: string } {
    if (this.browser === undefined) throw invalidState('the browser is not running');
    return { name: this.browser.name, version: this.browser.version };
  }

  /** The browser's connection, while it runs. */
  connection(): LaunchedBrowser['connection'] {
    if (this.browser === undefined) throw invalidState('the browser is not running');
    if (!this.browser.running) throw new EngineError('INVALID_STATE', `the browser is no longer running${this.browser.lostReason === undefined ? '' : `: ${this.browser.lostReason}`}`, { retryable: false });
    return this.browser.connection;
  }

  /** Opens one handle over a fresh surface (`openSurface`). */
  async open(options: EngineOpenOptions): Promise<EngineSessionHandle<BidiExtension>> {
    return sessionHandle(await this.openSurface(options));
  }

  /**
   * Opens one surface: a fresh user context with its first tab. A browser
   * that went away (it crashed, or its connection closed) is launched again
   * first; the handles it took down stay failed.
   */
  async openSurface(options: EngineOpenOptions): Promise<BidiSurface> {
    if (this.disposed) throw invalidState('the worker has closed');
    if (options.basicAuth !== undefined) throw unsupported('a bidi() target sends no HTTP Basic credentials yet: remove app.basicAuth');
    const handleId = randomUUID();
    let own: OwnedBrowser | undefined;
    let reservedPersistent = false;
    if (this.remote?.perAttempt === true) {
      if (this.remote.singlePersistentHandle) {
        if (this.persistentHandleReserved || this.members.size > 0) {
          throw unsupported(
            'bidi({ connect: { reconnectEndpoint } }) drives one persistent browser per worker, and a handle is already open on it: close it before opening another context',
          );
        }
        this.persistentHandleReserved = true;
        reservedPersistent = true;
      }
      const openSignal = AbortSignal.any([options.signal, this.closing.signal]);
      try {
        own = await this.remote.attachForHandle(handleId, openSignal);
      } catch (cause) {
        if (reservedPersistent) this.persistentHandleReserved = false;
        if (this.disposed) throw invalidState('the worker has closed');
        throw cause;
      }
      if (this.disposed) {
        if (reservedPersistent) this.persistentHandleReserved = false;
        await own.browser.close().catch(() => undefined);
        if (own.lease !== undefined) await this.remote.releaseLease(own.lease, AbortSignal.timeout(5_000)).catch(() => undefined);
        throw invalidState('the worker has closed');
      }
    } else {
      await raceAbort(() => this.ensureRunning(), options.signal, 'relaunching the browser');
      if (this.disposed) throw invalidState('the worker has closed');
    }
    const recordVideo = this.remote?.records === true && (own !== undefined || this.members.size === 0);
    const surface = new BidiSurface(this, options, { handleId, ...(own === undefined ? {} : { own }), recordVideo });
    this.members.add(surface);
    this.handles.add(surface);
    if (reservedPersistent) this.persistentHandleReserved = false;
    try {
      await raceAbort(() => surface.open(AbortSignal.any([options.signal, this.closing.signal])), options.signal, 'opening a browser context');
      // A dispose that ran while this opened has closed the browser under it: nothing to hand out.
      if (this.disposed) throw invalidState('the worker has closed');
    } catch (cause) {
      // Bumps the handle's generation, so an open still under way removes what it made.
      await surface.dispose({ signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
      throw cause;
    }
    return surface;
  }

  /** Closes every handle still open, then the browser and any lease this worker acquired. */
  async dispose(options: EngineDisposeOptions): Promise<void> {
    this.disposed = true;
    this.closing.abort(invalidState('the worker has closed'));
    // A relaunch that launched anyway closes its own browser (`run`); this waits for that, within the dispose's signal.
    const relaunching = this.relaunching;
    if (relaunching !== undefined) await raceAbort(relaunching, options.signal, 'stopping a browser relaunch').catch(() => undefined);
    let failure: { cause: unknown } | undefined;
    const handleResults = await Promise.allSettled([...this.handles].map((handle) => handle.dispose(options)));
    for (const result of handleResults) {
      if (result.status === 'rejected') failure ??= { cause: result.reason };
    }
    const afterHandles: (() => Promise<unknown>)[] = [
      async () => {
        this.stopFollowing();
        this.unremovedByInstance.clear();
        const browser = this.browser;
        this.browser = undefined;
        await browser?.close();
      },
      async () => this.remote?.dispose(options),
    ];
    for (const task of afterHandles) {
      try {
        await task();
      } catch (cause) {
        failure ??= { cause };
      }
    }
    if (failure !== undefined) throw failure.cause;
  }

  /**
   * Whether a gesture must bring its tab to the front first: on Firefox,
   * which sends pointer input to the tab in front, once the worker's
   * handles hold more than one tab between them.
   */
  sharesFront(): boolean {
    if (this.options.browser !== 'firefox') return false;
    let tabs = 0;
    for (const handle of this.handles) {
      tabs += handle.openTabs().length;
      if (tabs > 1) return true;
    }
    return false;
  }

  /** Forgets a handle that closed. */
  release(handle: BidiSurface): void {
    this.members.delete(handle);
    this.handles.delete(handle);
  }

  /** Makes a user context. */
  async createUserContext(): Promise<string> {
    const { userContext } = await this.connection().send('browser.createUserContext', {});
    return userContext;
  }

  /**
   * Removes a user context with its tabs. It stays in `unremoved` until the
   * browser confirms, so a removal that failed or timed out is asked again at
   * the next teardown instead of leaving its tabs running unseen.
   */
  async removeUserContext(userContext: string): Promise<void> {
    this.unremoved.add(userContext);
    try {
      await this.connection().send('browser.removeUserContext', { userContext });
    } catch (cause) {
      if (!(cause instanceof BidiError && cause.error === 'no such user context')) throw cause;
    }
    this.unremoved.delete(userContext);
  }

  /** Asks again for every user context an earlier removal left, and for `userContext`, within `signal`. */
  async removeUserContexts(userContext: string | undefined, signal: AbortSignal): Promise<void> {
    if (userContext !== undefined) this.unremoved.add(userContext);
    if (this.unremoved.size === 0 || this.browser?.running !== true) return;
    const removals = Promise.allSettled([...this.unremoved].map((each) => this.removeUserContext(each)));
    await raceAbort(removals, signal, 'removing the user context').catch(() => undefined);
  }

  /** Launches a browser and follows its events; a browser whose events cannot be followed is closed again. */
  private async run(launch: () => Promise<LaunchedBrowser>, signal: AbortSignal): Promise<LaunchedBrowser> {
    const browser = await launch();
    // A launch or relaunch that finished after the worker was disposed: its browser is no one's to close but this.
    if (this.disposed) {
      await browser.close();
      throw invalidState('the worker has closed');
    }
    this.browser = browser;
    try {
      await this.follow(browser, signal);
      if (this.disposed) throw invalidState('the worker has closed');
    } catch (cause) {
      this.stopFollowing();
      await browser.close();
      this.browser = undefined;
      throw cause;
    }
    return browser;
  }

  /**
   * Launches the browser again when it went away, once for every caller that
   * finds it gone. A relaunch under way is awaited before the browser is
   * read: it runs as soon as it is launched, before its events are followed,
   * and a handle opened then would miss its first tab's.
   */
  private async ensureRunning(): Promise<void> {
    if (this.relaunching !== undefined) await this.relaunching;
    if (this.browser?.running === true) return;
    this.relaunching ??= (async () => {
      const gone = this.browser;
      this.stopFollowing();
      await gone?.close();
      this.browser = undefined;
      if (gone?.instanceId !== undefined && this.unremoved.size > 0) {
        const saved = this.unremovedByInstance.get(gone.instanceId) ?? new Set<string>();
        for (const id of this.unremoved) saved.add(id);
        this.unremovedByInstance.set(gone.instanceId, saved);
      }
      this.unremoved.clear();
      // The launch has its own timeout, and this bounds it as a whole.
      const relaunchSignal = AbortSignal.any([this.closing.signal, AbortSignal.timeout(LAUNCH_TIMEOUT_MS * 2)]);
      const next = await this.run(() => this.launch(relaunchSignal), relaunchSignal);
      if (next.instanceId !== undefined) {
        const pending = this.unremovedByInstance.get(next.instanceId);
        if (pending !== undefined) {
          this.unremovedByInstance.delete(next.instanceId);
          for (const id of pending) this.unremoved.add(id);
          await this.removeUserContexts(undefined, AbortSignal.any([this.closing.signal, AbortSignal.timeout(5_000)]));
        }
      }
    })().finally(() => {
      this.relaunching = undefined;
    });
    await this.relaunching;
  }

  private stopFollowing(): void {
    for (const stop of this.stopListening) stop();
    this.stopListening = [];
  }

  /** The open handle a browsing context belongs to: a tab of its own, or a frame in one. */
  private owner(context: string | null | undefined): BidiSurface | undefined {
    if (context === null || context === undefined) return undefined;
    for (const handle of this.handles) if (handle.holds(context)) return handle;
    return undefined;
  }

  /** Subscribes to the events the worker follows and routes each to the handle it concerns. */
  private async follow(browser: LaunchedBrowser, signal: AbortSignal): Promise<void> {
    this.stopListening.push(...(await subscribeBrowser(browser, { owner: (context) => this.owner(context), handles: () => this.handles }, signal)));
  }

  /** Subscribes to the events of a handle's own browser and routes them to that handle alone. */
  followOwn(browser: LaunchedBrowser, surface: BidiSurface, signal: AbortSignal): Promise<(() => void)[]> {
    return subscribeBrowser(
      browser,
      {
        owner: (context) => (context !== null && context !== undefined && surface.holds(context) ? surface : undefined),
        handles: () => [surface],
      },
      signal,
    );
  }
}

/** Subscribes to the BiDi events the engine follows and routes each to its handle. */
async function subscribeBrowser(
  browser: LaunchedBrowser,
  route: { readonly owner: (context: string | null | undefined) => BidiSurface | undefined; readonly handles: () => Iterable<BidiSurface> },
  signal: AbortSignal,
): Promise<(() => void)[]> {
  const { connection } = browser;
  await raceAbort(() => connection.send('session.subscribe', { events: EVENTS }), signal, 'subscribing to browser events');
  for (const events of OPTIONAL_EVENTS) {
    await raceAbort(() => connection.send('session.subscribe', { events: [...events] }), signal, 'subscribing to browser events').catch((cause: unknown) => {
      if (signal.aborted) throw cause;
    });
  }
  return [
    connection.on('browsingContext.contextCreated', (info) => {
      if (info.parent !== null && info.parent !== undefined) {
        route.owner(info.parent)?.frameCreated(info.parent, info.context);
        return;
      }
      for (const handle of route.handles()) handle.tabCreated({ context: info.context, url: info.url, userContext: info.userContext });
    }),
    connection.on('browsingContext.contextDestroyed', (info) => {
      for (const handle of route.handles()) handle.contextDestroyed(info.context);
    }),
    connection.on('browsingContext.userPromptOpened', (info) => {
      route.owner(info.context)?.promptOpened({
        type: info.type,
        message: info.message,
        defaultValue: info.defaultValue ?? '',
        answer: async (accept, text) => {
          await connection.send('browsingContext.handleUserPrompt', { context: info.context, accept, ...(text === undefined ? {} : { userText: text }) });
        },
      });
    }),
    connection.on('browsingContext.navigationStarted', (info) => {
      route.owner(info.context)?.navigationStarted(info.context, info.navigation);
    }),
    connection.on('browsingContext.load', (info) => {
      route.owner(info.context)?.loaded(info.context, info.navigation, info.url);
    }),
    connection.on('log.entryAdded', (entry) => {
      route.owner(entry.source.context)?.logged({ type: entry.type, level: entry.level, text: entry.text ?? '' });
    }),
    connection.on('network.fetchError', (event) => {
      route.owner(event.context)?.emit({ type: 'network', method: event.request.method, url: event.request.url, error: event.errorText });
    }),
    connection.on('network.responseCompleted', (event) => {
      if (event.response.status < 400) return;
      route.owner(event.context)?.emit({ type: 'network', method: event.request.method, url: event.request.url, status: event.response.status });
    }),
    connection.onClose((reason) => {
      for (const handle of route.handles()) handle.browserLost(reason);
    }),
  ];
}
