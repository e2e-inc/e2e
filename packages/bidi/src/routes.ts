/**
 * One handle's network routes: the handlers `context.route` registers, run
 * newest first on each request the intercept holds, each deciding once. A
 * route narrowed to another method, or whose URL pattern does not match,
 * steps aside; `fallback` hands the request to the route registered before;
 * a request no route decides goes to the network unchanged. A handler that
 * fails, or returns without deciding, is latched for the next step and its
 * request aborted, as `@e2e-dev/web` does.
 */

import { readFileSync } from 'node:fs';
import { STATUS_CODES } from 'node:http';
import path from 'node:path';
import * as zlib from 'node:zlib';
import { EngineError, isTimeoutReason, TestError, type WebResponse } from '@e2e-dev/core/engine';
import { unsupported } from './errors.ts';
import type { RouteContinueOverrides, RouteFulfillResponse, WebRequest, WebRoute } from './fixtures.ts';
import { mediaTypeOf } from './media-types.ts';
import type { BidiNetwork, InterceptedRequest, RequestRecord } from './network.ts';
import { parseContinue, parseFulfill, requireNoArguments, type FulfillDecision } from './route-options.ts';
import { routeMethodMatches, type NormalizedRoutePattern } from './route-pattern.ts';

/** A protocol header: its name, and its value as text. */
interface Header {
  readonly name: string;
  readonly value: { readonly type: 'string'; readonly value: string };
}

/** What a route's handler did with the request: decided it, or handed it to the route before. */
type Outcome = 'handled' | 'fallback';

/** One registered route. */
export interface StoredRoute {
  readonly pattern: NormalizedRoutePattern;
  /** Whether the route's URL pattern matches a request URL. */
  readonly matches: (url: string) => boolean;
  /** Runs the handler on a held request; resolves at its decision. */
  readonly run: (request: InterceptedRequest) => Promise<Outcome>;
}

/** What a route needs beyond the network: where the project is, how a URL resolves, and the time a fetch may take. */
export interface RouteDeps {
  readonly network: BidiNetwork;
  readonly browserName: () => string;
  readonly projectRoot: () => string;
  readonly resolveUrl: (url: string) => string;
  readonly actionTimeout: () => number;
}

/**
 * Request headers a continue never sends: the browser owns the connection,
 * the host, and the length of the body; a trailer is no request header.
 */
const BROWSER_OWNED = new Set(['host', 'content-length', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'trailer', 'te', 'expect', 'proxy-connection']);

/**
 * Request headers the browser decides whatever a continue says: its cookie
 * store's cookies, current when the request goes on, and the page's origin.
 */
const BROWSER_KEPT = new Set(['cookie', 'origin']);

/** The routes one handle registered, oldest first, and the dispatch the network runs on each held request. */
export class RouteTable {
  private routes: StoredRoute[] = [];
  private readonly live = new Set<StoredRoute>();

  constructor(private readonly network: BidiNetwork) {}

