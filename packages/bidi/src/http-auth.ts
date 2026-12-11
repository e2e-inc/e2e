/**
 * Protected-preview access, scoped to exact origins: the app's own and the
 * extras `credentialOrigins` lists, as `@e2e-dev/web` scopes it
 * (`packages/web/src/protected-app.ts`). The configured headers ride every
 * request to one of them, and `app.basicAuth` credentials passed to
 * `worker.open()` answer only a challenge one of them issues.
 *
 * Both go through WebDriver BiDi network intercepts on the worker's browser:
 * `beforeRequestSent` for the headers (a `network.setExtraHeaders` would send
 * them to every origin) and `authRequired` for the credentials. A request
 * another intercept blocked too (a handle's route) is left to that intercept's
 * handler, which merges `configuredHeadersFor` into a request it continues;
 * this module answers only the requests no other intercept holds. A redirect
 * to another origin is a request of its own and goes without the headers. Only
 * requests belonging to an open handle get either: a tab of another user
 * context gets neither. On Firefox every challenge is held, and one the
 * credentials do not answer is refused, so the page shows the `401` response
 * as Chromium does.
 */

import { ConfigurationError } from '@e2e-dev/core/engine';
import type { Network } from 'webdriver-bidi-protocol';
import { withHeaders } from './network.ts';
import type { BidiConnection } from './protocol/connection.ts';

/** Resolved HTTP basic-auth credentials passed by core to `EngineWorker.open`. */
export interface ResolvedBasicAuth {
  readonly username: string;
  readonly password: string;
}

/**
 * Who owns a network request: whether it belongs to an open handle (one of its
 * tabs or frames, or a worker in its user context), and that handle's resolved
 * `app.basicAuth` credentials when present.
 */
export interface RequestOwner {
  readonly own: boolean;
  readonly basicAuth?: ResolvedBasicAuth | undefined;
}

/** Resolves the owning handle and basic-auth credentials for a network event. */
export type RequestResolver = (request: { readonly context: string | null; readonly userContext?: string | null | undefined }) => RequestOwner;

/** One hop of a request's redirect chain: its URL, redirect count, and owning browsing context. */
interface Hop {
  readonly url: string;
  readonly redirectCount: number;
  readonly context: string | null;
}

/** A blocked `network.authRequired` challenge waiting briefly for Chromium's `goog:cdp.Fetch.authRequired` source (`Server` vs `Proxy`). */
interface PendingAuth {
  readonly timer: ReturnType<typeof setTimeout>;
  resolve(source: 'Server' | 'Proxy' | 'unknown'): void;
}

/** The credential options as `bidi()` takes them (matching `WebOptions` in `@e2e-dev/web`). */
export interface CredentialOptions {
  /**
   * HTTP headers added to every request to the app's origin (`app.url`'s
   * scheme, host, and port) or one in `credentialOrigins`, and to no other:
   * a preview-protection bypass token, a tunnel's interstitial skip. Names
   * are case-insensitive; a header the page sends under the same name is
   * replaced. A redirect to another origin goes without them. Injecting
   * headers bypasses the browser's HTTP cache and blocks service workers.
   */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** More exact origins that receive `headers` and the target's `app.basicAuth`, such as `https://api.example.com`. */
  readonly credentialOrigins?: readonly string[] | undefined;
}

/** The credential options once checked: header names lowercased, only those given. */
export interface ResolvedCredentialOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly credentialOrigins?: readonly string[];
}

/** An HTTP header field name: one or more `token` characters (RFC 9110). */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** A control character no HTTP field value may carry; a horizontal tab is the one the grammar allows. */
// oxlint-disable-next-line no-control-regex -- the control characters are the point
const FIELD_VALUE_CONTROL = /[\u0000-\u0008\u000A-\u001F\u007F]/;
/** Any character outside ISO-8859-1 (ByteString), which Node `Headers` and HTTP cannot send. */
const NON_LATIN1 = /[\u0100-\uFFFF]/;

/**
 * Checks `headers` and `credentialOrigins` with `@e2e-dev/web`'s rules:
 * headers the browser can send and exact http(s) origins. Whether
 * `credentialOrigins` has `headers` or `app.basicAuth` to send is checked in
 * `engine.validate()`, since `basicAuth` lives on the target's `app`.
 */
