/**
 * The network half of `context` (and the deprecated `browser` alias):
 * `route`, `unroute`, `unrouteAll`, `waitForResponse`, `waitForRequest`, and
 * `setNetwork`, with the names, signatures, and errors of `@e2e-dev/web`'s,
 * over the handle's `BidiNetwork` and `RouteTable`.
 */

import {
  EngineError,
  isTimeoutReason,
  raceAbort,
  rejectUnknownOptions,
  TestError,
  withTimeout,
  type EngineCall,
  type EngineStepFactory,
} from '@e2e-dev/core/engine';
import { waitDeadline } from './budget.ts';
import type { BidiBrowser, PageResponse, RouteMatcher, WebRequest, WebRoute } from './fixtures.ts';
import type { BidiNetwork, RequestRecord, ResponseRecord } from './network.ts';
import { patternLabel, routeMethodMatches, routePatternsEqual, toRoutePattern, toWaitPattern, type NormalizedRoutePattern } from './route-pattern.ts';
import { RouteTable, storedRoute, webRequest } from './routes.ts';
import type { BidiSurface } from './surface.ts';
import type { Tab } from './tab.ts';
import { urlPattern } from './url-glob.ts';

/** How each browser says a navigation gave way to one the page started while it loaded. */
const CONCURRENT_NAVIGATION = /canceled by concurrent navigation|navigation was aborted by another navigation|NS_BINDING_ABORTED/i;

/** One candidate as a wait judges it: the view its predicate reads and the wait returns, and what to do once it is the one returned. */
interface Seen<View> {
  readonly view: View;
  settle(): void;
}

/** The members this module adds to `context` (and the deprecated `browser` alias). */
export type NetworkMembers = Pick<BidiBrowser, 'route' | 'unroute' | 'unrouteAll' | 'waitForResponse' | 'waitForRequest' | 'setNetwork'>;

/** What the fixture's network members need of the handle's surface. */
export interface NetworkFixtureDeps {
  readonly network: BidiNetwork;
  readonly routes: RouteTable;
  readonly browserName: () => string;
  readonly projectRoot: () => string;
  /** Fails the call on a dialog nothing answered, and on a route handler's failure no step awaited. */
  readonly failOnDialog: () => void;
}