  /** Adds a route; the first one starts the intercept. Rolls back on failure or if `signal` aborts before installation completes. */
  async add(route: StoredRoute, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw registrationAborted(signal);
    this.routes.push(route);
    this.live.add(route);
    const starting = this.network.startIntercepting((request) => this.dispatch(request));
    let onAbort: (() => void) | undefined;
    let aborted = false;
    try {
      if (signal === undefined) {
        await starting;
      } else {
        await new Promise<void>((resolve, reject) => {
          onAbort = () => {
            aborted = true;
            this.dropRoute(route);
            if (this.routes.length === 0) void this.network.stopIntercepting().catch(() => undefined);
            void starting.catch(() => undefined);
            reject(registrationAborted(signal));
          };
          signal.addEventListener('abort', onAbort, { once: true });
          starting.then(resolve, reject);
        });
      }
    } catch (cause) {
      if (!aborted) {
        this.dropRoute(route);
        if (this.routes.length === 0) await this.network.stopIntercepting().catch(() => undefined);
      }
      throw cause;
    } finally {
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Removes the routes `match` selects; with none left, requests go out without a stop. */
  async remove(match: (route: StoredRoute) => boolean): Promise<void> {
    const kept: StoredRoute[] = [];
    for (const route of this.routes) {
      if (match(route)) this.live.delete(route);
      else kept.push(route);
    }
    this.routes = kept;
    if (this.routes.length === 0) await this.network.stopIntercepting();
  }

  /** Drops every registered route without touching the browser (called when the handle disposes). */
  clear(): void {
    this.routes = [];
    this.live.clear();
  }

  private dropRoute(route: StoredRoute): void {
    if (!this.live.delete(route)) return;
    this.routes = this.routes.filter((each) => each !== route);
  }

  /** Decides one held request: a CORS preflight for a routed request answered, else the routes newest first, else the network. */
  private async dispatch(request: InterceptedRequest): Promise<void> {
    const { record } = request;
    const preflightFor = record.method === 'OPTIONS' ? record.headers['access-control-request-method'] : undefined;
    if (preflightFor !== undefined) {
      // The request the preflight asks for is routed: the browser must let it through, as Playwright lets it.
      if (this.routes.some((route) => route.matches(record.url) && routeMethodMatches(route.pattern, preflightFor))) {
        await this.network.provideResponse(record, { status: 204, reasonPhrase: 'No Content', headers: preflightHeaders(record), body: Buffer.alloc(0) });
      } else {
        await this.network.continueRequest(record.id);
      }
      return;
    }
    for (const route of this.routes.toReversed()) {
      if (!this.live.has(route)) continue;
      if (!route.matches(record.url) || !routeMethodMatches(route.pattern, record.method)) continue;
      if ((await route.run(request)) === 'handled') return;
    }
    await this.network.continueRequest(record.id);
  }
}

function registrationAborted(signal: AbortSignal): EngineError {
  return isTimeoutReason(signal.reason)
    ? new EngineError('OPERATION_TIMEOUT', 'context.route timed out', { retryable: false })
    : new EngineError('CANCELLED', 'context.route was cancelled', { retryable: false });
}

/** Builds the stored route that runs `handler`, whose failures fail a step of the handle that registers it and of no later one. */
export function storedRoute(pattern: NormalizedRoutePattern, matches: (url: string) => boolean, handler: (route: WebRoute) => void | Promise<void>, deps: RouteDeps): StoredRoute {
  const latch = deps.network.latchForAttempt();
  return { pattern, matches, run: (request) => runHandler(request, handler, deps, latch) };
}

/**
 * Runs the test's handler on one held request and resolves with its outcome
 * once it decided. A failure goes to `latch`, the registering handle's.
 */
function runHandler(request: InterceptedRequest, handler: (route: WebRoute) => void | Promise<void>, deps: RouteDeps, latch: (failure: Error) => void): Promise<Outcome> {
  const { network } = deps;
  const { record } = request;
  return new Promise<Outcome>((resolveOutcome) => {
    let decided = false;
    const abort = async (): Promise<void> => {
      network.noteRouteAbort(record);
      await network.failRequest(record.id);
    };
    const decide = (name: string): void => {
      if (decided) throw new TestError('ACTION_FAILED', `route handler already decided; ${name} called twice`);
      decided = true;
    };
    // Validation runs before `decide`, so a rejected option leaves the request to the abort below. A
    // decision the browser refuses aborts too, rather than leaving the page's request pending.
    const decideWith = async (name: string, outcome: Outcome, act: () => Promise<void>): Promise<void> => {
      decide(name);
      resolveOutcome(outcome);
      try {
        await act();
      } catch (cause) {
        await abort().catch(() => undefined);
        throw cause;
      }
    };
    const route: WebRoute = {
      request: webRequest(record, request.postData),
      fetch: async (...args: unknown[]) => {
        requireNoArguments('route.fetch', args);
        const body = await request.body();
        // Sent without its body, the request would be another one: the server would take an empty POST as the page's.
        if (body === undefined && record.hasBody) throw unreadableBody();
        return await fetchUpstream(record, body, network.fetchHeadersFor(record), deps.actionTimeout());
      },
      fulfill: async (response: RouteFulfillResponse) => {
        const decision = parseFulfill(response, (file) => path.resolve(deps.projectRoot(), file));
        const fulfilled = fulfillResponse(decision, record);
        await decideWith('fulfill', 'handled', () => network.provideResponse(record, fulfilled));
      },
      continue: async (overrides?: RouteContinueOverrides) => {
        const decision = parseContinue(overrides, record.url, deps.resolveUrl);
        if (decision.url !== undefined && decision.url !== record.url && deps.browserName() === 'firefox') {
          // Bugzilla 2014825: Firefox refuses `url` in network.continueRequest.
          throw unsupported('route.continue({ url }) is not supported on Firefox, which refuses a new URL for an intercepted request (Bugzilla 2014825)');
        }
        const listsCookies = deps.browserName() === 'firefox' && decision.headers !== undefined && record.rawHeaders.some((header) => header.name.toLowerCase() === 'cookie');
        const headers = continueHeaders(record, decision.headers, decision.postData !== undefined, listsCookies ? await network.cookieHeader(record.url) : undefined);
        await decideWith('continue', 'handled', () =>
          network.continueRequest(
            record.id,
            {
              ...(decision.url === undefined ? {} : { url: decision.url }),
              ...(decision.method === undefined ? {} : { method: decision.method }),
              ...(headers === undefined ? {} : { headers }),
              ...(decision.postData === undefined ? {} : { body: decision.postData }),
            },
            record.rawHeaders,
          ),
        );
      },
      fallback: async (...args: unknown[]) => {
        requireNoArguments('route.fallback', args);
        await decideWith('fallback', 'fallback', () => Promise.resolve());
      },
      abort: async (...args: unknown[]) => {
        requireNoArguments('route.abort', args);
        await decideWith('abort', 'handled', abort);
      },
    };
    const work = (async () => {
      try {
        await handler(route);
        if (!decided) throw new TestError('ACTION_FAILED', 'route handler returned without calling fulfill, continue, fallback, or abort');
      } catch (cause) {
        latch(cause instanceof Error ? cause : new TestError('ACTION_FAILED', `route handler failed: ${String(cause)}`));
        if (!decided) {
          decided = true;
          resolveOutcome('handled');
          await abort().catch(() => undefined);
        }
      }
    })();
    network.track(work);
  });
}

/** The `WebRequest` a route handler reads and `waitForRequest` returns. */
export function webRequest(record: RequestRecord, postData: string | undefined): WebRequest {
  return {
    url: record.url,
    method: record.method,
    headers: { ...record.headers },
    ...(postData === undefined ? {} : { postData }),
  };
}

/**
 * The headers a continue sends. Given headers replace the request's, less
 * the ones the browser owns or keeps: the connection's, as the browser
 * listed them; the page's origin; and the cookies, which go out as the
 * cookie store holds them when the route decides, so a cookie set while the
 * route held the request is sent. Chromium adds the connection's headers
 * and the cookies after the intercept, so leaving them out is enough there;
 * Firefox replaces every header with the list it is given, so `cookies`
 * reads its store (undefined: the request carried none). A new body with
 * the request's own headers drops only the length, which the browser
 * computes for the body. Undefined keeps the request's headers.
 */
function continueHeaders(record: RequestRecord, given: Record<string, string> | undefined, newBody: boolean, cookies: string | undefined): Header[] | undefined {
  if (given === undefined) {
    if (!newBody) return undefined;
    return record.rawHeaders
      .filter((header) => header.name.toLowerCase() !== 'content-length')
      .map((header) => textHeader(header.name, header.value.type === 'string' ? header.value.value : Buffer.from(header.value.value, 'base64').toString('utf8')));
  }
  const kept = Object.entries(given).filter(([name]) => !BROWSER_OWNED.has(name.toLowerCase()) && !BROWSER_KEPT.has(name.toLowerCase()));
  const browserKept = record.rawHeaders
    .filter((header) => {
      const name = header.name.toLowerCase();
      return name === 'origin' || (BROWSER_OWNED.has(name) && !(newBody && name === 'content-length'));
    })
    .map((header) => header as Header);
  return [...kept.map(([name, value]) => textHeader(name, value)), ...browserKept, ...(cookies === undefined ? [] : [textHeader('cookie', cookies)])];
}

/** The response a `fulfill` decision sends: its status, headers with the content type it derives, and its body bytes. */
function fulfillResponse(decision: FulfillDecision, record: RequestRecord): { status: number; reasonPhrase: string; headers: Header[]; body: Buffer } {
  const body =
    decision.json !== undefined
      ? Buffer.from(JSON.stringify(decision.json), 'utf8')
      : decision.path !== undefined
        ? readFileSync(decision.path)
        : typeof decision.body === 'string'
          ? Buffer.from(decision.body, 'utf8')
          : (decision.body ?? Buffer.alloc(0));
  const type = decision.contentType ?? (decision.json !== undefined ? 'application/json' : decision.path !== undefined ? mediaTypeOf(decision.path) : undefined);
  const headers: Header[] = [];
  for (const [name, value] of Object.entries(decision.headers)) {
    if (type !== undefined && name.toLowerCase() === 'content-type') continue;
    const lines = name.toLowerCase() === 'set-cookie' ? value.split('\n') : [value];
    for (const line of lines) headers.push(textHeader(name, line));
  }
  if (type !== undefined) headers.push(textHeader('content-type', type));
  headers.push(...corsHeaders(record, headers));
  return { status: decision.status, reasonPhrase: STATUS_CODES[decision.status] ?? 'Unknown', headers, body };
}

/**
 * The CORS headers a fulfilled cross-origin request needs to reach the page
 * when the route set none, as Playwright adds them: the request's origin
 * allowed, with credentials.
 */
function corsHeaders(record: RequestRecord, headers: readonly Header[]): Header[] {
  const origin = record.headers['origin'];
  if (origin === undefined || headers.some((header) => header.name.toLowerCase() === 'access-control-allow-origin')) return [];
  try {
    const url = new URL(record.url);
    if (!url.protocol.startsWith('http') || url.origin === origin.trim()) return [];
  } catch {
    return [];
  }
  return [textHeader('access-control-allow-origin', origin), textHeader('access-control-allow-credentials', 'true'), textHeader('vary', 'Origin')];
}

/** The answer to a CORS preflight for a routed request: everything it asks for, allowed. */
function preflightHeaders(record: RequestRecord): Header[] {
  const asked = record.headers['access-control-request-headers'];
  return [
    textHeader('access-control-allow-origin', record.headers['origin'] ?? '*'),
    textHeader('access-control-allow-methods', record.headers['access-control-request-method'] ?? 'GET, POST, OPTIONS, DELETE'),
    textHeader('access-control-allow-credentials', 'true'),
    ...(asked === undefined ? [] : [textHeader('access-control-allow-headers', asked)]),
  ];
}

/** `route.fetch()` on a request whose body the browser did not hand over: Chromium keeps back a held navigation's (puppeteer#15607). */
function unreadableBody(): TestError {
  return new TestError(
    'ACTION_FAILED',
    'route.fetch: the browser did not hand over this request body (Chromium keeps back the body of a form navigation, such as one that uploads a file), so the request was not sent; call route.continue() or route.fulfill() instead',
  );
}

/**
 * `route.fetch()`: the request sent from the runner, as the page would send
 * it with the `configured` headers in place of any of the same name, without
 * following a redirect, and the response read whole. `Accept-Encoding` goes
 * as the request or the configuration has it (or as `fetch` sets it without
 * one), as Playwright sends it; the headers of a body `fetch` decoded drop
 * the coding it no longer has. The browser has no
 * command that fetches a held request's response without deciding it, so
 * the runner sends it, as Playwright's `route.fetch` does.
 */
async function fetchUpstream(record: RequestRecord, postBody: Buffer | undefined, configured: Readonly<Record<string, string>> | undefined, timeoutMs: number): Promise<WebResponse> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(record.headers)) {
    if (!BROWSER_OWNED.has(name)) headers.set(name, value);
  }
  for (const [name, value] of Object.entries(configured ?? {})) headers.set(name, value);
  let response: Response;
  let bytes: Buffer;
  try {
    response = await fetch(record.url, {
      method: record.method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
      ...(postBody === undefined || record.method === 'GET' || record.method === 'HEAD' ? {} : { body: new Uint8Array(postBody) }),
    });
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (cause) {
    throw new TestError('ACTION_FAILED', `route.fetch: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
  // No prototype: a header named `__proto__` is kept as one, not taken as the record's prototype.
  const read = Object.create(null) as Record<string, string>;
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') read[name] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) read['set-cookie'] = cookies.join('\n');
  if (decodedByFetch(record.method, response.status, read['content-encoding'])) {
    // The headers describe the body as it came, which a fulfill would hand the browser to decode again.
    delete read['content-encoding'];
    delete read['content-length'];
  }
  const body = (): Promise<Buffer> => Promise.resolve(Buffer.from(bytes));
  const text = async (): Promise<string> => new TextDecoder().decode(await body());
  return {
    url: record.url,
    status: response.status,
    headers: read,
    body,
    // oxlint-disable-next-line e2e/no-unchecked-json -- public API: the caller names T, unknown by default
    json: async <T = unknown>() => JSON.parse(await text()) as T,
    text,
  };
}

/** Whether a dot-separated version string is at least `minMajor.minMinor.minPatch`. */
function versionAtLeast(version: string | undefined, minMajor: number, minMinor: number, minPatch = 0): boolean {
  if (version === undefined) return false;
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3] ?? '0');
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

/**
 * Whether this runtime's `fetch` decodes `zstd` responses: Bun >= 1.2.14, or
 * Node's bundled undici >= 7.11.0 with `zlib.createZstdDecompress`. Node 22.15+
 * exposes `zlib.createZstdDecompress` while still bundling undici 6.x, whose
 * `fetch` leaves `zstd` bodies encoded.
 */
export function fetchDecodesZstd(
  versions: Readonly<Record<string, string | undefined>> = process.versions,
  hasZstdZlib = typeof zlib.createZstdDecompress === 'function',
): boolean {
  if (versions.bun !== undefined) return versionAtLeast(versions.bun, 1, 2, 14);
  return hasZstdZlib && versionAtLeast(versions.undici, 7, 11, 0);
}

/** The content codings this runtime's `fetch` decodes. */
const FETCH_DECODES = new Set([
  'gzip',
  'x-gzip',
  'deflate',
  'br',
  ...(fetchDecodesZstd() ? ['zstd'] : []),
]);
/** Statuses whose response has no body, which `fetch` never decodes. */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Whether `fetch` decoded the body it read: a response with a body to a
 * request other than `HEAD`, whose every content coding it knows (undici
 * decodes none when one is unknown, such as `identity`).
 */
function decodedByFetch(method: string, status: number, contentEncoding: string | undefined): boolean {
  if (contentEncoding === undefined || method === 'HEAD' || NULL_BODY_STATUSES.has(status)) return false;
  const codings = contentEncoding.toLowerCase().split(',').map((coding) => coding.trim());
  return codings.every((coding) => FETCH_DECODES.has(coding));
}

/** A protocol header with a text value. */
function textHeader(name: string, value: string): Header {
  return { name, value: { type: 'string', value } };
}