export function resolveCredentialOptions(options: CredentialOptions): ResolvedCredentialOptions {
  const { headers, credentialOrigins } = options;
  if (headers !== undefined) {
    if (!isRecord(headers)) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ headers }) must be an object of header name to value');
    for (const [name, value] of Object.entries(headers)) {
      const problem = headerProblem(name, value);
      if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', `bidi({ headers }) ${problem}`);
    }
  }
  if (credentialOrigins !== undefined) {
    if (!Array.isArray(credentialOrigins)) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ credentialOrigins }) must be an array of origins such as "https://preview.example.com"');
    for (const [index, origin] of credentialOrigins.entries()) {
      const problem = originProblem(origin);
      if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', `bidi({ credentialOrigins })[${index}] ${problem}`);
    }
  }
  return {
    ...(headers === undefined ? {} : { headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])) }),
    ...(credentialOrigins === undefined ? {} : { credentialOrigins: [...credentialOrigins] }),
  };
}

/** Why the browser could not send this header, or undefined when it can. */
function headerProblem(name: string, value: unknown): string | undefined {
  if (!HEADER_NAME.test(name)) return `has an invalid header name: "${name}"`;
  if (typeof value !== 'string') return `header "${name}" must be a string, got ${typeof value}`;
  if (FIELD_VALUE_CONTROL.test(value)) return `header "${name}" must not contain a control character`;
  if (NON_LATIN1.test(value)) return `header "${name}" must hold only Latin-1 characters; encode other text, such as with encodeURIComponent`;
  return undefined;
}

/**
 * Why `value` is not an origin a credential can be scoped to, or undefined
 * when it is: an `http:` or `https:` URL with no user info, path, query, or
 * fragment (a trailing `/` allowed), no `*` in the host, and not port 0.
 */
function originProblem(value: unknown): string | undefined {
  const expected = 'must be an origin such as "https://preview.example.com": an http or https URL with no credentials, path, query, or fragment';
  if (typeof value !== 'string') return `${expected}, got ${typeof value}`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `${expected}, got an invalid URL`;
  }
  if (url.username !== '' || url.password !== '') return 'must not include URL credentials; use app.basicAuth instead';
  if (url.hostname.includes('*')) return 'must be an exact origin without wildcards: a wildcard matches no request, so list each origin';
  if (url.port === '0') return 'must name the port requests use: port 0 matches no request';
  const bare = url.pathname === '/' && url.search === '' && url.hash === '' && !value.endsWith('?') && !value.endsWith('#');
  return (url.protocol === 'http:' || url.protocol === 'https:') && bare ? undefined : expected;
}

/** The origin of `url` as `URL.origin` serializes it, or undefined when it does not parse. */
function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** The URL pattern of one origin: its scheme and host, and its port unless it is the scheme's default, which the handler checks. */
function originPattern(origin: string): Network.UrlPatternPattern {
  const url = new URL(origin);
  return { type: 'pattern', protocol: url.protocol.slice(0, -1), hostname: url.hostname, ...(url.port === '' ? {} : { port: url.port }) };
}

/**
 * The worker's credential intercepts. `attach` installs header injection (and
 * on Firefox, the catch-all `authRequired` intercept) on each browser the
 * worker launches; `enableBasicAuth` lazily installs the scoped `authRequired`
 * intercept on Chromium once a handle opens with `app.basicAuth`.
 */