/** Builds the network members of one handle's `context`, each recorded through `step`. */
export function networkMembers(deps: NetworkFixtureDeps, step: EngineStepFactory, resolveUrl: (url: string) => string): NetworkMembers {
  const { network, routes } = deps;
  const baseHref = (): string => resolveUrl('');

  /** Reads a returned response's body under a fresh action budget once the wait has settled. */
  const readBody = step({ name: 'context.waitForResponse.body' }, (call, start: () => Promise<Buffer>) => {
    const waitMs = Math.max(1, Math.round(waitDeadline(call.timeoutMs).remaining()));
    return raceAbort(
      withTimeout(start(), waitMs, () => new TestError('ACTION_FAILED', `waitForResponse: response body did not finish within ${String(call.timeoutMs)}ms`)),
      call.signal,
      'waitForResponse body',
    );
  });

  /**
   * One wait for a request or a response of any tab of the handle, as the
   * web engine waits on every page of its context: the test's predicate over
   * each candidate's view, or the pattern over its request's URL and method.
   * The pattern compiles before the wait, so an invalid glob fails before
   * anything waits. A view can take a read of the browser (a request body),
   * so candidates are judged one at a time, in the order the browser sent
   * them. `waitSignal` aborts when the wait ends. The wait listens before it
   * adds the body collector, and reads a candidate's view only once the
   * collector is in place.
   */
  const wait = <Candidate, View>(
    call: EngineCall,
    api: 'context.waitForResponse' | 'context.waitForRequest',
    pattern: unknown,
    options: { readonly timeout?: number } | undefined,
    subscribe: (listener: (candidate: Candidate) => void) => () => void,
    requestOf: (candidate: Candidate) => RequestRecord,
    see: (candidate: Candidate, waitSignal: AbortSignal) => Promise<Seen<View>>,
  ): Promise<View> => {
    rejectUnknownOptions(api, options, ['timeout']);
    deps.failOnDialog();
    const wanted = toWaitPattern(api, pattern as Parameters<typeof toWaitPattern>[1]) as NormalizedRoutePattern | ((view: View) => unknown);
    const urlMatches = typeof wanted === 'function' ? undefined : urlPattern(wanted.url, baseHref).matches;
    if (call.signal.aborted) {
      return Promise.reject(
        isTimeoutReason(call.signal.reason)
          ? new EngineError('OPERATION_TIMEOUT', `${api} timed out after ${String(call.timeoutMs)}ms waiting for ${patternLabel(pattern)}`, { retryable: false })
          : new EngineError('CANCELLED', `${api} was cancelled`, { retryable: false }),
      );
    }
    const deadlineMs = waitDeadline(call.timeoutMs).remaining();
    const ended = new AbortController();
    return new Promise<View>((resolve, reject) => {
      let done = false;
      const finish = (outcome: () => void): void => {
        if (done) return;
        done = true;
        off();
        clearTimeout(timer);
        call.signal.removeEventListener('abort', cancelled);
        outcome();
        ended.abort();
      };
      const cancelled = (): void =>
        finish(() =>
          reject(
            isTimeoutReason(call.signal.reason)
              ? new EngineError('OPERATION_TIMEOUT', `${api} timed out after ${String(call.timeoutMs)}ms waiting for ${patternLabel(pattern)}`, { retryable: false })
              : new EngineError('CANCELLED', `${api} was cancelled`, { retryable: false }),
          ),
        );
      const timer = Number.isFinite(deadlineMs)
        ? setTimeout(
            () => finish(() => reject(new EngineError('OPERATION_TIMEOUT', `${api} timed out after ${String(call.timeoutMs)}ms waiting for ${patternLabel(pattern)}`, { retryable: false }))),
            Math.max(1, deadlineMs),
          )
        : undefined;
      call.signal.addEventListener('abort', cancelled, { once: true });
      let judged = Promise.resolve();
      const off = subscribe((candidate) => {
        const request = requestOf(candidate);
        if (done) return;
        if (urlMatches !== undefined && !(urlMatches(request.url) && routeMethodMatches(wanted as NormalizedRoutePattern, request.method))) return;
        const viewed = ready.then(() => see(candidate, ended.signal));
        judged = judged.then(async () => judge(await viewed)).catch((cause: unknown) => finish(() => reject(cause)));
      });
      // Added after the listener, so a candidate the browser sends while the collector is being added is still seen; its body is read once the collector is in place.
      const ready = network.ensureCollector();
      const judge = (seen: Seen<View>): void => {
        if (done) return;
        if (urlMatches !== undefined) {
          finish(() => {
            seen.settle();
            resolve(seen.view);
          });
          return;
        }
        let verdict: unknown;
        try {
          verdict = (wanted as (view: View) => unknown)(seen.view);
        } catch (cause) {
          finish(() => reject(cause));
          return;
        }
        void Promise.resolve(verdict).then(
          (matched) => {
            if (matched) {
              finish(() => {
                seen.settle();
                resolve(seen.view);
              });
            }
          },
          (cause: unknown) => finish(() => reject(cause)),
        );
      };
    });
  };

  return {
    route: step<[pattern: string | RegExp | RouteMatcher, handler: (route: WebRoute) => void | Promise<void>], void>(
      { name: 'context.route', label: (pattern) => patternLabel(pattern) },
      async (call, pattern, handler) => {
        const wirePattern = toRoutePattern('context.route', pattern);
        if (typeof handler !== 'function') throw new TestError('INVALID_ARGUMENT', 'context.route takes a handler function');
        const { matches } = urlPattern(wirePattern.url, baseHref);
        deps.failOnDialog();
        const fetchTimeoutMs = call.timeoutMs;
        await routes.add(
          storedRoute(wirePattern, matches, handler, {
            network,
            browserName: deps.browserName,
            projectRoot: deps.projectRoot,
            resolveUrl,
            actionTimeout: () => fetchTimeoutMs,
          }),
        );
      },
    ),
    unroute: step<[pattern: string | RegExp | RouteMatcher], void>({ name: 'context.unroute', label: (pattern) => patternLabel(pattern) }, async (_call, pattern) => {
      const wirePattern = toRoutePattern('context.unroute', pattern);
      deps.failOnDialog();
      await routes.remove((route) => routePatternsEqual(route.pattern, wirePattern));
    }),
    unrouteAll: step({ name: 'context.unrouteAll' }, async () => {
      deps.failOnDialog();
      await routes.remove(() => true);
    }),
    waitForResponse: step<[pattern: string | RegExp | RouteMatcher | ((response: PageResponse) => boolean | Promise<boolean>), options?: { timeout?: number }], PageResponse>(
      { name: 'context.waitForResponse', label: (pattern) => patternLabel(pattern), timeout: (_pattern, options) => (typeof options === 'object' && options !== null ? options.timeout : undefined) },
      (call, pattern, options) =>
        wait<ResponseRecord, PageResponse>(
          call,
          'context.waitForResponse',
          pattern,
          options,
          (listener) => network.onResponse(listener),
          (response) => response.request,
          async (response, waitSignal) => pageResponse(response, await network.postData(response.request), waitSignal, readBody),
        ),
    ),
    waitForRequest: step<[pattern: string | RegExp | RouteMatcher | ((request: WebRequest) => boolean | Promise<boolean>), options?: { timeout?: number }], WebRequest>(
      { name: 'context.waitForRequest', label: (pattern) => patternLabel(pattern), timeout: (_pattern, options) => (typeof options === 'object' && options !== null ? options.timeout : undefined) },
      (call, pattern, options) =>
        wait<RequestRecord, WebRequest>(
          call,
          'context.waitForRequest',
          pattern,
          options,
          (listener) => network.onRequest(listener),
          (record) => record,
          async (record) => ({ view: webRequest(record, await network.postData(record)), settle: () => undefined }),
        ),
    ),
    setNetwork: step<[state: 'online' | 'offline'], void>({ name: 'context.setNetwork', label: (state) => String(state) }, async (_call, state) => {
      if (state !== 'online' && state !== 'offline') {
        throw new TestError('INVALID_ARGUMENT', `context.setNetwork takes "online" or "offline", got ${JSON.stringify(state)}`);
      }
      deps.failOnDialog();
      await network.setOffline(state === 'offline');
    }),
  };
}

