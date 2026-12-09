/**
 * The network half of the `browser` fixture: `route`, `unroute`,
 * `unrouteAll`, `waitForResponse`, `waitForRequest`, and `setNetwork`, with
 * the names, signatures, and errors of `@e2e-dev/web`'s, over the surface's
 * `BidiNetwork`.
 */

import {
  Deadline,
  EngineError,
  raceAbort,
  rejectUnknownOptions,
  stepTimeout,
  TestError,
  withTimeout,
  type EngineFixtureContext,
  type FixtureOperation,
  type FixtureOperations,
  type OperationContext,
} from '@e2e-dev/core/engine';
import type { BidiBrowser, PageResponse, WebRequest } from './fixtures.ts';
import type { BidiNetwork, RequestRecord, ResponseRecord } from './network.ts';
import { patternLabel, routePatternsEqual, routeMethodMatches, toRoutePattern, toWaitPattern, type NormalizedRoutePattern } from './route-pattern.ts';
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

/** The members this module adds to the `browser` fixture. */
export type NetworkMembers = Pick<BidiBrowser, 'route' | 'unroute' | 'unrouteAll' | 'waitForResponse' | 'waitForRequest' | 'setNetwork'>;

/** What the fixture's network members need of the surface. */
export interface NetworkFixtureDeps {
  readonly network: BidiNetwork;
  readonly shownTab: () => Tab;
  readonly browserName: () => string;
  readonly projectRoot: () => string;
  /** Fails the call on a dialog nothing answered, and on a route handler's failure no step awaited. */
  readonly failOnDialog: () => void;
}

/** Builds the network members of one attempt's `browser` fixture, and how the harness records each. */
export function networkMembers(deps: NetworkFixtureDeps, context: EngineFixtureContext): { members: NetworkMembers; operations: FixtureOperations<NetworkMembers> } {
  const { network } = deps;
  const routes = new RouteTable(network);
  const baseHref = (): string => context.app.resolveUrl('');

  /**
   * One wait for a request or a response of the active tab: the test's
   * predicate over each candidate's view, or the pattern over its request's
   * URL and method. The pattern compiles before the wait, so an invalid glob
   * fails before anything waits. A view can take a read of the browser (a
   * request body), so candidates are judged one at a time, in the order the
   * browser sent them. `waitSignal` aborts when the wait ends. The wait
   * listens before it adds the body collector, and reads a candidate's view
   * only once the collector is in place.
   */
  const wait = <Candidate, View>(
    api: 'browser.waitForResponse' | 'browser.waitForRequest',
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
    const operation = context.operation(stepTimeout(options?.timeout, api));
    const tab = deps.shownTab();
    const ended = new AbortController();
    return new Promise<View>((resolve, reject) => {
      let done = false;
      const finish = (outcome: () => void): void => {
        if (done) return;
        done = true;
        off();
        clearTimeout(timer);
        operation.signal.removeEventListener('abort', cancelled);
        outcome();
        ended.abort();
      };
      const cancelled = (): void => finish(() => reject(new EngineError('CANCELLED', `${api} was cancelled`, { retryable: false })));
      const timer = Number.isFinite(operation.timeoutMs)
        ? setTimeout(() => finish(() => reject(new EngineError('OPERATION_TIMEOUT', `${api} timed out after ${String(operation.timeoutMs)}ms waiting for ${patternLabel(pattern)}`, { retryable: false }))), Math.max(1, operation.timeoutMs))
        : undefined;
      operation.signal.addEventListener('abort', cancelled, { once: true });
      let judged = Promise.resolve();
      const off = subscribe((candidate) => {
        const request = requestOf(candidate);
        if (done || request.tab !== tab) return;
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

  const members: NetworkMembers = {
    async route(pattern, handler) {
      const wirePattern = toRoutePattern('browser.route', pattern);
      if (typeof handler !== 'function') throw new TestError('INVALID_ARGUMENT', 'browser.route takes a handler function');
      const { matches } = urlPattern(wirePattern.url, baseHref);
      deps.failOnDialog();
      await routes.add(
        storedRoute(wirePattern, matches, handler, {
          network,
          browserName: deps.browserName,
          projectRoot: deps.projectRoot,
          resolveUrl: (url) => context.app.resolveUrl(url),
          actionTimeout: () => context.operation().timeoutMs,
        }),
      );
    },
    async unroute(pattern) {
      const wirePattern = toRoutePattern('browser.unroute', pattern);
      deps.failOnDialog();
      await routes.remove((route) => routePatternsEqual(route.pattern, wirePattern));
    },
    async unrouteAll() {
      deps.failOnDialog();
      await routes.remove(() => true);
    },
    waitForResponse(pattern, options) {
      return wait<ResponseRecord, PageResponse>(
        'browser.waitForResponse',
        pattern,
        options,
        (listener) => network.onResponse(listener),
        (response) => response.request,
        async (response, waitSignal) => pageResponse(response, await network.postData(response.request), waitSignal, context),
      );
    },
    waitForRequest(pattern, options) {
      return wait<RequestRecord, WebRequest>(
        'browser.waitForRequest',
        pattern,
        options,
        (listener) => network.onRequest(listener),
        (record) => record,
        async (record) => ({ view: webRequest(record, await network.postData(record)), settle: () => undefined }),
      );
    },
    async setNetwork(state) {
      if (state !== 'online' && state !== 'offline') {
        throw new TestError('INVALID_ARGUMENT', `browser.setNetwork takes "online" or "offline", got ${JSON.stringify(state)}`);
      }
      deps.failOnDialog();
      await network.setOffline(state === 'offline');
    },
  };
  const action: FixtureOperation = { kind: 'resource' };
  const label = (pattern: unknown): string => patternLabel(pattern);
  return {
    members,
    operations: {
      route: { ...action, label },
      unroute: { ...action, label },
      unrouteAll: action,
      // Each wait owns its deadline, so its timeout names the pattern it waited for.
      waitForResponse: { ...action, timeout: false, label },
      waitForRequest: { ...action, timeout: false, label },
      setNetwork: { ...action, label: (state) => String(state) },
    },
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
function pageResponse(response: ResponseRecord, postData: string | undefined, waitSignal: AbortSignal, context: EngineFixtureContext): Seen<PageResponse> {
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
    const { signal, timeoutMs } = context.operation();
    const bytes = await raceAbort(
      withTimeout(start(), timeoutMs, () => new TestError('ACTION_FAILED', `waitForResponse: response body did not finish within ${String(timeoutMs)}ms`)),
      signal,
      'waitForResponse body',
    );
    return Buffer.from(bytes);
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
 * operation's budget. The wait counts the requests of the document the tab
 * shows after the navigation: a navigation to a fragment keeps the document
 * and the requests it still has open, as Playwright's does.
 */
export async function gotoNetworkIdle(surface: BidiSurface, url: string, operation: OperationContext, api: string): Promise<void> {
  const started = Date.now();
  const { network } = surface;
  const since = network.mark();
  let tab: Tab;
  try {
    tab = await surface.navigate(url, 'complete', operation, api);
  } catch (cause) {
    // The page sent the tab elsewhere while it loaded (a client redirect): the idle wait below covers the document that replaced it.
    if (!(cause instanceof Error && CONCURRENT_NAVIGATION.test(cause.message))) throw cause;
    tab = surface.tabFor(operation);
  }
  const remaining = Math.max(1, operation.timeoutMs - (Date.now() - started));
  await network.waitForIdle(tab, network.documentMark(tab, since), new Deadline(remaining), operation.signal, api);
}
