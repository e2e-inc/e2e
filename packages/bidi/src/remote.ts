/**
 * Browsers the engine attaches to instead of launching: hosted ones a
 * `BrowserProvider` leases (`bidi({ browser: provider })`), or one the
 * `connect` resolvers name. Either is Chromium reached over its DevTools
 * endpoint through the chromium-bidi mapper.
 *
 * Two shapes. Shared: one browser per worker, attached in `start` and again
 * when a handle opens and finds it gone, each handle in a user context of
 * its own (a provider's `worker` scope, `connect` alone). Per handle: a
 * fresh browser per handle, attached in `open` and detached in `dispose`,
 * which reattaches to the same browser when the link drops mid-attempt (a
 * provider's `attempt` scope, with the lease's `reconnectEndpoint`, or
 * `connect` with `reconnectEndpoint`).
 */

import {
  asBrowserProvider,
  ConfigurationError,
  EngineError,
  prepareLeases,
  raceAbort,
  rejectUnknownKeys,
  WorkerLeases,
  type BrowserLease,
  type BrowserProvider,
  type BrowserWorkerData,
  type CdpTarget,
  type EngineDisposeOptions,
  type EngineDoctorCheck,
  type EnginePrepareOptions,
  type EnginePrepareResult,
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
   * Resolves the endpoint to attach to. Called once per worker in `start`,
   * and again when a handle opens after a disconnect. With
   * `reconnectEndpoint`, called for every handle open for a fresh browser of
   * its own instead. `signal` aborts when the worker or handle that needs the
   * browser is cancelled or runs out of time.
   */
  readonly cdpEndpoint: CdpEndpointResolver;
  /**
   * Opts into a dedicated persistent browser per handle: `cdpEndpoint`
   * provisions one when a handle opens, and this resolver names the same
   * browser again after the connection to it drops mid-attempt, so the
   * handle carries on in the tabs it had. A command in flight when it dropped
   * fails and is never sent again. The host owns the browser's cleanup.
   */
  readonly reconnectEndpoint?: CdpEndpointResolver | undefined;
}

/** Where `bidi()` gets its browsers when it does not launch them: a provider's leases, or the `connect` resolvers. */
export type RemoteSource = { readonly provider: BrowserProvider } | { readonly connect: BidiConnectOptions };

/** How long attaching, endpoint to an open session, may take; the same budget a launch has. */
const ATTACH_TIMEOUT_MS = 60_000;

/** Races a remote operation against `signal`, absorbing any late rejection after cancellation wins. */
function raceRemote<T>(work: Promise<T>, signal: AbortSignal, label: string): Promise<T> {
  work.catch(() => undefined);
  return raceAbort(work, signal, label);
}

