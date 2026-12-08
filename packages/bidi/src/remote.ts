/**
 * Browsers the engine attaches to instead of launching: hosted ones a
 * `BrowserProvider` leases (`bidi({ browser: provider })`), or one the
 * `connect` resolvers name. Either is Chromium reached over its DevTools
 * endpoint through the chromium-bidi mapper.
 *
 * Two shapes. Shared: one browser per worker, attached in `init` and again
 * at the start of an attempt that finds it gone, each attempt in a user
 * context of its own (a provider's `worker` scope, `connect` alone). Per
 * attempt: a fresh browser each attempt, attached in `startAttempt` and
 * detached in `endAttempt`, which reattaches to the same browser when the
 * link drops mid-attempt (a provider's `attempt` scope, with the lease's
 * `reconnectEndpoint`, or `connect` with `reconnectEndpoint`).
 */

import {
  asBrowserProvider,
  ConfigurationError,
  EngineError,
  LeasedBrowsers,
  rejectUnknownKeys,
  type BrowserProvider,
  type CdpTarget,
  type EngineAttemptContext,
  type EngineCleanupContext,
  type EngineDoctorCheck,
  type EngineFinishInfo,
  type EngineInitInfo,
  type EnginePrepareInfo,
  type EnginePrepareResult,
  type LeaseDownloads,
  type LeaseRecording,
} from '@e2e-dev/core/engine';
import { attachBrowser } from './launch/attach.ts';
import type { LaunchedBrowser } from './launch/launch.ts';

/** Resolves a CDP endpoint, a `ws://`, `wss://`, or `http://` DevTools URL, alone or with its handshake headers. */
export type CdpEndpointResolver = (signal: AbortSignal) => string | CdpTarget | Promise<string | CdpTarget>;

/**
 * `bidi({ connect })`: attach to a Chromium that runs elsewhere over its
 * DevTools endpoint instead of launching one, as `web({ connect })` does.
 */
export interface BidiConnectOptions {
  /**
   * Resolves the endpoint to attach to. Called once per worker in `init`,
   * and again at the start of an attempt that finds the browser gone. With
   * `reconnectEndpoint`, called at every attempt start for a fresh browser
   * of the attempt's own instead. `signal` aborts when the init or attempt
   * that needs the browser is cancelled or runs out of time.
   */
  readonly cdpEndpoint: CdpEndpointResolver;
  /**
   * Opts into a browser per attempt: `cdpEndpoint` provisions one at each
   * attempt start, and this resolver names the same browser again after the
   * connection to it drops mid-attempt, so the attempt carries on in the
   * tabs it had. A command in flight when it dropped fails and is never
   * sent again. The host owns the browser's cleanup.
   */
  readonly reconnectEndpoint?: CdpEndpointResolver | undefined;
}

/** How long attaching, endpoint to an open session, may take; the same budget a launch has. */
const ATTACH_TIMEOUT_MS = 60_000;

