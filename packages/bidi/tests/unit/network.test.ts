/** The handle's network over a scripted browser: routes, redirect hops, waits, idle, and network events. */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as zlib from 'node:zlib';
import { Deadline, type EngineCall, type EngineEvent, type EngineStepFactory } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import type { WebRoute } from '../../src/fixtures.ts';
import { BidiNetwork, type NetworkHost, type RequestRecord, type ResponseRecord } from '../../src/network.ts';
import { networkMembers } from '../../src/network-fixture.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { toRoutePattern } from '../../src/route-pattern.ts';
import { fetchDecodesZstd, RouteTable, storedRoute } from '../../src/routes.ts';
import { Tab } from '../../src/tab.ts';

/** A command the fake browser received. */
interface Sent {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

/** A browser that answers a command with its result in `answers`, any other with an empty result, and sends the events a test emits. */
type FakeAnswer = { readonly result: unknown } | { readonly error: string; readonly message?: string };

function fakeBrowser(answers: Readonly<Record<string, unknown>> = {}, onSend?: (method: string, params: Record<string, unknown>) => FakeAnswer | undefined) {
  const sent: Sent[] = [];
  let receive: (message: string) => void = () => undefined;
  /** Commands whose answer waits for the test to release it. */
  const deferred = new Map<string, Promise<void>>();
  const transport: BidiTransport = {
    send: (text) => {
      const { id, method, params } = JSON.parse(text) as { id: number; method: string; params: Record<string, unknown> };
      sent.push({ method, params });
      const custom = onSend?.(method, params);
      const payload =
        custom !== undefined
          ? 'error' in custom
            ? { type: 'error', id, error: custom.error, message: custom.message ?? custom.error }
            : { type: 'success', id, result: custom.result }
          : {
              type: 'success',
              id,
              result: answers[method] ?? (method === 'network.addIntercept' ? { intercept: 'i1' } : method === 'network.addDataCollector' ? { collector: 'c1' } : {}),
            };
      void (deferred.get(method) ?? Promise.resolve()).then(() => receive(JSON.stringify(payload)));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  const connection = new BidiConnection(transport);
  return {
    connection,
    sent,
    emit: (method: string, params: unknown) => receive(JSON.stringify({ type: 'event', method, params })),
    calls: (method: string) => sent.filter((each) => each.method === method),
    /** Holds the answers to `method` until the returned function is called. */
    defer: (method: string): (() => void) => {
      let release: () => void = () => undefined;
      deferred.set(
        method,
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      return release;
    },
  };
}

/** A network over the fake browser, with one tab `tab1` and the engine events it emitted. */
async function setup(
  browserName = 'chromium',
  configuredHeadersFor?: (url: string) => Readonly<Record<string, string>> | undefined,
  { answers, onSend, ...extra }: Pick<NetworkHost, 'sharedIntercept' | 'fetchHeadersFor' | 'bypassCache'> & {
    answers?: Readonly<Record<string, unknown>>;
    onSend?: (method: string, params: Record<string, unknown>) => FakeAnswer | undefined;
  } = {},
) {
  const browser = fakeBrowser(answers, onSend);
  const tab = new Tab(browser.connection, 'tab1');
  const events: Extract<EngineEvent, { type: 'network' | 'error' }>[] = [];
  const network = new BidiNetwork({
    connection: () => browser.connection,
    tabOf: (context) => (context === 'tab1' || context === 'frame1' ? tab : undefined),
    userContext: () => 'uc1',
    browserName: () => browserName,
    emit: (event) => events.push(event),
    ...(configuredHeadersFor === undefined ? {} : { configuredHeadersFor }),
    ...extra,
  });
  await network.follow(browser.connection);
  return { ...browser, tab, network, events };
}

/** A `network.beforeRequestSent` event's parameters. */
function requestEvent(
  id: string,
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    redirectCount?: number;
    blocked?: boolean;
    intercepts?: string[];
    context?: string;
    inlineBody?: string;
    bodySize?: number;
    navigation?: string | null;
    destination?: string;
    initiatorType?: string | null;
  } = {},
) {
  return {
    context: options.context ?? 'tab1',
    isBlocked: options.blocked ?? false,
    navigation: options.navigation ?? null,
    redirectCount: options.redirectCount ?? 0,
    timestamp: 0,
    ...(options.blocked === true ? { intercepts: options.intercepts ?? ['i1'] } : {}),
    request: {
      request: id,
      url,
      method: options.method ?? 'GET',
      headers: Object.entries(options.headers ?? {}).map(([name, value]) => ({ name, value: { type: 'string', value } })),
      cookies: [],
      headersSize: 0,
      bodySize: options.bodySize ?? null,
      ...(options.inlineBody === undefined ? {} : { 'goog:hasPostData': true, 'goog:postData': options.inlineBody }),
      destination: options.destination ?? '',
      initiatorType: options.initiatorType ?? null,
      timings: {},
    },
  };
}

/** A response event's parameters for request `id`, at hop `redirectCount`. */
function responseEvent(id: string, url: string, status = 200, statusText = 'OK', options: { redirectCount?: number; headers?: Record<string, string>; bodySize?: number; contentSize?: number } = {}) {
  return {
    ...requestEvent(id, url, { redirectCount: options.redirectCount ?? 0 }),
    response: {
      url,
      protocol: 'http/1.1',
      status,
      statusText,
      fromCache: false,
      headers: Object.entries(options.headers ?? {}).map(([name, value]) => ({ name, value: { type: 'string', value } })),
      mimeType: 'text/html',
      bytesReceived: 0,
      headersSize: 0,
      bodySize: options.bodySize ?? 0,
      // Firefox counts the bytes received only: its decoded size is always 0.
      content: { size: options.contentSize ?? options.bodySize ?? 0 },
    },
  };
}

/** A minimal step factory whose calls get `defaultTimeoutMs`, or the step option's own timeout when a number. */
function makeSteps(defaultTimeoutMs = 5_000): EngineStepFactory {
  return (options, run) =>
    (...args) => {
      const requested = typeof options.timeout === 'function' ? options.timeout(...args) : options.timeout;
      const timeoutMs = typeof requested === 'number' ? requested : defaultTimeoutMs;
      const call: EngineCall = { signal: new AbortController().signal, timeoutMs, origin: 'test' };
      return run(call, ...args);
    };
}

const resolveAppUrl = (url: string): string => new URL(url, 'http://app.test/').href;

/** Builds `networkMembers` over `network` with a fresh `RouteTable` and step factory. */
function createMembers(network: BidiNetwork, browserName = 'chromium', defaultTimeoutMs = 5_000) {
  const routes = new RouteTable(network);
  return networkMembers(
    { network, routes, browserName: () => browserName, projectRoot: () => process.cwd(), failOnDialog: () => undefined },
    makeSteps(defaultTimeoutMs),
    resolveAppUrl,
  );
}

/** An HTTP server on a free loopback port that records each request's headers and answers 200. */
async function listen(seen: Record<string, string | string[] | undefined>[]): Promise<Server> {
  const server = createServer((request, response) => {
    seen.push(request.headers);
    response.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

/** Waits, up to 5s, until `done` holds. */
async function waitUntil(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Lets the fake browser's replies and the handlers they wake run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** A route over `pattern` that records the order it ran in and decides with `decide`. */
function route(network: BidiNetwork, pattern: string, decide: (route: WebRoute) => Promise<void>) {
  const wire = toRoutePattern('context.route', pattern);
  return storedRoute(wire, (url) => pattern === '**/*' || url.endsWith(pattern.replace('**', '')), decide, {
    network,
    browserName: () => 'chromium',
    projectRoot: () => process.cwd(),
    resolveUrl: resolveAppUrl,
    actionTimeout: () => 1000,
  });
}

describe('routes', () => {
  it('routes a request the new intercept blocked before network.addIntercept answered', async () => {
    const { network, emit, calls, defer } = await setup('chromium', undefined, { sharedIntercept: (id) => id === 'credentials' });
    const release = defer('network.addIntercept');
    const routed: string[] = [];
    const adding = new RouteTable(network).add(
      route(network, '**/*', async (each) => {
        routed.push(each.request.url);
        await each.fulfill({ status: 200, body: 'routed' });
      }),
    );
    await waitUntil(() => calls('network.addIntercept').length === 1);
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/poll', { blocked: true, intercepts: ['i1', 'credentials'] }));
    emit('network.beforeRequestSent', requestEvent('r2', 'http://app.test/other', { blocked: true, intercepts: ['another'] }));
    await settle();
    expect(routed).toEqual([]);
    release();
    await adding;
    await settle();
    expect(routed).toEqual(['http://app.test/poll']);
    expect(calls('network.provideResponse').map((call) => call.params['request'])).toEqual(['r1']);
    expect(calls('network.continueRequest')).toEqual([]);
  });

  it('runs routes newest first, falls back down the chain, and continues a request no route decided', async () => {
    const { network, emit, calls } = await setup();
    const table = new RouteTable(network);
    const ran: number[] = [];
    await table.add(
      route(network, '**/*', async (each) => {
        ran.push(1);
        await each.fallback();
      }),
    );
    await table.add(
      route(network, '**/page.html', async (each) => {
        ran.push(2);
        await each.fallback();
      }),
    );
    expect(calls('network.addIntercept')).toHaveLength(1);
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/page.html', { blocked: true }));
    await settle();
    expect(ran).toEqual([2, 1]);
    expect(calls('network.continueRequest')).toEqual([{ method: 'network.continueRequest', params: { request: 'r1' } }]);
  });

  it('fulfills with the derived content type and the CORS headers a cross-origin request needs', async () => {
    const { network, emit, calls } = await setup();
    const table = new RouteTable(network);
    await table.add(route(network, '**/*', (each) => each.fulfill({ status: 201, json: { ok: true } })));
    emit('network.beforeRequestSent', requestEvent('r1', 'http://api.test/cars', { blocked: true, headers: { Origin: 'http://app.test' } }));
    await settle();
    const provided = calls('network.provideResponse')[0];
    if (provided === undefined) throw new Error('no response provided');
    const headers = Object.fromEntries((provided.params['headers'] as { name: string; value: { value: string } }[]).map((header) => [header.name, header.value.value]));
    expect(provided.params).toMatchObject({ request: 'r1', statusCode: 201, reasonPhrase: 'Created', body: { type: 'base64', value: Buffer.from('{"ok":true}').toString('base64') } });
    expect(headers).toEqual({ 'content-type': 'application/json', 'access-control-allow-origin': 'http://app.test', 'access-control-allow-credentials': 'true', vary: 'Origin' });
  });

  it('answers a CORS preflight for a routed request itself, and lets one for an unrouted request through', async () => {
    const { network, emit, calls } = await setup();
    const table = new RouteTable(network);
    await table.add(route(network, '**/cars', (each) => each.continue()));
    const preflight = { method: 'OPTIONS', blocked: true, headers: { origin: 'http://app.test', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } };
    emit('network.beforeRequestSent', requestEvent('r1', 'http://api.test/cars', preflight));
    emit('network.beforeRequestSent', requestEvent('r2', 'http://api.test/other', preflight));
    await settle();
    expect(calls('network.provideResponse').map((call) => [call.params['request'], call.params['statusCode']])).toEqual([['r1', 204]]);
    expect(calls('network.continueRequest').map((call) => call.params['request'])).toEqual(['r2']);
  });

  it('latches a handler that decides nothing and aborts its request, and reports unconsumed failures on report()', async () => {
    const { network, emit, calls, events } = await setup();
    const table = new RouteTable(network);
    await table.add(route(network, '**/*', () => Promise.resolve()));
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/', { blocked: true }));
    await settle();
    expect(calls('network.failRequest').map((call) => call.params['request'])).toEqual(['r1']);
    expect(() => network.failOnLatched()).toThrow('route handler returned without calling fulfill, continue, fallback, or abort');
    expect(() => network.failOnLatched()).not.toThrow();

    emit('network.beforeRequestSent', requestEvent('r2', 'http://app.test/', { blocked: true }));
    await settle();
    network.report();
    expect(events).toMatchObject([{ type: 'error', error: { message: 'route handler returned without calling fulfill, continue, fallback, or abort' } }]);
  });

  it('removes an intercept the browser added after its handle detached, so the next adds its own and bypasses the cache again', async () => {
    const bypassed: boolean[] = [];
    const { network, calls, defer } = await setup('chromium', undefined, {
      bypassCache: (bypass) => {
        bypassed.push(bypass);
        return Promise.resolve();
      },
    });
    const release = defer('network.addIntercept');
    const adding = new RouteTable(network).add(route(network, '**/*', (each) => each.continue()));
    await waitUntil(() => calls('network.addIntercept').length === 1);
    await network.detach();
    release();
    await adding;
    await settle();
    expect(calls('network.removeIntercept').map((call) => call.params['intercept'])).toEqual(['i1']);
    expect(bypassed).toEqual([true, false]);
    await new RouteTable(network).add(route(network, '**/*', (each) => each.continue()));
    expect(calls('network.addIntercept')).toHaveLength(2);
    expect(bypassed).toEqual([true, false, true]);
  });

  it('keeps the cache bypassed for a route added while the last route was being removed', async () => {
    const bypassed: boolean[] = [];
    const { network, calls, defer } = await setup('chromium', undefined, {
      bypassCache: (bypass) => {
        bypassed.push(bypass);
        return Promise.resolve();
      },
    });
    const table = new RouteTable(network);
    await table.add(route(network, '**/*', (each) => each.continue()));
    const release = defer('network.removeIntercept');
    const removing = table.remove(() => true);
    await waitUntil(() => calls('network.removeIntercept').length === 1);
    const adding = table.add(route(network, '**/*', (each) => each.continue()));
    await waitUntil(() => calls('network.addIntercept').length === 2);
    release();
    await Promise.all([removing, adding]);
    await settle();
    expect(bypassed.at(-1)).toBe(true);
  });

  it("releases the routes' cache bypass at detach when the browser is gone", async () => {
    const bypassed: boolean[] = [];
    const browser = fakeBrowser();
    let gone = false;
    const tab = new Tab(browser.connection, 'tab1');
    const network = new BidiNetwork({
      connection: () => {
        if (gone) throw new Error('the browser is gone');
        return browser.connection;
      },
      tabOf: (context) => (context === 'tab1' ? tab : undefined),
      userContext: () => 'uc1',
      browserName: () => 'chromium',
      emit: () => undefined,
      bypassCache: (bypass) => {
        bypassed.push(bypass);
        return Promise.resolve();
      },
    });
    await network.follow(browser.connection);
    await new RouteTable(network).add(route(network, '**/*', (each) => each.continue()));
    gone = true;
    await network.detach();
    expect(bypassed).toEqual([true, false]);
  });

  it('adds no intercept for a handle that detached while the cache bypass was pending, so the next keeps its own', async () => {
    let releaseBypass: () => void = () => undefined;
    const bypassed: boolean[] = [];
    const bypassCache = (bypass: boolean): Promise<void> => {
      bypassed.push(bypass);
      return bypassed.length === 1
        ? new Promise((resolve) => {
            releaseBypass = resolve;
          })
        : Promise.resolve();
    };
    const { network, calls, defer } = await setup('chromium', undefined, { bypassCache });
    const adding = new RouteTable(network).add(route(network, '**/*', (each) => each.continue()));
    await waitUntil(() => bypassed.length === 1);
    await network.detach();
    const releaseIntercept = defer('network.addIntercept');
    releaseBypass();
    await settle();
    const next = new RouteTable(network).add(route(network, '**/*', (each) => each.continue()));
    await settle();
    releaseIntercept();
    await Promise.all([adding, next]);
    await settle();
    expect(calls('network.addIntercept')).toHaveLength(1);
    expect(calls('network.removeIntercept')).toEqual([]);
    await network.stopIntercepting();
    expect(calls('network.removeIntercept').map((call) => call.params['intercept'])).toEqual(['i1']);
  });

  it('removes a data collector the browser added after detach, and the next adds its own', async () => {
    const { network, calls, defer } = await setup();
    const release = defer('network.addDataCollector');
    const collecting = network.ensureCollector();
    await waitUntil(() => calls('network.addDataCollector').length === 1);
    await network.detach();
    release();
    await collecting;
    expect(calls('network.removeDataCollector').map((call) => call.params['collector'])).toEqual(['c1']);
    await network.ensureCollector();
    expect(calls('network.addDataCollector')).toHaveLength(2);
  });

  it("drops a handler's failure once its handle detached, so it fails no step later", async () => {
    const { network, emit } = await setup();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await new RouteTable(network).add(
      route(network, '**/*', async () => {
        await gate;
        throw new Error('late handler failure');
      }),
    );
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/', { blocked: true }));
    await settle();
    await network.detach();
    release();
    await settle();
    expect(() => network.failOnLatched()).not.toThrow();
  });

  it('changes every redirect hop the way a continue changed the request, and the cookie a route set is never sent', async () => {
    const { network, emit, calls } = await setup();
    const table = new RouteTable(network);
    await table.add(route(network, '**/*', (each) => each.continue({ headers: { ...each.request.headers, custom: 'value', cookie: 'override', foo: undefined } })));
    const headers = { accept: '*/*', foo: 'a', cookie: 'kept=1' };
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/redirect', { blocked: true, headers }));
    await settle();
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/echo', { blocked: true, headers, redirectCount: 1 }));
    await settle();
    const sent = calls('network.continueRequest').map((call) => Object.fromEntries((call.params['headers'] as { name: string; value: { value: string } }[]).map((header) => [header.name, header.value.value])));
    expect(sent[0]).toEqual({ accept: '*/*', custom: 'value' });
    expect(sent[1]).toEqual({ accept: '*/*', cookie: 'kept=1', custom: 'value' });
  });

  it("adds the app's configured headers to a request a route holds, and only on the app's origin", async () => {
    const { network, emit, calls } = await setup('chromium', (url) => (new URL(url).origin === 'http://app.test' ? { 'x-preview-token': 'abc' } : undefined));
    const table = new RouteTable(network);
    await table.add(
      route(network, '**/*', async (each) => {
        await each.continue();
      }),
    );
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/page.html', { blocked: true, headers: { Accept: '*/*' } }));
    emit('network.beforeRequestSent', requestEvent('r2', 'http://cdn.test/app.js', { blocked: true, headers: { Accept: '*/*' } }));
    await settle();
    const [app, cdn] = calls('network.continueRequest');
    expect(app?.params).toEqual({
      request: 'r1',
      headers: [
        { name: 'Accept', value: { type: 'string', value: '*/*' } },
        { name: 'x-preview-token', value: { type: 'string', value: 'abc' } },
      ],
    });
    expect(cdn?.params).toEqual({ request: 'r2' });
  });

  it("continues a request of a tab that is not the handle's with its own headers", async () => {
    const { network, emit, calls } = await setup('chromium', () => ({ 'x-preview-token': 'abc' }), { sharedIntercept: (id) => id === 'credentials' });
    await new RouteTable(network).add(route(network, '**/*', (each) => each.continue()));
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/', { blocked: true, context: 'users-tab', intercepts: ['i1', 'credentials'], headers: { Accept: '*/*' } }));
    await settle();
    expect(calls('network.continueRequest').map((call) => call.params)).toEqual([{ request: 'r1' }]);
  });

  it('sends route.fetch() with the configured headers to an origin that gets them, and without them elsewhere', async () => {
    const seen: Record<string, string | string[] | undefined>[] = [];
    const servers = await Promise.all([listen(seen), listen(seen)]);
    try {
      const [app, other] = servers.map((server) => `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
      const configured = (url: string) => (new URL(url).origin === app ? { 'x-preview-token': 'abc', 'x-page': 'configured' } : undefined);
      const { network, emit } = await setup('chromium', configured, { fetchHeadersFor: configured });
      const table = new RouteTable(network);
      await table.add(
        route(network, '**/*', async (each) => {
          await each.fetch();
          await each.continue();
        }),
      );
      emit('network.beforeRequestSent', requestEvent('r1', `${app!}/page`, { blocked: true, headers: { 'X-Page': 'page', Accept: '*/*' } }));
      emit('network.beforeRequestSent', requestEvent('r2', `${other!}/page`, { blocked: true, headers: { 'X-Page': 'page', Accept: '*/*' } }));
      await waitUntil(() => seen.length === 2);
      const [toApp, toOther] = [seen.find((each) => each['x-preview-token'] !== undefined), seen.find((each) => each['x-preview-token'] === undefined)];
      expect(toApp).toMatchObject({ 'x-preview-token': 'abc', 'x-page': 'configured', accept: '*/*' });
      expect(toOther).toMatchObject({ 'x-page': 'page', accept: '*/*' });
    } finally {
      for (const server of servers) server.close();
    }
  });

  it.each([
    ['chromium', { inlineBody: '\u0001\u00ff\u0000' }, { 'goog:cdp.sendCommand': { result: { postData: 'Af8A', base64Encoded: true } } }],
    ['firefox', { bodySize: 3 }, { 'network.getData': { bytes: { type: 'base64', value: 'Af8A' } } }],
  ] as const)('sends the bytes of a body that is not UTF-8 with route.fetch() on %s', async (browserName, body, answers) => {
    const seen: Buffer[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        seen.push(Buffer.concat(chunks));
        response.end('ok');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { network, emit } = await setup(browserName, undefined, { answers });
      const table = new RouteTable(network);
      await table.add(
        route(network, '**/*', async (each) => {
          await each.fetch();
          await each.continue();
        }),
      );
      emit('network.beforeRequestSent', requestEvent('r1', `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/echo`, { blocked: true, method: 'POST', ...body }));
      await waitUntil(() => seen.length === 1);
      expect(seen[0]?.toString('hex')).toBe('01ff00');
    } finally {
      server.close();
    }
  });

  it('removes the intercept a route was adding when the last route went meanwhile, and the cache answers again', async () => {
    const bypassed: boolean[] = [];
    const { network, calls, defer } = await setup('chromium', undefined, {
      bypassCache: (bypass) => {
        bypassed.push(bypass);
        return Promise.resolve();
      },
    });
    const table = new RouteTable(network);
    const release = defer('network.addIntercept');
    const adding = table.add(route(network, '**/*', (each) => each.continue()));
    await waitUntil(() => calls('network.addIntercept').length === 1);
    await table.remove(() => true);
    release();
    await adding;
    expect(calls('network.removeIntercept').map((call) => call.params['intercept'])).toEqual(['i1']);
    expect(bypassed).toEqual([true, false]);
  });

  it('stops the intercept once the last route is gone', async () => {
    const { network, calls } = await setup();
    const table = new RouteTable(network);
    await table.add(route(network, '**/*', (each) => each.continue()));
    await table.remove(() => true);
    expect(calls('network.removeIntercept')).toEqual([{ method: 'network.removeIntercept', params: { intercept: 'i1' } }]);
  });

  it("leaves a request of no tab of the handle to another intercept holding it, and continues it beside the credentials'", async () => {
    const { network, emit, calls } = await setup('chromium', undefined, { sharedIntercept: (id) => id === 'credentials' });
    await new RouteTable(network).add(route(network, '**/*', (each) => each.abort()));
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/', { blocked: true, context: 'seed', intercepts: ['i1', 'seed', 'credentials'] }));
    emit('network.beforeRequestSent', requestEvent('r2', 'http://app.test/', { blocked: true, context: 'other', intercepts: ['i1', 'credentials'] }));
    await settle();
    expect(calls('network.continueRequest').map((call) => call.params['request'])).toEqual(['r2']);
    expect(calls('network.failRequest')).toEqual([]);
  });

  it('continues a request the removed intercept blocked before the removal took effect', async () => {
    const { network, emit, calls } = await setup();
    const table = new RouteTable(network);
    const ran: string[] = [];
    await table.add(
      route(network, '**/*', async (each) => {
        ran.push(each.request.url);
        await each.abort();
      }),
    );
    await table.remove(() => true);
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/late', { blocked: true }));
    await settle();
    expect(ran).toEqual([]);
    expect(calls('network.continueRequest')).toEqual([{ method: 'network.continueRequest', params: { request: 'r1' } }]);
  });
});

describe('waits', () => {
  it("reads a request body Firefox gives only through the collector for waitForRequest and waitForResponse's request", async () => {
    const { network, emit, calls } = await setup('firefox', undefined, { answers: { 'network.getData': { bytes: { type: 'string', value: 'hello=world' } } } });
    const members = createMembers(network, 'firefox');
    const request = members.waitForRequest('**/submit');
    const response = members.waitForResponse('**/submit');
    await settle();
    expect(calls('network.addDataCollector')).toHaveLength(1);
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/submit', { method: 'POST', bodySize: 11 }));
    emit('network.responseStarted', { ...responseEvent('r1', 'http://app.test/submit'), request: requestEvent('r1', 'http://app.test/submit', { method: 'POST', bodySize: 11 }).request });
    expect((await request).postData).toBe('hello=world');
    expect((await response).request.postData).toBe('hello=world');
  });

  it('hears a request and a response of any tab of the handle, a background one included, as the web engine does', async () => {
    const { network, emit } = await setup();
    const members = createMembers(network, 'chromium', 1_000);
    const request = members.waitForRequest('**/checkout');
    const response = members.waitForResponse('**/checkout');
    await settle();
    emit('network.beforeRequestSent', requestEvent('r0', 'http://other.test/checkout', { context: 'their-tab' }));
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/checkout'));
    emit('network.responseStarted', responseEvent('r1', 'http://app.test/checkout'));
    expect((await request).url).toBe('http://app.test/checkout');
    expect((await response).status).toBe(200);
  });

  it('sees a request and a response the browser sends while the body collector is being added, and reads the body once it is in place', async () => {
    const { network, emit, calls, defer } = await setup('firefox', undefined, { answers: { 'network.getData': { bytes: { type: 'string', value: 'hello=world' } } } });
    const release = defer('network.addDataCollector');
    const members = createMembers(network, 'firefox', 1_000);
    const request = members.waitForRequest('**/submit');
    const response = members.waitForResponse('**/submit');
    await settle();
    expect(calls('network.addDataCollector')).toHaveLength(1);
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/submit', { method: 'POST', bodySize: 11 }));
    emit('network.responseStarted', { ...responseEvent('r1', 'http://app.test/submit'), request: requestEvent('r1', 'http://app.test/submit', { method: 'POST', bodySize: 11 }).request });
    await settle();
    expect(calls('network.getData')).toHaveLength(0);
    release();
    expect((await request).postData).toBe('hello=world');
    expect((await response).url).toBe('http://app.test/submit');
  });

  it("reads each redirect hop's own body: the final response's bytes, never a fulfilled redirect's, and none for a redirect", async () => {
    const { network, emit, calls } = await setup('chromium', undefined, { answers: { 'network.getData': { bytes: { type: 'string', value: 'final' } } } });
    const members = createMembers(network, 'chromium');
    await members.route('**/next', (each) => each.fulfill({ status: 302, headers: { location: '/final' }, body: 'redirect bytes' }));
    const redirect = members.waitForResponse('**/next');
    const final = members.waitForResponse('**/final');
    await settle();
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/next', { blocked: true }));
    await waitUntil(() => calls('network.provideResponse').length === 1);
    emit('network.responseStarted', responseEvent('r1', 'http://app.test/next', 302, 'Found', { headers: { location: '/final' } }));
    emit('network.responseCompleted', responseEvent('r1', 'http://app.test/next', 302, 'Found', { headers: { location: '/final' } }));
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/final', { blocked: true, redirectCount: 1 }));
    emit('network.responseStarted', responseEvent('r1', 'http://app.test/final', 200, 'OK', { redirectCount: 1 }));
    emit('network.responseCompleted', responseEvent('r1', 'http://app.test/final', 200, 'OK', { redirectCount: 1, bodySize: 5 }));
    expect(await (await final).text()).toBe('final');
    await expect((await redirect).text()).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('unavailable for redirect responses') });
  });

  it('lets go of a fulfilled body and its hop once the request ends, while a response a wait returned still reads it', async () => {
    const { network, emit, calls } = await setup('firefox');
    const kept = network as unknown as { provided: Map<string, Buffer>; hops: Map<string, unknown> };
    const members = createMembers(network, 'firefox');
    await members.route('**/big*', (each) => each.fulfill({ body: 'x'.repeat(1024) }));
    await members.route('**/moved', (each) => each.fulfill({ status: 302, headers: { location: '/big-final' } }));
    const waited = members.waitForResponse('**/big1');
    for (const id of ['1', '2', '3']) emit('network.beforeRequestSent', requestEvent(`r${id}`, `http://app.test/big${id}`, { blocked: true }));
    // Firefox reports no response for a redirect a route fulfilled: the next hop ends it.
    emit('network.beforeRequestSent', requestEvent('r4', 'http://app.test/moved', { blocked: true }));
    await waitUntil(() => calls('network.provideResponse').length === 4);
    expect(kept.provided.size).toBe(4);
    for (const id of ['1', '2']) {
      emit('network.responseStarted', responseEvent(`r${id}`, `http://app.test/big${id}`));
      emit('network.responseCompleted', responseEvent(`r${id}`, `http://app.test/big${id}`, 200, 'OK', { bodySize: 1024 }));
    }
    emit('network.fetchError', { ...requestEvent('r3', 'http://app.test/big3'), errorText: 'NS_BINDING_ABORTED' });
    emit('network.beforeRequestSent', requestEvent('r4', 'http://app.test/big-final', { blocked: true, redirectCount: 1 }));
    await settle();
    expect(kept.provided.size).toBe(0);
    expect(kept.hops.size).toBe(0);
    expect(await (await waited).text()).toBe('x'.repeat(1024));
  });

  it("fails a body Firefox's collector hands back empty although the response had one, and keeps an empty compressed body empty", async () => {
    const { network, emit } = await setup('firefox', undefined, { answers: { 'network.getData': { bytes: { type: 'string', value: '' } } } });
    const members = createMembers(network, 'firefox');
    const latin = members.waitForResponse('**/latin');
    const gzip = members.waitForResponse('**/gzip-empty');
    await settle();
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/latin'));
    emit('network.responseStarted', responseEvent('r1', 'http://app.test/latin'));
    emit('network.responseCompleted', responseEvent('r1', 'http://app.test/latin', 200, 'OK', { bodySize: 1, contentSize: 0 }));
    emit('network.beforeRequestSent', requestEvent('r2', 'http://app.test/gzip-empty'));
    emit('network.responseStarted', responseEvent('r2', 'http://app.test/gzip-empty'));
    emit('network.responseCompleted', responseEvent('r2', 'http://app.test/gzip-empty', 200, 'OK', { bodySize: 20, contentSize: 0, headers: { 'Content-Encoding': 'gzip' } }));
    await expect((await latin).body()).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('firefox did not hand over the 1-byte body') });
    expect(await (await gzip).text()).toBe('');
  });