export class HttpCredentials {
  /** Where the credentials go, set at `init` from the app's origin and `credentialOrigins`. */
  private origins: ReadonlySet<string> = new Set();
  /** Hops, as `request redirectCount`, whose challenge was answered once: a second challenge means the credentials were refused. */
  private readonly answered = new Set<string>();
  /**
   * The newest hop each request of a redirect chain sent, by request id, from
   * `beforeRequestSent`. Firefox reports a later hop's challenge with the
   * first hop's URL and a redirect count of 0, so the challenge alone would
   * scope the credentials by an origin the request has left.
   */
  private readonly hops = new Map<string, Hop>();
  /** The intercepts installed on the current browser. */
  private readonly intercepts = new Set<string>();
  /** Listeners registered on the current browser connection. */
  private stops: (() => void)[] = [];
  /** Maps Chromium CDP Fetch `requestId` to BiDi `networkId` (request id) while a request is active. */
  private readonly fetchToNetwork = new Map<string, string>();
  /** Reverse map from BiDi request id to CDP Fetch ids so `clearRequest` leaves no stale entries. */
  private readonly networkToFetch = new Map<string, Set<string>>();
  /** CDP auth challenge sources observed before their corresponding `network.authRequired` event. */
  private readonly cdpAuthSource = new Map<string, 'Server' | 'Proxy' | 'unknown'>();
  /** Ambiguous `network.authRequired` events awaiting their companion `goog:cdp.Fetch.authRequired` event on Chromium. */
  private readonly pendingAuth = new Map<string, PendingAuth>();
  /** Whether a handle on this worker has opened with `app.basicAuth`, so a relaunched browser installs the auth intercept too. */
  private basicAuthEnabled = false;
  /** Whether the `authRequired` intercept and hop listeners are installed on the current browser. */
  private authInstalled = false;
  /** In-flight lazy `enableBasicAuth` on the current browser, shared by concurrent `open()` calls. */
  private installingAuth: Promise<void> | undefined;
  /** The browser connection `attach` last bound to, for detecting browser replacement across awaits. */
  private attachedConnection: BidiConnection | undefined;

  /**
   * @param refusesUnanswered Whether a challenge the credentials do not
   * answer is refused rather than left to the browser, so the page shows the
   * `401` response. Firefox opens its own sign-in prompt for one, which
   * nothing closes, and the navigation never ends; Chromium shows the page.
   */
  constructor(
    private readonly options: ResolvedCredentialOptions,
    private readonly resolveRequest: RequestResolver,
    private readonly refusesUnanswered = false,
  ) {}

  /** Scopes the credentials to the app's origin and `credentialOrigins`; a runner that reports no origin is refused when `headers` is configured. */
  init(appOrigin: string | undefined): void {
    if (this.options.headers !== undefined && appOrigin === undefined) {
      throw new ConfigurationError('INVALID_CONFIG', "bidi({ headers }) needs an e2e runner that tells the engine the app's origin");
    }
    this.origins = new Set([
      ...(appOrigin === undefined ? [] : [appOrigin]),
      ...(this.options.credentialOrigins ?? []).map((origin) => new URL(origin).origin),
    ]);
  }

  /** The configured headers a request to `url` carries: all of them on one of the origins, none elsewhere. */
  configuredHeadersFor(url: string): Readonly<Record<string, string>> | undefined {
    const origin = originOf(url);
    return this.options.headers !== undefined && origin !== undefined && this.origins.has(origin) ? this.options.headers : undefined;
  }

  /**
   * The headers `route.fetch()` sends to `url` in place of the request's own
   * (`sent`, lower-cased names): the configured ones, and the handle's
   * `basicAuth` credentials up front unless the request or the configured
   * headers carry an `authorization` already. The runner's fetch answers no
   * challenge, and Chromium's held request lacks the credentials the browser
   * adds after the intercept. Core registered the password and its base64
   * forms for redaction before `open()`.
   */
  fetchHeadersFor(url: string, sent: Readonly<Record<string, string>>, basicAuth?: ResolvedBasicAuth): Readonly<Record<string, string>> | undefined {
    const configured = this.configuredHeadersFor(url);
    const origin = originOf(url);
    if (basicAuth === undefined || origin === undefined || !this.origins.has(origin)) return configured;
    if (sent['authorization'] !== undefined || configured?.['authorization'] !== undefined) return configured;
    const encoded = Buffer.from(`${basicAuth.username}:${basicAuth.password}`, 'utf8').toString('base64');
    return { ...configured, authorization: `Basic ${encoded}` };
  }

  /** Whether an intercept is one this module added on the current browser. */
  holdsIntercept(id: string): boolean {
    return this.intercepts.has(id);
  }

