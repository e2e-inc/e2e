/**
 * Protected-preview access, scoped to exact origins: the app's own and the
 * extras `credentialOrigins` lists, as `@e2e-dev/web` scopes it
 * (`packages/web/src/protected-app.ts`). The configured headers ride every
 * request to one of them, and basic-auth credentials answer only a challenge
 * one of them issues.
 *
 * Both go through WebDriver BiDi network intercepts the engine adds once per
 * browser, for every user context: `beforeRequestSent` for the headers (a
 * `network.setExtraHeaders` would send them to every origin) and
 * `authRequired` for the credentials. A request another intercept blocked
 * too (a test's route) is left to that intercept's handler, which merges
 * `configuredHeadersFor` into a request it continues; this module answers
 * only the requests no other intercept holds. A redirect to another origin
 * is a request of its own and goes without the headers. Only the attempt's
 * own requests get either: a tab of another user context, such as one open
 * in a browser the engine attached to, gets neither. On Firefox every
 * challenge is held, and one the credentials do not answer is refused, so
 * the page shows the `401` response as Chromium does.
 */

import { ConfigurationError, isSecret, rejectUnknownKeys, type EngineAttemptContext, type Secret } from '@e2e-dev/core/engine';
import type { Network } from 'webdriver-bidi-protocol';
import type { BidiConnection } from './protocol/connection.ts';

/**
 * Whether a request is the attempt's: sent by one of its tabs or their
 * frames, or by none (a worker's) in its user context.
 */
export type AttemptRequest = (request: { readonly context: string | null; readonly userContext?: string | null | undefined }) => boolean;

/** HTTP basic-auth credentials: a password as a string, or a configured secret. */
export interface BidiBasicAuth {
  readonly username: string;
  readonly password: string | Secret;
}

/** One hop of a request's redirect chain: its URL, and how many redirects came before it. */
interface Hop {
  readonly url: string;
  readonly redirectCount: number;
}

/** The credential options as `bidi()` takes them. */
export interface CredentialOptions {
  /**
   * HTTP headers added to every request to the app's origin (`app.url`'s
   * scheme, host, and port) or one in `credentialOrigins`, and to no other:
   * a preview-protection bypass token, a tunnel's interstitial skip. Names
   * are case-insensitive; a header the page sends under the same name is
   * replaced. A redirect to another origin goes without them.
   */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** HTTP basic authentication: the browser answers a `401` from the app's origin, or one in `credentialOrigins`, with these, and no other. */
  readonly basicAuth?: BidiBasicAuth | undefined;
  /** More exact origins that receive `headers` and `basicAuth`, such as `https://api.example.com`; requires one of them. */
  readonly credentialOrigins?: readonly string[] | undefined;
}

/** The credential options once checked: header names lowercased, only those given. */
export interface ResolvedCredentialOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly basicAuth?: BidiBasicAuth;
  readonly credentialOrigins?: readonly string[];
}

/** An HTTP header field name: one or more `token` characters (RFC 9110). */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** A control character no HTTP field value may carry; a horizontal tab is the one the grammar allows. */
// oxlint-disable-next-line no-control-regex -- the control characters are the point
const FIELD_VALUE_CONTROL = /[\u0000-\u0008\u000A-\u001F\u007F]/;

/**
 * Checks the credential options with `@e2e-dev/web`'s rules: headers the
 * browser can send, credentials it can present, exact http(s) origins, and no
 * header that `userAgent` or `locale` would contradict.
 */