  it("bounds a returned response's body read by the action timeout, and a read the predicate left pending once it is returned", async () => {
    const { network, emit } = await setup();
    const members = createMembers(network, 'chromium', 50);
    const slow = members.waitForResponse('**/slow', { timeout: 5_000 });
    const pending = new Map<string, Promise<Buffer>>();
    const predicate = members.waitForResponse(
      (response) => {
        const read = response.body();
        read.catch(() => undefined);
        pending.set(response.url, read);
        return response.url.endsWith('/also-slow');
      },
      { timeout: 5_000 },
    );
    await settle();
    // Headers arrive; the bodies never finish.
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/slow'));
    emit('network.responseStarted', responseEvent('r1', 'http://app.test/slow'));
    emit('network.beforeRequestSent', requestEvent('r2', 'http://app.test/also-slow'));
    emit('network.responseStarted', responseEvent('r2', 'http://app.test/also-slow'));
    const started = Date.now();
    await expect((await slow).text()).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'waitForResponse: response body did not finish within 50ms' });
    await predicate;
    // The read of a response the wait did not return ends with the wait.
    await expect(pending.get('http://app.test/slow')).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(pending.get('http://app.test/also-slow')).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'waitForResponse: response body did not finish within 50ms' });
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('requests', () => {
  it('leaves Firefox fetching the site icon to the browser, and the fragment off a request URL', async () => {
    const { network, emit, calls } = await setup('firefox');
    const seen: RequestRecord[] = [];
    network.onRequest((record) => seen.push(record));
    await new RouteTable(network).add(route(network, '**/*', (each) => each.abort()));
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/favicon.ico', { blocked: true, destination: 'image' }));
    emit('network.beforeRequestSent', requestEvent('r2', 'http://app.test/page.html#top', { headers: { Host: 'app.test', Accept: '*/*' } }));
    await settle();
    expect(calls('network.continueRequest').map((call) => call.params['request'])).toEqual(['r1']);
    expect(seen.map((record) => [record.url, record.headers])).toEqual([['http://app.test/page.html', { accept: '*/*' }]]);
  });

  it('reads headers named after members of Object.prototype as any other, joining repeats', async () => {
    const { network, emit } = await setup();
    const requests: RequestRecord[] = [];
    const responses: ResponseRecord[] = [];
    network.onRequest((record) => requests.push(record));
    network.onResponse((response) => responses.push(response));
    const header = (name: string, value: string) => ({ name, value: { type: 'string', value } });
    const request = requestEvent('r1', 'http://app.test/', { headers: { constructor: 'a', toString: 'b' } });
    emit('network.beforeRequestSent', { ...request, request: { ...request.request, headers: [...request.request.headers, header('Constructor', 'c'), header('__proto__', 'p')] } });
    const response = responseEvent('r1', 'http://app.test/');
    emit('network.responseStarted', { ...response, response: { ...response.response, headers: [header('Constructor', 'metadata'), header('constructor', 'more'), header('__proto__', 'x'), header('hasOwnProperty', 'y')] } });
    await settle();
    expect(Object.entries(requests[0]?.headers ?? {})).toEqual([
      ['constructor', 'a, c'],
      ['tostring', 'b'],
      ['__proto__', 'p'],
    ]);
    expect(Object.entries(responses[0]?.headers ?? {})).toEqual([
      ['constructor', 'metadata\nmore'],
      ['__proto__', 'x'],
      ['hasownproperty', 'y'],
    ]);
  });

  it('keeps a route.fetch() response header named __proto__ or constructor', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, ['__proto__', 'x', 'constructor', 'y', 'content-type', 'text/plain']);
      response.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { network, emit } = await setup();
      const fetched: [string, string][][] = [];
      await new RouteTable(network).add(
        route(network, '**/*', async (each) => {
          fetched.push(Object.entries((await each.fetch()).headers));
          await each.continue();
        }),
      );
      emit('network.beforeRequestSent', requestEvent('r1', `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`, { blocked: true }));
      await waitUntil(() => fetched.length === 1);
      expect(fetched[0]).toEqual(expect.arrayContaining([['__proto__', 'x'], ['constructor', 'y']]));
    } finally {
      server.close();
    }
  });

  it('waits for the network to stay quiet 500ms after the last request of the tab ended', async () => {
    const { network, emit, tab } = await setup();
    const since = network.mark();
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/data.json', { context: 'frame1' }));
    await settle();
    const started = Date.now();
    const idle = network.waitForIdle(tab, since, new Deadline(5_000), new AbortController().signal, 'context.goto');
    await new Promise((resolve) => setTimeout(resolve, 200));
    const ended = Date.now();
    emit('network.responseCompleted', responseEvent('r1', 'http://app.test/data.json'));
    await idle;
    expect(Date.now() - ended).toBeGreaterThanOrEqual(500);
    expect(Date.now() - started).toBeGreaterThanOrEqual(700);
  });

  it('goes idle only after a 500ms timer the page started before its last request ended', async () => {
    const { network, emit, tab } = await setup();
    const since = network.mark();
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/data.json'));
    await settle();
    const idle = network.waitForIdle(tab, since, new Deadline(5_000), new AbortController().signal, 'context.goto');
    let fired = false;
    setTimeout(() => {
      fired = true;
    }, 500);
    emit('network.responseCompleted', responseEvent('r1', 'http://app.test/data.json'));
    await idle;
    expect(fired).toBe(true);
  });

  it("counts the document's own open requests after a navigation that kept it, and leaves out a replaced document's", async () => {
    const { network, emit, tab } = await setup();
    emit('network.beforeRequestSent', requestEvent('doc1', 'http://app.test/', { navigation: 'n1' }));
    emit('network.responseCompleted', responseEvent('doc1', 'http://app.test/'));
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/slow'));
    await settle();
    const fragment = network.mark();
    // A fragment navigation sends no request: the document and its open request stay.
    await expect(network.waitForIdle(tab, network.documentMark(tab, fragment), new Deadline(200), new AbortController().signal, 'context.goto')).rejects.toThrow('1 request still open (http://app.test/slow)');
    const replaced = network.mark();
    emit('network.beforeRequestSent', requestEvent('doc2', 'http://app.test/next', { navigation: 'n2' }));
    emit('network.beforeRequestSent', requestEvent('frame-doc', 'http://app.test/frame', { navigation: 'n3', context: 'frame1' }));
    emit('network.responseCompleted', responseEvent('doc2', 'http://app.test/next'));
    await settle();
    // The frame's document request belongs to the new document and counts; the old document's open request does not.
    await expect(network.waitForIdle(tab, network.documentMark(tab, replaced), new Deadline(200), new AbortController().signal, 'context.goto')).rejects.toThrow('1 request still open (http://app.test/frame)');
  });

  it('credits the quiet the kept document already had after a navigation to a fragment', async () => {
    const { network, emit, tab } = await setup();
    emit('network.beforeRequestSent', requestEvent('doc1', 'http://app.test/', { navigation: 'n1' }));
    emit('network.responseCompleted', responseEvent('doc1', 'http://app.test/'));
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/data.json'));
    emit('network.responseCompleted', responseEvent('r1', 'http://app.test/data.json'));
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 600));
    const fragment = network.mark();
    const started = Date.now();
    await network.waitForIdle(tab, network.documentMark(tab, fragment), new Deadline(300), new AbortController().signal, 'context.goto');
    expect(Date.now() - started).toBeLessThan(100);
  });

  it("waits out only the rest of the quiet period when the kept document's last request ended lately", async () => {
    const { network, emit, tab } = await setup();
    emit('network.beforeRequestSent', requestEvent('doc1', 'http://app.test/', { navigation: 'n1' }));
    emit('network.responseCompleted', responseEvent('doc1', 'http://app.test/'));
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/data.json'));
    await settle();
    const ended = Date.now();
    emit('network.responseCompleted', responseEvent('r1', 'http://app.test/data.json'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const fragment = network.mark();
    await network.waitForIdle(tab, network.documentMark(tab, fragment), new Deadline(2_000), new AbortController().signal, 'context.goto');
    expect(Date.now() - ended).toBeGreaterThanOrEqual(495);
    expect(Date.now() - ended).toBeLessThan(650);
  });

  it('times out an idle wait naming what is still open', async () => {
    const { network, emit, tab } = await setup();
    const since = network.mark();
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/never'));
    await settle();
    await expect(network.waitForIdle(tab, since, new Deadline(200), new AbortController().signal, 'context.goto')).rejects.toThrow(
      'timed out in context.goto waiting for the network to go idle: 1 request still open (http://app.test/never)',
    );
  });

  it("reports failed requests and error responses of the handle's tabs, not cancellations or a missing favicon", async () => {
    const { emit, events } = await setup();
    emit('network.fetchError', { ...requestEvent('r1', 'http://app.test/api'), errorText: 'net::ERR_CONNECTION_REFUSED' });
    emit('network.fetchError', { ...requestEvent('r2', 'http://app.test/old'), errorText: 'net::ERR_ABORTED' });
    emit('network.responseCompleted', responseEvent('r3', 'http://app.test/missing', 404, 'Not Found'));
    emit('network.responseCompleted', responseEvent('r4', 'http://app.test/favicon.ico', 404, 'Not Found'));
    emit('network.responseCompleted', responseEvent('r5', 'http://app.test/boom', 500, 'Internal Server Error'));
    emit('network.responseCompleted', { ...responseEvent('r6', 'http://app.test/elsewhere', 404, 'Not Found'), context: 'users-tab' });
    emit('network.fetchError', { ...requestEvent('r7', 'http://app.test/api', { context: 'users-tab' }), errorText: 'net::ERR_CONNECTION_REFUSED' });
    await settle();
    expect(events).toEqual([
      { type: 'network', method: 'GET', url: 'http://app.test/api', error: 'net::ERR_CONNECTION_REFUSED' },
      { type: 'network', method: 'GET', url: 'http://app.test/missing', status: 404 },
      { type: 'network', method: 'GET', url: 'http://app.test/boom', status: 500 },
    ]);
  });
});