/**
 * The `PageResponse` over one response a wait saw. Its body is read once,
 * when first asked for, and every read after hands back the same bytes or
 * the same failure: a body the browser could not read is `ACTION_FAILED`,
 * never an empty string the server did not send. While the wait runs, a
 * read is bounded by the wait alone, whose timeout bounds the predicate that
 * reads it. A read after the wait, and a read of the returned response the
 * predicate left pending, each take an action timeout of their own, as the
 * web engine's do: the wait's timeout bounds the match, never a body still
 * streaming in behind headers that already arrived. `settle` starts reading
 * the returned response at once, while the browser still holds the body: a
 * later navigation can drop it.
 */
function pageResponse(
  response: ResponseRecord,
  postData: string | undefined,
  waitSignal: AbortSignal,
  readBody: (start: () => Promise<Buffer>) => Promise<Buffer>,
): Seen<PageResponse> {
  let started: Promise<Buffer> | undefined;
  let settled = false;
  const start = (): Promise<Buffer> =>
    (started ??= response.body().catch((cause: unknown) => {
      throw new TestError('ACTION_FAILED', `waitForResponse: response body could not be read: ${cause instanceof Error ? cause.message : String(cause)}`);
    }));
  const body = async (): Promise<Buffer> => {
    if (!settled && !waitSignal.aborted) {
      const inWait = await raceAbort(start(), waitSignal, 'waitForResponse body').catch((cause: unknown) => {
        // The wait returned this response while the read was pending: it goes on as a read of that response.
        if (settled) return undefined;
        throw cause;
      });
      if (inWait !== undefined) return Buffer.from(inWait);
    }
    return Buffer.from(await readBody(start));
  };
  const text = async (): Promise<string> => new TextDecoder().decode(await body());
  const headers = Object.fromEntries(Object.entries(response.headers).filter(([name]) => name !== 'set-cookie'));
  const view: PageResponse = {
    url: response.url,
    status: response.status,
    headers,
    body,
    // oxlint-disable-next-line e2e/no-unchecked-json -- public API: the caller names T, unknown by default
    json: async <T = unknown>() => JSON.parse(await text()) as T,
    text,
    request: webRequest(response.request, postData),
  };
  return {
    view,
    settle() {
      settled = true;
      // Never rejects unheard: a failed read is kept for the readers.
      start().catch(() => undefined);
    },
  };
}

/**
 * Navigates the tab and waits for the network to go idle, all within one
 * call's budget. The wait counts the requests of the document the tab shows
 * after the navigation: a navigation to a fragment keeps the document and
 * the requests it still has open, as Playwright's does.
 */
export async function gotoNetworkIdle(surface: BidiSurface, url: string, call: EngineCall, api: string): Promise<void> {
  const started = Date.now();
  const { network } = surface;
  const since = network.mark();
  let tab: Tab;
  try {
    tab = await surface.navigate(url, 'complete', call, api);
  } catch (cause) {
    // The page sent the tab elsewhere while it loaded (a client redirect): the idle wait below covers the document that replaced it.
    if (!(cause instanceof Error && CONCURRENT_NAVIGATION.test(cause.message))) throw cause;
    tab = surface.tabFor(call);
  }
  const remaining = Math.max(1, call.timeoutMs - (Date.now() - started));
  await network.waitForIdle(tab, network.documentMark(tab, since), waitDeadline(remaining), call.signal, api);
}