/** Reads what a resolver gave as a target, refusing an empty endpoint and one that arrived after its caller gave up. */
async function resolveTarget(resolve: CdpEndpointResolver, source: string, signal: AbortSignal): Promise<CdpTarget> {
  if (signal.aborted) throw cancelled();
  let resolved: unknown;
  try {
    resolved = await resolve(signal);
  } catch (cause) {
    if (signal.aborted) throw cancelled();
    if (cause instanceof EngineError) throw cause;
    throw new EngineError('ENGINE_FAILURE', `${source} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { retryable: false, cause });
  }
  if (signal.aborted) throw cancelled();
  const target = typeof resolved === 'string' ? { endpoint: resolved } : (resolved as Partial<CdpTarget> | null | undefined);
  if (typeof target?.endpoint !== 'string' || target.endpoint.trim() === '') {
    throw new EngineError('ENGINE_FAILURE', `${source} resolved to an empty CDP endpoint`, { retryable: false });
  }
  return { endpoint: target.endpoint, ...(target.headers === undefined ? {} : { headers: target.headers }) };
}

function cancelled(): EngineError {
  return new EngineError('CANCELLED', 'browser connect cancelled', { retryable: false });
}

/** Where the engine's browsers come from when it does not launch them. */
export class RemoteBrowsers {
  /** The provider's leases on both sides of the worker boundary, when a provider supplies the browsers. */
  private readonly leases: LeasedBrowsers | undefined;
  /** The `connect` resolvers, when they name the browsers. */
  private readonly connect: BidiConnectOptions | undefined;
  /** Names the source in messages and in `e2e doctor`. */
  readonly label: string;
  /** Whether the provider records its browsers, in place of the engine's own video. */
  readonly records: boolean;

  constructor(
    source: { readonly provider: BrowserProvider } | { readonly connect: BidiConnectOptions },
  ) {
    if ('provider' in source) {
      this.records = typeof source.provider.record === 'function';
      this.leases = new LeasedBrowsers(source.provider, 'bidi');
      this.label = `browser provider "${source.provider.name}"`;
      this.connect = undefined;
    } else {
      this.records = false;
      this.leases = undefined;
      this.connect = source.connect;
      this.label = 'connect.cdpEndpoint';
    }
  }

  /** Whether a provider leases the browsers, rather than the `connect` resolvers naming them. */
  get leased(): boolean {
    return this.leases !== undefined;
  }

  /** Whether every attempt attaches to a browser of its own, instead of a user context on the worker's browser. */
  get perAttempt(): boolean {
    return this.connect?.reconnectEndpoint !== undefined || this.leases?.scope === 'attempt';
  }

  /** Leases the run's browsers in `worker` scope, once per run before any worker; a `connect` has nothing to prepare. */
  async prepare(info: EnginePrepareInfo): Promise<EnginePrepareResult | void> {
    if (this.leases !== undefined) return this.leases.prepare(info);
  }

  /** Releases what `prepare` leased, and sweeps what a worker that died left. */
  async finish(info: EngineFinishInfo): Promise<void> {
    await this.leases?.finish(info);
  }

  /** The `e2e doctor` line: nothing to install on this machine. */
  doctorCheck(): EngineDoctorCheck {
    return { id: 'browser', status: 'skip', message: this.leases === undefined ? 'the browser is attached over CDP' : `browsers come from the "${this.leases.name}" provider` };
  }

  /** Reads the worker's lease, in `worker` scope, from what `prepare` handed over. */
  init(info: EngineInitInfo): void {
    this.leases?.init(info);
  }

  /**
   * Attaches the worker's shared browser: the `connect` resolver's, or the
   * worker's lease, a replacement the worker leases itself after the first.
   */
  async attachShared(signal: AbortSignal): Promise<LaunchedBrowser> {
    const leases = this.leases;
    const target = leases === undefined ? await resolveTarget(this.connect!.cdpEndpoint, 'connect.cdpEndpoint', signal) : await leases.endpoint(signal);
    return this.attach(target, undefined, signal);
  }

  /** Attaches the attempt's own browser, leased or provisioned for it, which reattaches to the same browser after a drop. */
  async attachForAttempt(context: EngineAttemptContext): Promise<LaunchedBrowser> {
    const leases = this.leases;
    if (leases !== undefined) {
      const lease = await leases.startAttempt(context);
      const target = await leases.cdpTarget(lease, context.signal);
      return this.attach(target, (signal) => leases.cdpTarget(lease, signal, lease.reconnectEndpoint ?? lease.cdpEndpoint), context.signal);
    }
    const connect = this.connect!;
    const reconnect = connect.reconnectEndpoint!;
    const target = await resolveTarget(connect.cdpEndpoint, 'connect.cdpEndpoint', context.signal);
    return this.attach(target, (signal) => resolveTarget(reconnect, 'connect.reconnectEndpoint', signal), context.signal);
  }

  /** Releases the attempt's lease, when it has one; safe after an attempt that never got a browser. */
  async endAttempt(context: EngineCleanupContext): Promise<void> {
    await this.leases?.endAttempt(context);
  }

  /** Releases a replacement lease the worker acquired itself. */
  async dispose(context: EngineCleanupContext): Promise<void> {
    await this.leases?.dispose(context);
  }

  /** How the attempt records its browser when the provider records it; undefined otherwise. */
  recorder(attemptId: string): ((signal: AbortSignal) => Promise<LeaseRecording>) | undefined {
    return this.leases?.recorder(attemptId);
  }

  /** The downloads of the leased browser, read through the provider, when it serves them: what `browser.waitForDownload` reads a remote browser's files with. */
  downloads(): LeaseDownloads | undefined {
    return this.leases?.downloads();
  }

  private async attach(target: CdpTarget, reconnect: ((signal: AbortSignal) => Promise<CdpTarget>) | undefined, signal: AbortSignal): Promise<LaunchedBrowser> {
    const browser = await attachBrowser({ target, reconnect, source: this.label, timeoutMs: ATTACH_TIMEOUT_MS, signal });
    if (signal.aborted) {
      await browser.close().catch(() => undefined);
      throw cancelled();
    }
    return browser;
  }
}

/** Where `bidi()` gets its browsers when it does not launch them: a provider's leases, or the `connect` resolvers. */
export type RemoteSource = { readonly provider: BrowserProvider } | { readonly connect: BidiConnectOptions };

/** The options `resolveRemoteSource` reads. */
interface SourceOptions {
  readonly browser?: unknown;
  readonly connect?: unknown;
  readonly executablePath?: unknown;
  readonly args?: unknown;
  readonly webmcp?: unknown;
}

/** Names a value's kind for a config error without echoing it: a CDP URL can carry a session token. */
function kindOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  const type = typeof value;
  return type === 'object' ? 'an object' : `a ${type}`;
}

/**
 * Checks where `bidi()` gets its browser, at config load, and returns the
 * remote source when it does not launch one: a provider object in
 * `browser`, or `connect`. Refuses WebKit, which has no WebDriver BiDi
 * endpoint, two sources at once, Firefox with either (both speak CDP), and
 * the launch settings beside them.
 */
export function resolveRemoteSource(options: SourceOptions): RemoteSource | undefined {
  const { browser, connect } = options;
  if (browser === 'webkit') {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "bidi({ browser: 'webkit' }) is not available: WebKit has no WebDriver BiDi endpoint for the engine to drive; use web({ browser: 'webkit' }) from @e2e-dev/web for WebKit",
    );
  }
  const provider = typeof browser === 'object' && browser !== null && !Array.isArray(browser) ? asBrowserProvider(browser, 'bidi') : undefined;
  if (provider !== undefined && connect !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', `bidi({ browser, connect }) names two browser sources; browser provider "${provider.name}" leases its own browsers, so remove connect`);
  }
  if (connect !== undefined) validateConnect(connect);
  if (connect !== undefined && browser === 'firefox') {
    throw new ConfigurationError('INVALID_CONFIG', "bidi({ connect }) attaches over CDP, which only Chromium speaks; remove browser: 'firefox'");
  }
  const source: RemoteSource | undefined = provider !== undefined ? { provider } : connect !== undefined ? { connect: connect as BidiConnectOptions } : undefined;
  if (source === undefined) return undefined;
  const elsewhere = provider !== undefined ? `browser provider "${provider.name}"` : 'connect';
  for (const key of ['executablePath', 'args'] as const) {
    if (options[key] !== undefined) {
      throw new ConfigurationError('INVALID_CONFIG', `bidi({ ${key} }) is a launch setting, and with ${elsewhere} the engine does not launch the browser; remove ${key}`);
    }
  }
  if (options.webmcp === true) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `bidi({ webmcp }) is a launch setting, and with ${elsewhere} the engine does not launch the browser; start that browser with --enable-features=WebMCP and remove webmcp`,
    );
  }
  return source;
}

/** `connect` needs the `cdpEndpoint` resolver every mode calls; refused at load rather than at the first worker. */
function validateConnect(connect: unknown): void {
  if (typeof connect !== 'object' || connect === null || Array.isArray(connect)) {
    throw new ConfigurationError('INVALID_CONFIG', `bidi({ connect }) must be a plain object: { cdpEndpoint, reconnectEndpoint? }, got ${kindOf(connect)}`);
  }
  rejectUnknownKeys('bidi({ connect })', connect, ['cdpEndpoint', 'reconnectEndpoint']);
  const { cdpEndpoint, reconnectEndpoint } = connect as Record<string, unknown>;
  if (cdpEndpoint === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `bidi({ connect }) requires cdpEndpoint, the resolver that provisions the browser: (signal) => url${reconnectEndpoint === undefined ? '' : '; reconnectEndpoint only reconnects to the browser cdpEndpoint provisioned'}`,
    );
  }
  if (typeof cdpEndpoint !== 'function') {
    throw new ConfigurationError('INVALID_CONFIG', `bidi({ connect: { cdpEndpoint } }) must be a resolver function (signal) => url, got ${kindOf(cdpEndpoint)}`);
  }
  if (reconnectEndpoint !== undefined && typeof reconnectEndpoint !== 'function') {
    throw new ConfigurationError('INVALID_CONFIG', `bidi({ connect: { reconnectEndpoint } }) must be a resolver function (signal) => url, got ${kindOf(reconnectEndpoint)}`);
  }
}