export function resolveCredentialOptions(options: CredentialOptions & { readonly userAgent?: unknown; readonly locale?: unknown }): ResolvedCredentialOptions {
  const { headers, basicAuth, credentialOrigins } = options;
  if (headers !== undefined) {
    if (!isRecord(headers)) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ headers }) must be an object of header name to value');
    for (const [name, value] of Object.entries(headers)) {
      const problem = headerProblem(name, value);
      if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', `bidi({ headers }) ${problem}`);
    }
    const names = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
    if (options.userAgent !== undefined && names.has('user-agent')) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ userAgent }) and a user-agent header in bidi({ headers }) conflict; set userAgent only');
    if (options.locale !== undefined && names.has('accept-language')) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ locale }) and an accept-language header in bidi({ headers }) conflict; set locale only');
  }
  if (basicAuth !== undefined) validateBasicAuth(basicAuth);
  if (credentialOrigins !== undefined) {
    if (headers === undefined && basicAuth === undefined) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ credentialOrigins }) requires headers or basicAuth: it lists more origins that receive them');
    if (!Array.isArray(credentialOrigins)) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ credentialOrigins }) must be an array of origins such as "https://preview.example.com"');
    for (const [index, origin] of credentialOrigins.entries()) {
      const problem = originProblem(origin);
      if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', `bidi({ credentialOrigins })[${index}] ${problem}`);
    }
  }
  return {
    ...(headers === undefined ? {} : { headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])) }),
    ...(basicAuth === undefined ? {} : { basicAuth: { username: basicAuth.username, password: basicAuth.password } }),
    ...(credentialOrigins === undefined ? {} : { credentialOrigins: [...credentialOrigins] }),
  };
}

/** Refuses credentials the browser could not present: a missing field, or a `:` in the user name (RFC 7617). */
function validateBasicAuth(basicAuth: unknown): void {
  if (!isRecord(basicAuth)) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ basicAuth }) must be an object with username and password');
  rejectUnknownKeys('bidi({ basicAuth })', basicAuth, ['username', 'password']);
  const { username, password } = basicAuth;
  if (typeof username !== 'string' || username === '') throw new ConfigurationError('INVALID_CONFIG', 'bidi({ basicAuth }) requires a non-empty username string');
  if (username.includes(':')) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ basicAuth }) username must not contain ":"');
  if (typeof password !== 'string' && !isSecret(password)) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ basicAuth }) requires a password string or secrets.get(name)');
}

/** Why the browser could not send this header, or undefined when it can. */
function headerProblem(name: string, value: unknown): string | undefined {
  if (!HEADER_NAME.test(name)) return `has an invalid header name: "${name}"`;
  if (typeof value !== 'string') return `header "${name}" must be a string, got ${typeof value}`;
  if (FIELD_VALUE_CONTROL.test(value)) return `header "${name}" must not contain a control character`;
  return undefined;
}

/**
 * Why `value` is not an origin a credential can be scoped to, or undefined
 * when it is: an `http:` or `https:` URL with no user info, path, query, or
 * fragment (a trailing `/` allowed), no `*` in the host, and not port 0.
 */
function originProblem(value: unknown): string | undefined {
  const expected = 'must be an origin such as "https://preview.example.com": an http or https URL with no path, query, or fragment';
  if (typeof value !== 'string') return `${expected}, got ${typeof value}`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `${expected}, got "${value}"`;
  }
  if (url.hostname.includes('*')) return `must be an exact origin, got "${value}": a wildcard matches no request, so list each origin`;
  if (url.port === '0') return `must name the port requests use, got "${value}": port 0 matches no request`;
  const bare = url.username === '' && url.password === '' && url.pathname === '/' && url.search === '' && url.hash === '' && !value.endsWith('?') && !value.endsWith('#');
  return (url.protocol === 'http:' || url.protocol === 'https:') && bare ? undefined : `${expected}, got "${value}"`;
}

/** The origin of `url` as `URL.origin` serializes it, or undefined when it does not parse. */
function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/**
 * The credential an `Authorization: Basic` header carries for `username` and
 * `password`, with and without its `=` padding: an echo may drop the padding.
 */
function basicCredentials(username: string, password: string): string[] {
  const encoded = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  const unpadded = encoded.replace(/={1,2}$/, '');
  return unpadded === encoded ? [encoded] : [encoded, unpadded];
}

/** The URL pattern of one origin: its scheme and host, and its port unless it is the scheme's default, which the handler checks. */
function originPattern(origin: string): Network.UrlPatternPattern {
  const url = new URL(origin);
  return { type: 'pattern', protocol: url.protocol.slice(0, -1), hostname: url.hostname, ...(url.port === '' ? {} : { port: url.port }) };
}

/**
 * The worker's credential intercepts and the attempt's resolved password.
 * `attach` installs them on each browser the worker launches; `startAttempt`
 * resolves a secret password through the attempt, which registers it (and
 * the `Authorization` value made of it) for redaction.
 */