  /**
   * Installs the header intercept (and on Firefox, or after `enableBasicAuth`,
   * the `authRequired` intercept) on a browser and follows their events;
   * resolves with what stops following them.
   */
  async attach(connection: BidiConnection): Promise<() => void> {
    this.resetConnectionState();
    this.attachedConnection = connection;
    const sendsHeaders = this.options.headers !== undefined && this.origins.size > 0;
    const installsAuth = this.refusesUnanswered || (this.basicAuthEnabled && this.origins.size > 0);
    if (sendsHeaders) {
      await connection.send('session.subscribe', { events: ['network.beforeRequestSent'] });
      const urlPatterns = [...this.origins].map(originPattern);
      this.intercepts.add((await connection.send('network.addIntercept', { phases: ['beforeRequestSent'], urlPatterns })).intercept);
      this.stops.push(
        connection.on('network.beforeRequestSent', (event) => {
          if (!event.isBlocked || !this.onlyOurs(event.intercepts)) return;
          const added = this.resolveRequest(event).own ? this.configuredHeadersFor(event.request.url) : undefined;
          const headers = added === undefined ? undefined : withHeaders(event.request.headers, added);
          void connection.send('network.continueRequest', { request: event.request.request, ...(headers === undefined ? {} : { headers }) }).catch(() => undefined);
        }),
      );
    }
    if (installsAuth) await this.installAuth(connection);

    return () => {
      if (this.attachedConnection !== connection) return;
      this.attachedConnection = undefined;
      this.resetConnectionState();
    };
  }

  /**
   * Ensures the `authRequired` intercept is installed on `connection` once a
   * handle opens with `app.basicAuth`. Safe to call concurrently.
   */
  async enableBasicAuth(connection: BidiConnection): Promise<void> {
    if (this.origins.size === 0) {
      throw new ConfigurationError('INVALID_CONFIG', "app.basicAuth needs an e2e runner that tells the engine the app's origin");
    }
    this.basicAuthEnabled = true;
    if (this.authInstalled && this.attachedConnection === connection) return;
    const install = (this.installingAuth ??= this.installAuth(connection).finally(() => {
      if (this.installingAuth === install) this.installingAuth = undefined;
    }));
    await install;
  }

