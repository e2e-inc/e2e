/**
 * HTTP on each pinned browser, through the surface as a test drives it:
 * configured headers with the cache and service workers out of their way,
 * routes that see every request, basic auth across a redirect, and a `401`
 * page the engine has no credentials for. What these check is decided by
 * the browser, which a fake connection cannot answer for.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import type { EngineAttemptContext, EngineFixtureContext, OperationContext } from '@e2e-dev/core/engine';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { gotoNetworkIdle, networkMembers } from '../../src/network-fixture.ts';
import { resolveOptions, type BidiOptions } from '../../src/options.ts';
import { toRoutePattern } from '../../src/route-pattern.ts';
import { RouteTable, storedRoute } from '../../src/routes.ts';
import type { WebRoute } from '../../src/fixtures.ts';
import { BidiSurface } from '../../src/surface.ts';

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

let server: Server;
let origin: string;
/** What the server answers, by path; a test sets its own. */
const paths = new Map<string, Handler>();
/** The requests the server took, as `path x-gate authorization` lines. */
const hits: string[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://x').pathname;
    hits.push(`${path} ${request.headers['x-gate'] ?? '-'} ${request.headers.authorization ?? '-'}`);
    const handler = paths.get(path);
    if (handler !== undefined) {
      handler(request, response);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><title>home</title><p>home</p>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
});

afterEach(() => {
  paths.clear();
  hits.length = 0;
});

const signal = new AbortController().signal;
const operation = (): OperationContext => ({ signal, timeoutMs: 15_000, runId: 'run', attemptId: 'a', origin: 'test' });
const attempt: EngineAttemptContext = {
  attemptId: 'a',
  artifactsDir: process.cwd(),
  resolveSecret: () => Promise.reject(new Error('no secrets here')),
  signal,
  appLog: () => undefined,
  navigation: () => undefined,
  environment: () => undefined,
};
const cleanup = { signal, timeoutMs: 5_000 };
/** The `Authorization` value of the credentials the basic-auth tests configure. */
const PREVIEW_CREDENTIALS = `Basic ${Buffer.from('preview:pw').toString('base64')}`;

/** A page behind basic auth: `401` without the preview credentials, else `ok`, or a redirect to `location`. */
function protectedPage(location?: () => string): Handler {
  return (request, response) => {
    if (request.headers.authorization !== PREVIEW_CREDENTIALS) {
      response.writeHead(401, { 'www-authenticate': 'Basic realm="preview"', 'content-type': 'text/html' });
      response.end('<p>unauthorized</p>');
    } else if (location !== undefined) {
      response.writeHead(302, { location: location() });
      response.end();
    } else {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<p>ok</p>');
    }
  };
}

/** The server's origin under another host name, `localhost`: another origin to the browser. */
const otherOrigin = (): string => origin.replace('127.0.0.1', 'localhost');

/** A counter's response the browser may keep for an hour: `count <n>`. */
function cacheable(): Handler {
  let count = 0;
  return (_request, response) => {
    count += 1;
    response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'public, max-age=3600' });
    response.end(`count ${count}`);
  };
}

/** Runs `expression` in the shown tab's page and answers its value as JSON text. */
async function inPage(surface: BidiSurface, expression: string): Promise<unknown> {
  const answer = await surface.liveConnection().send('script.evaluate', { expression: `(async () => JSON.stringify(await (${expression})))()`, target: { context: surface.shownTab().context }, awaitPromise: true, resultOwnership: 'none' });
  if (answer.type !== 'success' || answer.result.type !== 'string') throw new Error(`the page call failed: ${JSON.stringify(answer)}`);
  return JSON.parse(answer.result.value) as unknown;
}

/** Adds a route for every URL that runs `handler`, as `browser.route('**', handler)` does. */
async function route(surface: BidiSurface, handler: (route: WebRoute) => Promise<void>): Promise<RouteTable> {
  const table = new RouteTable(surface.network);
  await table.add(
    storedRoute(toRoutePattern('browser.route', '**/*'), () => true, handler, {
      network: surface.network,
      browserName: () => surface.identity().name,
      projectRoot: () => process.cwd(),
      resolveUrl: (url) => new URL(url, origin).href,
      actionTimeout: () => 15_000,
    }),
  );
  return table;
}