export class HttpCredentials {
  /** Where the credentials go, set at `init` from the app's origin. */
  private origins: ReadonlySet<string> = new Set();
  /** The attempt's basic-auth password in plain text; undefined between attempts. */
  private password: string | undefined;
  /** Hops, as `request redirectCount`, whose challenge was answered once: a second challenge means the credentials were refused. */
  private readonly answered = new Set<string>();
  /**
   * The newest hop each request of a redirect chain sent, by request id, from
   * `beforeRequestSent`. Firefox reports a later hop's challenge with the
   * first hop's URL and a redirect count of 0, so the challenge alone would
   * scope the credentials by an origin the request has left.
   */
  private readonly hops = new Map<string, Hop>();
  /** The intercepts `attach` added on the current browser. */
  private readonly intercepts = new Set<string>();

  /**
   * @param refusesUnanswered Whether a challenge the credentials do not
   * answer is refused rather than left to the browser, so the page shows the
   * `401` response. Firefox opens its own sign-in prompt for one, which
   * nothing closes, and the navigation never ends; Chromium shows the page.
   */
  constructor(
    private readonly options: ResolvedCredentialOptions,
    private readonly ownRequest: AttemptRequest,
    private readonly refusesUnanswered = false,
  ) {}

  /** Whether there is anything to send. */
  get active(): boolean {
    return this.options.headers !== undefined || this.options.basicAuth !== undefined;
  }

  /** Scopes the credentials to the app's origin and `credentialOrigins`; a runner that reports no origin is refused. */
  init(appOrigin: string | undefined): void {
    if (!this.active) return;
    if (appOrigin === undefined) throw new ConfigurationError('INVALID_CONFIG', "bidi({ headers, basicAuth }) needs an e2e runner that tells the engine the app's origin; update e2e to the release beside this @e2e-dev/bidi");
    this.origins = new Set([appOrigin, ...(this.options.credentialOrigins ?? []).map((origin) => new URL(origin).origin)]);
  }

  /** Resolves the attempt's password, registering it for redaction. */
  async startAttempt(context: Pick<EngineAttemptContext, 'resolveSecret'>): Promise<void> {
    this.answered.clear();
    this.hops.clear();
    const basicAuth = this.options.basicAuth;
    if (basicAuth === undefined) return;
    const { username, password } = basicAuth;
    this.password = typeof password === 'string' ? password : await context.resolveSecret(password, { derived: (value) => basicCredentials(username, value) });
  }

  /** Forgets the attempt's password. */
  endAttempt(): void {
    this.password = undefined;
    this.answered.clear();
    this.hops.clear();
  }

  /** The configured headers a request to `url` carries: all of them on one of the origins, none elsewhere. */
  configuredHeadersFor(url: string): Readonly<Record<string, string>> | undefined {
    const origin = originOf(url);
    return this.options.headers !== undefined && origin !== undefined && this.origins.has(origin) ? this.options.headers : undefined;
  }

  /**
   * The headers `route.fetch()` sends to `url` in place of the request's own
   * (`sent`, lower-cased names): the configured ones, and the basic-auth
   * credentials up front unless the request or the configured headers carry
   * an `authorization` already. The runner's fetch answers no challenge, and
   * Chromium's held request lacks the credentials the browser adds after the
   * intercept. The value is made of the attempt's password, which
   * `startAttempt` registered for redaction with it.
   */
  fetchHeadersFor(url: string, sent: Readonly<Record<string, string>>): Readonly<Record<string, string>> | undefined {
    const configured = this.configuredHeadersFor(url);
    const origin = originOf(url);
    const basicAuth = this.options.basicAuth;
    if (basicAuth === undefined || this.password === undefined || origin === undefined || !this.origins.has(origin)) return configured;
    if (sent['authorization'] !== undefined || configured?.['authorization'] !== undefined) return configured;
    return { ...configured, authorization: `Basic ${basicCredentials(basicAuth.username, this.password)[0]!}` };
  }

  /** Whether an intercept is one `attach` added on the current browser. */
  holdsIntercept(id: string): boolean {
    return this.intercepts.has(id);
  }