/** Reads what a resolver gave as a target, refusing an empty endpoint and one that arrived after its caller gave up. */
async function resolveTarget(resolve: CdpEndpointResolver, source: string, signal: AbortSignal): Promise<CdpTarget> {
  if (signal.aborted) throw cancelled();
  let resolved: unknown;
  try {
    const pending = Promise.resolve().then(() => resolve(signal));
    resolved = await raceRemote(pending, signal, source);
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

/** Leases the run's browsers in `prepare` for a provider; a `connect` has nothing to prepare. */
export async function prepareRemote(source: RemoteSource, options: EnginePrepareOptions): Promise<EnginePrepareResult<BrowserWorkerData>> {
  if ('provider' in source) return prepareLeases(source.provider, options);
  return {};
}

/** The `e2e doctor` line for a remote browser: nothing to install on this machine. */
export function doctorRemote(source: RemoteSource): EngineDoctorCheck {
  return {
    id: 'browser',
    status: 'skip',
    message: 'provider' in source ? `browsers come from the "${source.provider.name}" provider` : 'the browser is attached over CDP',
  };
}

/**
 * Why `app.clearState()` is refused on a browser per handle: it replaces
 * the handle's user context, and the handle runs in the browser's default
 * one, which stays. Every handle starts on a fresh browser already, and a
 * provider's `worker` scope has the reset.
 */
export function clearStateLimit(remote: RemoteBrowsers): ConfigurationError {
  const mode = remote.leased ? `${remote.label} with scope "attempt"` : 'connect.reconnectEndpoint';
  const remedy = remote.leased ? '; every attempt already starts on a fresh browser, and scope "worker" can clear one mid-test' : '';
  return new ConfigurationError('UNSUPPORTED_CAPABILITY', `app.clearState() is unavailable with ${mode}: it replaces the user context, and the attempt runs in the browser's default one${remedy}`);
}

/** One handle's own browser, attached for it alone, with its lease when a provider leased it. */
export interface OwnedBrowser {
  readonly browser: LaunchedBrowser;
  readonly lease?: BrowserLease;
}

/** Worker-side remote browsers, owned by one `BidiWorker`. */
export class RemoteBrowsers {
  private readonly leases: WorkerLeases | undefined;
  private readonly connect: BidiConnectOptions | undefined;
  /** Names the source in messages. */
  readonly label: string;
  /** Whether the provider records its browsers, in place of the engine's own video. */
  readonly records: boolean;

  constructor(source: RemoteSource, worker: unknown, log: (line: string) => void) {
    if ('provider' in source) {
      this.records = typeof source.provider.record === 'function';
      this.leases = new WorkerLeases(source.provider, worker, log);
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

  /** Whether every handle attaches to a browser of its own, instead of a user context on the worker's browser. */
  get perAttempt(): boolean {
    return this.connect?.reconnectEndpoint !== undefined || this.leases?.scope === 'attempt';
  }

  /** Whether `connect.reconnectEndpoint` drives the persistent browser: only one live handle per worker can exist. */
  get singlePersistentHandle(): boolean {
    return this.connect?.reconnectEndpoint !== undefined;
  }

  /**
   * Attaches the worker's shared browser: the `connect` resolver's, or the
   * worker's lease, a replacement the worker leases itself after the first.
   */
  async attachShared(signal: AbortSignal): Promise<LaunchedBrowser> {
    const leases = this.leases;
    const target =
      leases === undefined
        ? await resolveTarget(this.connect!.cdpEndpoint, 'connect.cdpEndpoint', signal)
        : await raceRemote(leases.endpoint(signal), signal, `${this.label} endpoint`);
    const leaseId = leases?.sharedLease()?.id;
    return this.attach(target, undefined, signal, leaseId === undefined ? undefined : `lease:${leaseId}`);
  }

  /** Attaches a handle's own browser, leased or provisioned for it, which reattaches to the same browser after a drop. */
  async attachForHandle(handleId: string, signal: AbortSignal): Promise<OwnedBrowser> {
    const leases = this.leases;
    if (leases !== undefined) {
      const lease = await raceRemote(leases.leaseFor(handleId, signal), signal, `${this.label} lease`);
      try {
        const target = await raceRemote(leases.cdpTarget(lease, signal), signal, `${this.label} headers`);
        const browser = await this.attach(
          target,
          (reconnectSignal) => raceRemote(leases.cdpTarget(lease, reconnectSignal, lease.reconnectEndpoint ?? lease.cdpEndpoint), reconnectSignal, `${this.label} reconnect headers`),
          signal,
          `lease:${lease.id}`,
        );
        return { browser, lease };
      } catch (cause) {
        await leases.releaseLease(lease, AbortSignal.timeout(5_000)).catch(() => undefined);
        throw cause;
      }
    }
    const connect = this.connect!;
    const reconnect = connect.reconnectEndpoint!;
    const target = await resolveTarget(connect.cdpEndpoint, 'connect.cdpEndpoint', signal);
    const browser = await this.attach(target, (reconnectSignal) => resolveTarget(reconnect, 'connect.reconnectEndpoint', reconnectSignal), signal);
    return { browser };
  }

  /** Releases a handle's lease when a provider leased it. */
  async releaseLease(lease: BrowserLease, signal: AbortSignal): Promise<void> {
    await this.leases?.releaseLease(lease, signal);
  }

  /** Releases a replacement lease the worker acquired itself. */
  async dispose(options: EngineDisposeOptions): Promise<void> {
    await this.leases?.dispose(options);
  }

  /** The lease the worker's shared browser rides, in `worker` scope. */
  sharedLease(): BrowserLease | undefined {
    return this.leases?.sharedLease();
  }

  /** How a handle records its browser when the provider records it; undefined otherwise. */
  recorder(handleId: string, lease: () => BrowserLease | undefined): ((signal: AbortSignal) => Promise<LeaseRecording>) | undefined {
    return this.leases?.recorder(handleId, lease);
  }

  private async attach(
    target: CdpTarget,
    reconnect: ((signal: AbortSignal) => Promise<CdpTarget>) | undefined,
    signal: AbortSignal,
    instanceId?: string,
  ): Promise<LaunchedBrowser> {
    const browser = await attachBrowser({ target, reconnect, source: this.label, timeoutMs: ATTACH_TIMEOUT_MS, signal, instanceId });
    if (signal.aborted) {
      await browser.close().catch(() => undefined);
      throw cancelled();
    }
    return browser;
  }
}

/** The options `resolveRemoteSource` reads. */
interface SourceOptions {
  readonly browser?: unknown;
  readonly connect?: unknown;
  readonly executablePath?: unknown;
  readonly args?: unknown;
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