describe.each(['chromium', 'firefox'] as const)('%s', (browser) => {
  const surfaces: BidiSurface[] = [];

  /** A surface on `browser` with `options`, for the app at the server's origin, in a running attempt. */
  async function started(options: BidiOptions = {}): Promise<BidiSurface> {
    const surface = new BidiSurface(resolveOptions({ browser, ...options }));
    surfaces.push(surface);
    await surface.init({ runId: 'run', targetName: browser, projectRoot: process.cwd(), app: { origin }, env: process.env, headed: false, workerSlot: 0, signal, log: () => undefined });
    await surface.startAttempt(attempt);
    return surface;
  }

  afterEach(async () => {
    for (const surface of surfaces.splice(0)) await surface.dispose(cleanup);
  }, 60_000);

  it('sends every request to the network under configured headers, and blocks service workers', async () => {
    paths.set('/cached', cacheable());
    paths.set('/sw.js', (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/javascript' });
      response.end('');
    });
    const surface = await started({ headers: { 'x-gate': 'open' } });
    await surface.open(`${origin}/`, operation());
    expect(await inPage(surface, `fetch('/cached').then((r) => r.text())`)).toBe('count 1');
    expect(await inPage(surface, `fetch('/cached').then((r) => r.text())`)).toBe('count 2');
    expect(hits.filter((hit) => hit.startsWith('/cached '))).toEqual(['/cached open -', '/cached open -']);
    expect(await inPage(surface, `navigator.serviceWorker.register('/sw.js').then((registration) => registration === undefined ? 'blocked' : 'registered')`)).toBe('blocked');
  });

  it('runs the routes on every request, not a response the cache kept, and uses the cache again once they are gone', async () => {
    paths.set('/cached', cacheable());
    const surface = await started();
    await surface.open(`${origin}/`, operation());
    const routed: string[] = [];
    const table = await route(surface, async (each) => {
      routed.push(new URL(each.request.url).pathname);
      await each.continue();
    });
    expect(await inPage(surface, `fetch('/cached').then((r) => r.text())`)).toBe('count 1');
    expect(await inPage(surface, `fetch('/cached').then((r) => r.text())`)).toBe('count 2');
    expect(routed).toEqual(['/cached', '/cached']);
    await table.remove(() => true);
    expect(await inPage(surface, `fetch('/cached').then((r) => r.text())`)).toBe('count 2');
    expect(hits.filter((hit) => hit.startsWith('/cached '))).toHaveLength(2);
  });

  it('answers the basic-auth challenge of each hop of a redirect in scope', async () => {
    paths.set('/a', protectedPage(() => `${otherOrigin()}/b`));
    paths.set('/b', protectedPage());
    const surface = await started({ basicAuth: { username: 'preview', password: 'pw' }, credentialOrigins: [otherOrigin()] });
    await surface.open(`${origin}/a`, operation());
    expect(await inPage(surface, 'document.body.innerText')).toBe('ok');
    expect(await inPage(surface, 'location.href')).toBe(`${otherOrigin()}/b`);
  });

  it('shows the 401 page of a challenge it has no credentials for', async () => {
    paths.set('/private', protectedPage());
    const surface = await started();
    await surface.open(`${origin}/private`, operation());
    expect(await inPage(surface, 'document.body.innerText')).toBe('unauthorized');
  });

  it('shows the 401 page of a redirect out of scope, without sending the credentials there', async () => {
    // The first hop challenges, so the credentials are in hand when the redirect leaves the scope.
    paths.set('/r', protectedPage(() => `${otherOrigin()}/private`));
    paths.set('/private', protectedPage());
    const surface = await started({ basicAuth: { username: 'preview', password: 'pw' } });
    await surface.open(`${origin}/r`, operation());
    expect(await inPage(surface, 'document.body.innerText')).toBe('unauthorized');
    expect(hits.filter((hit) => hit.startsWith('/r '))).toContainEqual(expect.stringContaining(PREVIEW_CREDENTIALS));
    expect(hits.filter((hit) => hit.startsWith('/private '))).not.toContainEqual(expect.stringContaining(PREVIEW_CREDENTIALS));
  });

  it('fulfills a route with the response route.fetch() read from a server that compresses it', async () => {
    paths.set('/zipped', (_request, response) => {
      const body = gzipSync('<!doctype html><p>unzipped</p>');
      // The server compresses whatever the request accepts, as some do.
      response.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip', 'content-length': String(body.length) });
      response.end(body);
    });
    const surface = await started();
    const fetched: Record<string, string>[] = [];
    await route(surface, async (each) => {
      if (!each.request.url.endsWith('/zipped')) return await each.continue();
      const response = await each.fetch();
      fetched.push({ ...response.headers });
      await each.fulfill({ status: response.status, headers: response.headers, body: await response.body() });
    });
    await surface.open(`${origin}/zipped`, operation());
    expect(await inPage(surface, 'document.body.innerText')).toBe('unzipped');
    expect(fetched).toEqual([expect.not.objectContaining({ 'content-encoding': expect.anything() })]);
    expect(fetched[0]).not.toHaveProperty('content-length');
  });

  it("sends the request's Accept-Encoding through route.fetch(), and keeps a coding Node cannot decode as the server sent it", async () => {
    const accepted: string[] = [];
    paths.set('/negotiated', (request, response) => {
      const encodings = request.headers['accept-encoding'] ?? '';
      accepted.push(encodings);
      if (!encodings.includes('gzip')) {
        response.writeHead(406, { 'content-type': 'text/plain' });
        response.end('not acceptable');
        return;
      }
      const body = gzipSync('<!doctype html><p>negotiated</p>');
      response.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip', 'content-length': String(body.length) });
      response.end(body);
    });
    const opaque = Buffer.from([0, 1, 2, 3, 255]);
    paths.set('/opaque', (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-encoding': 'x-opaque', 'content-length': String(opaque.length) });
      response.end(opaque);
    });
    const surface = await started({ headers: { 'Accept-Encoding': 'gzip, identity;q=0' } });
    const fetched = new Map<string, { status: number; headers: Record<string, string>; body: Buffer }>();
    await route(surface, async (each) => {
      const path = new URL(each.request.url).pathname;
      if (path !== '/negotiated' && path !== '/opaque') return await each.continue();
      const response = await each.fetch();
      const body = await response.body();
      fetched.set(path, { status: response.status, headers: { ...response.headers }, body });
      if (path === '/opaque') return await each.fulfill({ status: 200, contentType: 'text/plain', body: 'opaque read' });
      await each.fulfill({ status: response.status, headers: response.headers, body });
    });
    await surface.open(`${origin}/negotiated`, operation());
    expect(await inPage(surface, 'document.body.innerText')).toBe('negotiated');
    expect(fetched.get('/negotiated')?.status).toBe(200);
    expect(accepted).toEqual(['gzip, identity;q=0']);
    expect(await inPage(surface, `fetch('/opaque').then((r) => r.text())`)).toBe('opaque read');
    expect(fetched.get('/opaque')).toEqual({ status: 200, headers: expect.objectContaining({ 'content-encoding': 'x-opaque', 'content-length': '5' }), body: opaque });
  });

  it('hears a request and its response from a background screen in waitForRequest and waitForResponse', async () => {
    const surface = await started();
    await surface.open(`${origin}/`, operation());
    const screen = await surface.openScreen(operation());
    const context = { app: { resolveUrl: (url: string) => new URL(url, origin).href }, operation: (timeoutMs?: number) => ({ ...operation(), timeoutMs: timeoutMs ?? 15_000 }) } as unknown as EngineFixtureContext;
    const { members } = networkMembers({ network: surface.network, browserName: () => browser, projectRoot: () => process.cwd(), failOnDialog: () => undefined }, context);
    const request = members.waitForRequest('**/checkout', { timeout: 5_000 });
    const response = members.waitForResponse('**/checkout', { timeout: 5_000 });
    await surface.navigate(`${origin}/checkout`, 'complete', { ...operation(), screen: screen.id }, 'browser.goto');
    expect(surface.shownTab()).not.toBe(surface.tabFor({ screen: screen.id }));
    expect((await request).url).toBe(`${origin}/checkout`);
    expect((await response).status).toBe(200);
  });

  it("waits for the document's open request after a networkidle navigation to a fragment", async () => {
    let answered = 0;
    paths.set('/slow', (_request, response) => {
      setTimeout(() => {
        answered = Date.now();
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('late');
      }, 1_500);
    });
    const surface = await started();
    await surface.open(`${origin}/`, operation());
    await inPage(surface, `(window.slow = fetch('/slow').then((r) => r.text()), 'started')`);
    // The request must have started before the navigation does, as the page's own load would have started it.
    await expect.poll(() => hits.some((hit) => hit.startsWith('/slow ')), { message: 'the server never received /slow', timeout: 5_000 }).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await gotoNetworkIdle(surface, `${origin}/#panel`, operation(), 'browser.goto');
    expect(answered).toBeGreaterThan(0);
    expect(Date.now() - answered).toBeGreaterThanOrEqual(450);
    expect(await inPage(surface, 'window.slow')).toBe('late');
  });

  it('returns at once from a networkidle navigation to a fragment of a page that was already idle', async () => {
    const surface = await started();
    await surface.open(`${origin}/`, operation());
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const begun = Date.now();
    await gotoNetworkIdle(surface, `${origin}/#foo`, { signal, timeoutMs: 300, runId: 'run', attemptId: 'a', origin: 'test' }, 'browser.goto');
    expect(Date.now() - begun).toBeLessThan(300);
  });

  it('sends a multipart upload with a binary file to the server as the page sent it, through route.fetch()', async () => {
    const uploads: Buffer[] = [];
    paths.set('/upload', (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        uploads.push(Buffer.concat(chunks));
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('stored');
      });
    });
    const surface = await started();
    await surface.open(`${origin}/`, operation());
    // A fixed boundary would need a hand-built body: the browser picks a new one each time, so each body is compared with its own.
    const upload = `(() => { const form = new FormData(); form.append('file', new Blob([new Uint8Array([0, 255, 16, 128])]), 'bytes.bin'); return fetch('/upload', { method: 'POST', body: form }).then((r) => r.text()); })()`;
    expect(await inPage(surface, upload)).toBe('stored');
    const posted: (string | undefined)[] = [];
    await route(surface, async (each) => {
      posted.push(each.request.postData);
      const response = await each.fetch();
      await each.fulfill({ status: response.status, headers: response.headers, body: await response.body() });
    });
    expect(await inPage(surface, upload)).toBe('stored');
    expect(posted).toEqual([expect.stringMatching(/^-{2,}[\w-]+\r\nContent-Disposition: form-data; name="file"/)]);
    const [direct, routed] = uploads.map((body) => body.toString('latin1').replace(/-{2,}[\w-]+/g, '--boundary'));
    expect(routed).toBe(direct);
    expect(routed).toContain('\u0000ÿ\u0010\u0080');
  });

  it('sends a multipart form navigation with a file to the server as the page sent it, through route.fetch(), or fails before sending', async () => {
    const uploads: Buffer[] = [];
    paths.set('/form', (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><form method="post" action="/upload" enctype="multipart/form-data"><input type="file" name="file"><input name="order" value="42"></form>');
    });
    paths.set('/upload', (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        uploads.push(Buffer.concat(chunks));
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end('<!doctype html><title>stored</title><p>stored</p>');
      });
    });
    const submit = `(() => { const form = document.querySelector('form'); const files = new DataTransfer(); files.items.add(new File([new Uint8Array([0, 255, 16, 128])], 'bytes.bin')); form.elements.file.files = files.files; form.submit(); return true; })()`;
    const surface = await started();
    const fetched: (string | undefined)[] = [];
    await route(surface, async (each) => {
      if (each.request.method !== 'POST') {
        await each.continue();
        return;
      }
      try {
        const response = await each.fetch();
        fetched.push('fetched');
        await each.fulfill({ status: response.status, headers: response.headers, body: await response.body() });
      } catch (cause) {
        fetched.push(cause instanceof Error ? cause.message : String(cause));
        await each.abort();
      }
    });
    await surface.open(`${origin}/form`, operation());
    await inPage(surface, submit);
    await expect.poll(() => fetched.length, { timeout: 10_000 }).toBe(1);
    if (fetched[0] === 'fetched') {
      expect(uploads).toHaveLength(1);
      const sent = uploads[0]!.toString('latin1');
      expect(sent).toContain('name="order"\r\n\r\n42\r\n');
      expect(sent).toContain('filename="bytes.bin"');
      expect(sent).toContain('\u0000ÿ\u0010\u0080');
    } else {
      expect(fetched[0]).toMatch(/route\.fetch: .*request body/);
      expect(uploads).toEqual([]);
    }
  });
});