  /**
   * Installs the intercepts on a browser and follows their events; resolves
   * with what stops following them. A browser that refuses unanswered
   * challenges holds every challenge, configured or not.
   */
  async attach(connection: BidiConnection): Promise<() => void> {
    this.intercepts.clear();
    const scoped = this.active && this.origins.size > 0;
    if (!scoped && !this.refusesUnanswered) return () => undefined;
    const urlPatterns = [...this.origins].map(originPattern);
    const mine = this.intercepts;
    const sendsHeaders = scoped && this.options.headers !== undefined;
    const followsHops = scoped && this.options.basicAuth !== undefined;
    const events: [string, ...string[]] = [
      'network.authRequired',
      ...(sendsHeaders || followsHops ? ['network.beforeRequestSent'] : []),
      ...(followsHops ? ['network.responseCompleted', 'network.fetchError'] : []),
    ];
    await connection.send('session.subscribe', { events });
    if (sendsHeaders) mine.add((await connection.send('network.addIntercept', { phases: ['beforeRequestSent'], urlPatterns })).intercept);
    if (this.refusesUnanswered) mine.add((await connection.send('network.addIntercept', { phases: ['authRequired'] })).intercept);
    else if (followsHops) mine.add((await connection.send('network.addIntercept', { phases: ['authRequired'], urlPatterns })).intercept);
    // Only a request no other intercept holds is this module's to answer.
    const ours = (intercepts: readonly string[] | undefined): boolean => intercepts !== undefined && intercepts.length > 0 && intercepts.every((id) => mine.has(id));
    const stops = [
      connection.on('network.beforeRequestSent', (event) => {
        if (followsHops) this.hops.set(event.request.request, { url: event.request.url, redirectCount: event.redirectCount });
        if (!event.isBlocked || !ours(event.intercepts)) return;
        const added = this.ownRequest(event) ? this.configuredHeadersFor(event.request.url) : undefined;
        const headers = added === undefined ? undefined : withHeaders(event.request.headers, added);
        void connection.send('network.continueRequest', { request: event.request.request, ...(headers === undefined ? {} : { headers }) }).catch(() => undefined);
      }),
      connection.on('network.authRequired', (event) => {
        if (!event.isBlocked || !ours(event.intercepts)) return;
        const answer = this.ownRequest(event) ? this.answer(event.request.request, this.hopOf(event)) : this.unanswered();
        void connection.send('network.continueWithAuth', { request: event.request.request, ...answer }).catch(() => undefined);
      }),
      ...(followsHops
        ? [
            connection.on('network.responseCompleted', (event) => {
              if (event.response.status < 300 || event.response.status >= 400) this.hops.delete(event.request.request);
            }),
            connection.on('network.fetchError', (event) => {
              this.hops.delete(event.request.request);
            }),
          ]
        : []),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }

  /** The answer to a challenge the credentials do not answer: a refusal, or the browser's own way. */
  private unanswered(): Network.ContinueWithAuthNoCredentials {
    return { action: this.refusesUnanswered ? 'cancel' : 'default' };
  }

  /** The hop a challenge came from: the newest one its request sent, when the browser reported that one already. */
  private hopOf(event: { readonly redirectCount: number; readonly request: { readonly request: string; readonly url: string } }): Hop {
    const sent = this.hops.get(event.request.request);
    return sent !== undefined && sent.redirectCount >= event.redirectCount ? sent : { url: event.request.url, redirectCount: event.redirectCount };
  }

  /**
   * How to answer one challenge: the credentials once per hop of a redirect
   * chain for an origin in scope, a refusal the second time on the same hop,
   * and `unanswered` elsewhere.
   */
  private answer(request: string, hop: Hop): Network.ContinueWithAuthCredentials | Network.ContinueWithAuthNoCredentials {
    const origin = originOf(hop.url);
    const basicAuth = this.options.basicAuth;
    if (basicAuth === undefined || this.password === undefined || origin === undefined || !this.origins.has(origin)) return this.unanswered();
    const key = `${request} ${hop.redirectCount}`;
    if (this.answered.has(key)) return { action: 'cancel' };
    this.answered.add(key);
    return { action: 'provideCredentials', credentials: { type: 'password', username: basicAuth.username, password: this.password } };
  }
}

/** A request's headers with `added` in place of any of the same name. */
export function withHeaders(headers: readonly Network.Header[], added: Readonly<Record<string, string>>): Network.Header[] {
  const names = new Set(Object.keys(added));
  return [...headers.filter((header) => !names.has(header.name.toLowerCase())), ...Object.entries(added).map(([name, value]): Network.Header => ({ name, value: { type: 'string', value } }))];
}

/** True for a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