  /** Installs the `authRequired` intercept and redirect-hop tracking on `connection`. */
  private async installAuth(connection: BidiConnection): Promise<void> {
    if (this.authInstalled && this.attachedConnection === connection) return;
    await connection.send('session.subscribe', {
      events: ['network.authRequired', 'network.beforeRequestSent', 'network.responseCompleted', 'network.fetchError', 'browsingContext.contextDestroyed'],
    });
    let hasCdpAuth = false;
    try {
      // Chromium's mapper emits `network.authRequired` with `status: -1` before CDP has a response status;
      // subscribing to the underlying CDP Fetch events lets us distinguish origin (`Server`) from proxy (`Proxy`) challenges.
      await connection.send('session.subscribe', { events: ['goog:cdp.Fetch.requestPaused', 'goog:cdp.Fetch.authRequired'] });
      hasCdpAuth = true;
    } catch {
      // Firefox has no `goog:cdp.*` events and reports real 401/407 statuses on `network.authRequired`.
    }
    const urlPatterns = [...this.origins].map(originPattern);
    const { intercept } = this.refusesUnanswered
      ? await connection.send('network.addIntercept', { phases: ['authRequired'] })
      : await connection.send('network.addIntercept', { phases: ['authRequired'], urlPatterns });
    if (this.attachedConnection !== connection) return;
    this.intercepts.add(intercept);
    this.authInstalled = true;
    if (hasCdpAuth) {
      this.stops.push(
        connection.onExtension('goog:cdp.Fetch.requestPaused', (raw) => {
          const params = cdpEventParams(raw);
          if (typeof params?.['requestId'] !== 'string') return;
          const fetchId = params['requestId'];
          const networkId = typeof params['networkId'] === 'string' ? params['networkId'] : fetchId;
          this.fetchToNetwork.set(fetchId, networkId);
          let ids = this.networkToFetch.get(networkId);
          if (ids === undefined) {
            ids = new Set();
            this.networkToFetch.set(networkId, ids);
          }
          ids.add(fetchId);
        }),
        connection.onExtension('goog:cdp.Fetch.authRequired', (raw) => {
          const params = cdpEventParams(raw);
          if (typeof params?.['requestId'] !== 'string') return;
          const requestId = this.fetchToNetwork.get(params['requestId']) ?? params['requestId'];
          const challenge = isRecord(params['authChallenge']) ? params['authChallenge'] : undefined;
          const source: 'Server' | 'Proxy' | 'unknown' =
            challenge?.['source'] === 'Server' ? 'Server' : challenge?.['source'] === 'Proxy' ? 'Proxy' : 'unknown';
          const pending = this.pendingAuth.get(requestId);
          if (pending !== undefined) {
            this.pendingAuth.delete(requestId);
            clearTimeout(pending.timer);
            pending.resolve(source);
          } else {
            this.cdpAuthSource.set(requestId, source);
          }
        }),
      );
    }
    this.stops.push(
      connection.on('network.beforeRequestSent', (event) => {
        this.hops.set(event.request.request, { url: event.request.url, redirectCount: event.redirectCount ?? 0, context: event.context });
      }),
      connection.on('network.authRequired', (event) => {
        if (!event.isBlocked || !this.onlyOurs(event.intercepts)) return;
        const owner = this.resolveRequest(event);
        const requestId = event.request.request;
        const hop = this.hopOf(event);
        const respond = (verifiedOrigin: boolean): void => {
          const answer = owner.own && verifiedOrigin ? this.answer(requestId, hop, owner.basicAuth) : this.unanswered();
          void connection.send('network.continueWithAuth', { request: requestId, ...answer }).catch(() => undefined);
        };
        const classification = classifyAuthChallenge(event.response);
        if (classification === 'origin') {
          this.cdpAuthSource.delete(requestId);
          respond(true);
          return;
        }
        if (classification === 'non-origin' || !hasCdpAuth || !owner.own || owner.basicAuth === undefined) {
          this.cdpAuthSource.delete(requestId);
          respond(false);
          return;
        }
        const knownSource = this.cdpAuthSource.get(requestId);
        if (knownSource !== undefined) {
          this.cdpAuthSource.delete(requestId);
          respond(knownSource === 'Server');
          return;
        }
        // Chromium's `mitt` emitter delivers `network.authRequired` immediately before `goog:cdp.Fetch.authRequired`.
        // Wait briefly for the companion CDP event; fail closed if it never arrives.
        const previous = this.pendingAuth.get(requestId);
        if (previous !== undefined) {
          clearTimeout(previous.timer);
          this.pendingAuth.delete(requestId);
        }
        const timer = setTimeout(() => {
          if (this.pendingAuth.get(requestId)?.timer !== timer) return;
          this.pendingAuth.delete(requestId);
          respond(false);
        }, CDP_AUTH_SOURCE_TIMEOUT_MS);
        this.pendingAuth.set(requestId, {
          timer,
          resolve: (source) => respond(source === 'Server'),
        });
      }),
      connection.on('network.responseCompleted', (event) => {
        if (!REDIRECT_STATUSES.has(event.response.status)) this.clearRequest(event.request.request);
      }),
      connection.on('network.fetchError', (event) => {
        this.clearRequest(event.request.request);
      }),
      connection.on('browsingContext.contextDestroyed', (event) => {
        this.clearDestroyedContexts(event);
      }),
    );
  }

  /** Resets all connection-scoped listeners, intercepts, and auth bookkeeping. */
  private resetConnectionState(): void {
    this.stopListeners();
    this.intercepts.clear();
    this.hops.clear();
    this.answered.clear();
    this.fetchToNetwork.clear();
    this.networkToFetch.clear();
    this.cdpAuthSource.clear();
    for (const pending of this.pendingAuth.values()) clearTimeout(pending.timer);
    this.pendingAuth.clear();
    this.authInstalled = false;
    this.installingAuth = undefined;
  }

  /** Clears redirect-hop and answered-challenge bookkeeping for a finished request. */
  private clearRequest(request: string): void {
    this.hops.delete(request);
    this.cdpAuthSource.delete(request);
    const pending = this.pendingAuth.get(request);
    if (pending !== undefined) {
      clearTimeout(pending.timer);
      this.pendingAuth.delete(request);
    }
    const fetchIds = this.networkToFetch.get(request);
    if (fetchIds !== undefined) {
      for (const fetchId of fetchIds) this.fetchToNetwork.delete(fetchId);
      this.networkToFetch.delete(request);
    }
    for (const key of this.answered) {
      if (key.startsWith(`${request} `)) this.answered.delete(key);
    }
  }