describe('network edge cases', () => {
  it('propagates collector startup failure to waitForResponse without hanging', async () => {
    const browser = fakeBrowser();
    const tab = new Tab(browser.connection, 'tab1');
    const network = new BidiNetwork({
      connection: () => {
        throw new Error('browser disconnected');
      },
      tabOf: () => tab,
      userContext: () => 'uc1',
      browserName: () => 'chromium',
      emit: () => undefined,
    });
    const members = createMembers(network);
    await expect(members.waitForResponse('**/data', { timeout: 5_000 })).rejects.toThrow('browser disconnected');
  });

  it('does not activate a route whose registration aborted before addIntercept answered, and cleans up the late intercept', async () => {
    const cacheCalls: boolean[] = [];
    const { network, defer, calls, emit } = await setup('chromium', undefined, {
      bypassCache: async (bypass) => {
        cacheCalls.push(bypass);
      },
    });
    const routes = new RouteTable(network);
    const release = defer('network.addIntercept');
    const controller = new AbortController();
    let ran = false;
    const pending = routes.add(
      route(network, '**/*', async (each) => {
        ran = true;
        await each.abort();
      }),
      controller.signal,
    );
    await settle();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    release();
    await waitUntil(() => calls('network.removeIntercept').length === 1);
    expect(cacheCalls).toEqual([true, false]);
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/x', { blocked: true, intercepts: ['i1'] }));
    await settle();
    expect(ran).toBe(false);
    expect(calls('network.continueRequest')).toHaveLength(1);
  });

  it('rolls back route registration and releases cache hold when addIntercept fails, while preserving hold for a later registration', async () => {
    const cacheCalls: boolean[] = [];
    let failAdd = true;
    const { network, emit, calls } = await setup('chromium', undefined, {
      bypassCache: async (bypass) => {
        cacheCalls.push(bypass);
      },
      onSend: (method) => {
        if (method === 'network.addIntercept' && failAdd) return { error: 'unknown error', message: 'intercept failed' };
        return undefined;
      },
    });
    const routes = new RouteTable(network);
    let failedRan = false;
    await expect(
      routes.add(
        route(network, '**/*', async (each) => {
          failedRan = true;
          await each.abort();
        }),
      ),
    ).rejects.toThrow('intercept failed');
    expect(cacheCalls).toEqual([true, false]);

    failAdd = false;
    let goodRan = false;
    await routes.add(
      route(network, '**/good', async (each) => {
        goodRan = true;
        await each.fulfill({ status: 200, body: 'ok' });
      }),
    );
    emit('network.beforeRequestSent', requestEvent('r1', 'http://app.test/other', { blocked: true }));
    emit('network.beforeRequestSent', requestEvent('r2', 'http://app.test/good', { blocked: true }));
    await settle();
    expect(failedRan).toBe(false);
    expect(goodRan).toBe(true);
    expect(calls('network.continueRequest')).toHaveLength(1);
  });

  it('retries a failed intercept removal on a subsequent unrouteAll and releases the cache hold once removed', async () => {
    const cacheCalls: boolean[] = [];
    let removeAttempts = 0;
    const { network, calls } = await setup('chromium', undefined, {
      bypassCache: async (bypass) => {
        cacheCalls.push(bypass);
      },
      onSend: (method) => {
        if (method === 'network.removeIntercept') {
          removeAttempts += 1;
          if (removeAttempts === 1) return { error: 'unknown error', message: 'remove failed' };
        }
        return undefined;
      },
    });
    const routes = new RouteTable(network);
    await routes.add(route(network, '**/*', (each) => each.continue()));
    await expect(routes.remove(() => true)).rejects.toThrow('remove failed');
    expect(cacheCalls).toEqual([true]);
    await routes.remove(() => true);
    expect(calls('network.removeIntercept')).toHaveLength(2);
    expect(cacheCalls).toEqual([true, false]);
  });

  it('detects whether fetch decodes zstd from runtime versions and zlib support', () => {
    expect(fetchDecodesZstd({ undici: '6.24.1' }, true)).toBe(false);
    expect(fetchDecodesZstd({ undici: '7.10.0' }, true)).toBe(false);
    expect(fetchDecodesZstd({ undici: '7.11.0' }, true)).toBe(true);
    expect(fetchDecodesZstd({ undici: '7.14.0' }, false)).toBe(false);
    expect(fetchDecodesZstd({ undici: '8.12.4' }, true)).toBe(true);
    expect(fetchDecodesZstd({ bun: '1.2.13' }, false)).toBe(false);
    expect(fetchDecodesZstd({ bun: '1.2.14' }, false)).toBe(true);
    expect(fetchDecodesZstd({ bun: '1.4.3' }, false)).toBe(true);
    expect(fetchDecodesZstd({}, true)).toBe(false);
  });

  it.runIf(typeof zlib.zstdCompressSync === 'function')(
    'matches fetch zstd decoding for content-encoding headers even when decoded bytes start with zstd magic bytes',
    async () => {
      const inner = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x01, 0x02, 0x03]);
      const compressed = zlib.zstdCompressSync(inner);
      const server = createServer((_request, response) => {
        response.writeHead(200, { 'content-encoding': 'zstd', 'content-length': String(compressed.length) });
        response.end(compressed);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const { network, emit } = await setup();
        let resultHeaders: Record<string, string> | undefined;
        let resultBody: Buffer | undefined;
        await new RouteTable(network).add(
          route(network, '**/*', async (each) => {
            const response = await each.fetch();
            resultHeaders = response.headers;
            resultBody = await response.body();
            await each.fulfill({ status: response.status, headers: response.headers, body: resultBody });
          }),
        );
        emit('network.beforeRequestSent', requestEvent('r1', `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`, { blocked: true }));
        await waitUntil(() => resultBody !== undefined);
        if (fetchDecodesZstd()) {
          expect(resultBody!.equals(inner)).toBe(true);
          expect(resultHeaders!['content-encoding']).toBeUndefined();
          expect(resultHeaders!['content-length']).toBeUndefined();
        } else {
          expect(resultBody!.equals(compressed)).toBe(true);
          expect(resultHeaders!['content-encoding']).toBe('zstd');
          expect(resultHeaders!['content-length']).toBe(String(compressed.length));
        }
      } finally {
        server.close();
      }
    },
  );

  it('keeps retired intercepts out of route dispatch while a replacement route is installing', async () => {
    let nextAdd = 0;
    const { network, defer, emit, calls } = await setup('chromium', undefined, {
      onSend: (method) => {
        if (method === 'network.removeIntercept') return { error: 'unknown error', message: 'remove failed' };
        if (method === 'network.addIntercept') {
          nextAdd += 1;
          return { result: { intercept: `i${String(nextAdd)}` } };
        }
        return undefined;
      },
    });
    const routes = new RouteTable(network);
    await routes.add(route(network, '**/*', (each) => each.continue()));
    // Removal of i1 fails, so i1 stays retired on the browser.
    await expect(routes.remove(() => true)).rejects.toThrow('remove failed');

    // Start registering a replacement route whose own addIntercept (i2) is still pending.
    const releaseAdd = defer('network.addIntercept');
    const handled: string[] = [];
    const adding = routes.add(
      route(network, '**/*', async (each) => {
        handled.push(each.request.url);
        await each.fulfill({ status: 200, body: 'mocked' });
      }),
    );
    await settle();

    // A request blocked ONLY by retired i1 must be continued, not dispatched to the not-yet-installed route.
    emit('network.beforeRequestSent', requestEvent('r-retired', 'http://app.test/only-retired', { blocked: true, intercepts: ['i1'] }));
    await settle();
    expect(handled).toEqual([]);
    expect(calls('network.continueRequest').map((each) => each.params['request'])).toEqual(['r-retired']);

    // Once i2 finishes installing, a request blocked by both retired i1 and active i2 reaches the new handler.
    releaseAdd();
    await adding;
    emit('network.beforeRequestSent', requestEvent('r-both', 'http://app.test/both', { blocked: true, intercepts: ['i1', 'i2'] }));
    await waitUntil(() => handled.length === 1);
    expect(handled).toEqual(['http://app.test/both']);
  });
});