  /** Clears redirect-hop and auth bookkeeping for every request belonging to a destroyed browsing context (and its nested frames). */
  private clearDestroyedContexts(info: { readonly context: string; readonly children?: readonly { readonly context: string; readonly children?: readonly unknown[] | null }[] | null }): void {
    const destroyed = new Set<string>();
    const collect = (node: { readonly context: string; readonly children?: readonly unknown[] | null }): void => {
      destroyed.add(node.context);
      if (!Array.isArray(node.children)) return;
      for (const child of node.children) {
        if (isRecord(child) && typeof child['context'] === 'string') {
          collect(child as { readonly context: string; readonly children?: readonly unknown[] | null });
        }
      }
    };
    collect(info);
    for (const [request, hop] of Array.from(this.hops)) {
      if (hop.context !== null && destroyed.has(hop.context)) this.clearRequest(request);
    }
  }

  private stopListeners(): void {
    for (const stop of this.stops) stop();
    this.stops = [];
  }

  /** Only a request no other intercept holds is this module's to answer. */
  private onlyOurs(intercepts: readonly string[] | undefined): boolean {
    return intercepts !== undefined && intercepts.length > 0 && intercepts.every((id) => this.intercepts.has(id));
  }

  /** The answer to a challenge the credentials do not answer: a refusal, or the browser's own way. */
  private unanswered(): Network.ContinueWithAuthNoCredentials {
    return { action: this.refusesUnanswered ? 'cancel' : 'default' };
  }

  /** The hop a challenge came from: the newest one its request sent, when the browser reported that one already. */
  private hopOf(event: { readonly context: string | null; readonly redirectCount?: number; readonly request: { readonly request: string; readonly url: string } }): Hop {
    const count = event.redirectCount ?? 0;
    const sent = this.hops.get(event.request.request);
    return sent !== undefined && sent.redirectCount >= count ? sent : { url: event.request.url, redirectCount: count, context: event.context };
  }

  /**
   * How to answer one challenge: the handle's credentials once per hop of a
   * redirect chain for an origin in scope, a refusal the second time on the
   * same hop, and `unanswered` elsewhere.
   */
  private answer(request: string, hop: Hop, basicAuth: ResolvedBasicAuth | undefined): Network.ContinueWithAuthCredentials | Network.ContinueWithAuthNoCredentials {
    const origin = originOf(hop.url);
    if (basicAuth === undefined || origin === undefined || !this.origins.has(origin)) return this.unanswered();
    const key = `${request} ${hop.redirectCount}`;
    if (this.answered.has(key)) return { action: 'cancel' };
    this.answered.add(key);
    return { action: 'provideCredentials', credentials: { type: 'password', username: basicAuth.username, password: basicAuth.password } };
  }
}

/** True for a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** How long an ambiguous Chromium `network.authRequired` waits for `goog:cdp.Fetch.authRequired` before failing closed. */
const CDP_AUTH_SOURCE_TIMEOUT_MS = 500;
/** HTTP status codes that trigger an automatic redirect hop; terminal 3xx responses (such as 304 Not Modified) end the request. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Extracts the inner CDP `params` object from a `goog:cdp.*` event payload. */
function cdpEventParams(raw: unknown): Record<string, unknown> | undefined {
  return isRecord(raw) && isRecord(raw['params']) ? raw['params'] : undefined;
}

/**
 * Classifies a `network.authRequired` response:
 * - `'origin'`: verified origin-server `401` challenge (no `Proxy-Authenticate`).
 * - `'non-origin'`: proxy `407` challenge, other non-`401` HTTP status, or any response carrying `Proxy-Authenticate`.
 * - `'ambiguous'`: missing status or `-1` (as `chromium-bidi` emits before CDP has response headers).
 */
function classifyAuthChallenge(response: { readonly status?: number; readonly headers?: readonly Network.Header[] } | undefined): 'origin' | 'non-origin' | 'ambiguous' {
  if (response?.headers?.some((header) => header.name.toLowerCase() === 'proxy-authenticate') === true) return 'non-origin';
  if (response?.status === 401) return 'origin';
  if (response?.status === undefined || response.status < 0) return 'ambiguous';
  return 'non-origin';
}
