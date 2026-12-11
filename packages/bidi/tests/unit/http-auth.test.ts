import { describe, expect, it } from 'vitest';
import { bidi } from '../../src/engine.ts';
import { HttpCredentials, resolveCredentialOptions, type RequestOwner } from '../../src/http-auth.ts';
import { resolveOptions, type BidiOptions } from '../../src/options.ts';
import type { BidiConnection } from '../../src/protocol/connection.ts';

/** A connection that records commands, answers addIntercept with numbered ids, and lets a test emit events. */
function fakeConnection(options: { readonly rejectCdp?: boolean } = {}) {
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const handlers = new Map<string, Set<(params: unknown) => void>>();
  let intercepts = 0;
  const on = (event: string, handler: (params: unknown) => void) => {
    let set = handlers.get(event);
    if (set === undefined) {
      set = new Set();
      handlers.set(event, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  };
  const connection = {
    send: (method: string, params: Record<string, unknown>) => {
      sent.push({ method, params });
      if (options.rejectCdp && method === 'session.subscribe' && Array.isArray(params['events']) && params['events'].some((e) => String(e).startsWith('goog:cdp.'))) {
        return Promise.reject(new Error('invalid argument'));
      }
      return Promise.resolve(method === 'network.addIntercept' ? { intercept: `i${(intercepts += 1)}` } : {});
    },
    on,
    onExtension: on,
  } as unknown as BidiConnection;
  const emit = async (event: string, params: unknown): Promise<void> => {
    for (const handler of Array.from(handlers.get(event) ?? [])) handler(params);
    await Promise.resolve();
  };
  return { sent, connection, emit, handlers };
}

const request = (
  id: string,
  url: string,
  intercepts: string[],
  headers: { name: string; value: { type: 'string'; value: string } }[] = [],
  context = 'tab',
  redirectCount = 0,
  response: { status?: number; headers?: { name: string; value: { type: 'string'; value: string } }[] } | null = { status: 401, headers: [] },
) => ({
  context,
  isBlocked: true,
  intercepts,
  redirectCount,
  request: { request: id, url, headers },
  ...(response === null ? {} : { response }),
});

/** A request's hop as `beforeRequestSent` reports it to a subscriber that holds no intercept for it. */
const sentHop = (id: string, url: string, redirectCount: number) => ({
  context: 'tab',
  isBlocked: false,
  redirectCount,
  request: { request: id, url, headers: [] },
});

/** Resolves `tab` as an owned handle with optional `basicAuth`, any other context as unowned. */
function ownerFor(basicAuth?: { readonly username: string; readonly password: string }) {
  return (event: { readonly context: string | null }): RequestOwner =>
    event.context === 'tab' ? { own: true, basicAuth } : { own: false };
}

describe('credential options', () => {
  it('lowercases header names, allows tabs and Latin-1 values, and keeps only what was given', () => {
    expect(resolveCredentialOptions({ headers: { 'X-Token': 'a\tb', 'X-Cafe': 'café' } })).toEqual({ headers: { 'x-token': 'a\tb', 'x-cafe': 'café' } });
    expect(resolveCredentialOptions({})).toEqual({});
  });

  it.each([
    [{ headers: 'x' }, 'bidi({ headers }) must be an object of header name to value'],
    [{ headers: { 'bad name': 'x' } }, 'bidi({ headers }) has an invalid header name: "bad name"'],
    [{ headers: { 'x-a': 'a\r\nb' } }, 'bidi({ headers }) header "x-a" must not contain a control character'],
    [{ headers: { 'x-preview': '€ token' } }, 'bidi({ headers }) header "x-preview" must hold only Latin-1 characters; encode other text, such as with encodeURIComponent'],
    [{ headers: { 'x-preview': '😀' } }, 'bidi({ headers }) header "x-preview" must hold only Latin-1 characters; encode other text, such as with encodeURIComponent'],
    [{ basicAuth: { username: 'a', password: 'p' } }, "basicAuth belongs on the target's app, not bidi(): app: { url, basicAuth: { username, password } }"],
    [{ headers: {}, credentialOrigins: ['https://a.example/path'] }, 'bidi({ credentialOrigins })[0] must be an origin such as "https://preview.example.com": an http or https URL with no credentials, path, query, or fragment'],
    [{ headers: {}, credentialOrigins: ['https://*.example'] }, 'bidi({ credentialOrigins })[0] must be an exact origin without wildcards: a wildcard matches no request, so list each origin'],
    [{ headers: {}, credentialOrigins: ['https://a.example:0'] }, 'bidi({ credentialOrigins })[0] must name the port requests use: port 0 matches no request'],
    [{ headers: {}, credentialOrigins: ['https://user:s3cr3t@a.example'] }, 'bidi({ credentialOrigins })[0] must not include URL credentials; use app.basicAuth instead'],
  ])('refuses %j', (options, message) => {
    expect(() => resolveOptions(options as BidiOptions)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message }));
  });

  it('never echoes raw credentialOrigins URLs (including userinfo passwords) across validation failures', () => {
    for (const bad of [
      'https://user:s3cr3t@a.example',
      'https://user:s3cr3t@a.example/path',
      'https://user:s3cr3t@*.example',
      'https://user:s3cr3t@a.example:0',
      'http://user:s3cr3t@:bad',
    ]) {
      let caught: unknown;
      try {
        resolveOptions({ headers: {}, credentialOrigins: [bad] });
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'INVALID_CONFIG' });
      expect((caught as Error).message).toContain('bidi({ credentialOrigins })[0]');
      expect((caught as Error).message).not.toContain('s3cr3t');
      expect((caught as Error).message).not.toContain(bad);
    }
  });

  it('requires headers or app.basicAuth for credentialOrigins, and refuses fileApp beside either', () => {
    const withOrigins = bidi({ credentialOrigins: ['https://a.example'] });
    expect(() => withOrigins.validate!({ url: 'http://localhost:3000' }, {})).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: "bidi({ credentialOrigins }) requires bidi({ headers }) or the app's basicAuth: it lists more origins that receive them" }),
    );
    expect(() => withOrigins.validate!({ url: 'http://localhost:3000', basicAuth: { username: 'ada', password: 'synthetic' } }, {})).not.toThrow();

    const withHeaders = bidi({ headers: { 'x-gate': 'open' } });
    expect(() => withHeaders.validate!({ url: 'file:///tmp/index.html' }, { fileApp: true })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/bidi\(\{ headers \}\)/) }),
    );
    expect(() => bidi().validate!({ url: 'file:///tmp/index.html', basicAuth: { username: 'ada', password: 'synthetic' } }, { fileApp: true })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/app\.basicAuth/) }),
    );
  });

  it('needs a runner that reports the app origin when headers or basicAuth are used', async () => {
    expect(() => new HttpCredentials({ headers: { a: 'b' } }, ownerFor()).init(undefined)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    const creds = new HttpCredentials({}, ownerFor());
    expect(() => creds.init(undefined)).not.toThrow();
    const { connection } = fakeConnection();
    await expect(creds.enableBasicAuth(connection)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  });
});

describe('HttpCredentials', () => {
  it('scopes the headers to the app origin and credentialOrigins', () => {
    const credentials = new HttpCredentials({ headers: { 'x-gate': 'open' }, credentialOrigins: ['https://api.example.com/'] }, ownerFor());
    credentials.init('http://127.0.0.1:3000');
    expect(credentials.configuredHeadersFor('http://127.0.0.1:3000/a')).toEqual({ 'x-gate': 'open' });
    expect(credentials.configuredHeadersFor('https://api.example.com:443/x')).toEqual({ 'x-gate': 'open' });
    expect(credentials.configuredHeadersFor('http://localhost:3000/a')).toBeUndefined();
    expect(credentials.configuredHeadersFor('https://api.example.com:8443/x')).toBeUndefined();
  });

  it('installs nothing without headers or basicAuth on Chromium', async () => {
    const { sent, connection } = fakeConnection();
    const credentials = new HttpCredentials({}, ownerFor());
    credentials.init('http://127.0.0.1:3000');
    await credentials.attach(connection);
    expect(sent).toEqual([]);
  });

  it('adds the headers to a request only its own intercept holds, replacing one of the same name', async () => {
    const { sent, connection, emit } = fakeConnection();
    const credentials = new HttpCredentials(resolveCredentialOptions({ headers: { 'X-Gate': 'open' }, credentialOrigins: ['https://api.example.com'] }), ownerFor());
    credentials.init('http://127.0.0.1:3000');
    await credentials.attach(connection);
    expect(sent.filter(({ method }) => method === 'network.addIntercept').map(({ params }) => params)).toEqual([
      {
        phases: ['beforeRequestSent'],
        urlPatterns: [
          { type: 'pattern', protocol: 'http', hostname: '127.0.0.1', port: '3000' },
          { type: 'pattern', protocol: 'https', hostname: 'api.example.com' },
        ],
      },
    ]);
    sent.length = 0;
    await emit(
      'network.beforeRequestSent',
      request('r1', 'http://127.0.0.1:3000/', ['i1'], [
        { name: 'X-GATE', value: { type: 'string', value: 'page' } },
        { name: 'cookie', value: { type: 'string', value: 'a=1' } },
      ]),
    );
    // A default-port pattern matches every port; the handler sends nothing extra to another one.
    await emit('network.beforeRequestSent', request('r2', 'https://api.example.com:8443/', ['i1']));
    // A handle's route holds this one too: its handler continues it.
    await emit('network.beforeRequestSent', request('r3', 'http://127.0.0.1:3000/', ['i1', 'route']));
    expect(sent).toEqual([
      {
        method: 'network.continueRequest',
        params: {
          request: 'r1',
          headers: [
            { name: 'cookie', value: { type: 'string', value: 'a=1' } },
            { name: 'x-gate', value: { type: 'string', value: 'open' } },
          ],
        },
      },
      { method: 'network.continueRequest', params: { request: 'r2' } },
    ]);
  });

  it("sends neither headers nor credentials for a request of a tab that is not an open handle's", async () => {
    const { sent, connection, emit } = fakeConnection();
    const credentials = new HttpCredentials({ headers: { 'x-gate': 'open' } }, ownerFor({ username: 'preview', password: 'pw' }));
    credentials.init('http://127.0.0.1:3000');
    await credentials.attach(connection);
    await credentials.enableBasicAuth(connection);
    sent.length = 0;
    await emit('network.beforeRequestSent', request('r1', 'http://127.0.0.1:3000/', ['i1'], [], 'users-tab'));
    await emit('network.authRequired', request('r2', 'http://127.0.0.1:3000/private', ['i2'], [], 'users-tab'));
    expect(sent.map(({ params }) => params)).toEqual([{ request: 'r1' }, { request: 'r2', action: 'default' }]);
  });

  it('answers a challenge from a credential origin once, with the handle basicAuth, and refuses the second', async () => {
    const { sent, connection, emit } = fakeConnection();
    let currentAuth: { username: string; password: string } | undefined = { username: 'preview', password: 'pw' };
    const credentials = new HttpCredentials({}, (event) => (event.context === 'tab' ? { own: true, basicAuth: currentAuth } : { own: false }));
    credentials.init('http://127.0.0.1:3000');
    await credentials.attach(connection);
    await credentials.enableBasicAuth(connection);
    sent.length = 0;
    await emit('network.authRequired', request('r1', 'http://127.0.0.1:3000/private', ['i1']));
    await emit('network.authRequired', request('r1', 'http://127.0.0.1:3000/private', ['i1']));
    await emit('network.authRequired', request('r2', 'http://127.0.0.1:4000/private', ['i1']));
    currentAuth = undefined;
    await emit('network.authRequired', request('r3', 'http://127.0.0.1:3000/private', ['i1']));
    expect(sent.map(({ params }) => params)).toEqual([
      { request: 'r1', action: 'provideCredentials', credentials: { type: 'password', username: 'preview', password: 'pw' } },
      { request: 'r1', action: 'cancel' },
      { request: 'r2', action: 'default' },
      { request: 'r3', action: 'default' },
    ]);
  });

  it('gives route.fetch() the basic-auth credentials for an origin in scope, unless the request carries its own', () => {
    const credentials = new HttpCredentials({ headers: { 'x-gate': 'open' } }, ownerFor());
    credentials.init('http://127.0.0.1:3000');
    expect(credentials.fetchHeadersFor('http://127.0.0.1:3000/private', {})).toEqual({ 'x-gate': 'open' });
    const basicAuth = { username: 'preview', password: 'pw' };
    expect(credentials.fetchHeadersFor('http://127.0.0.1:3000/private', { accept: '*/*' }, basicAuth)).toEqual({
      'x-gate': 'open',
      authorization: 'Basic cHJldmlldzpwdw==',
    });
    expect(credentials.fetchHeadersFor('http://127.0.0.1:3000/private', { authorization: 'Bearer page' }, basicAuth)).toEqual({ 'x-gate': 'open' });
    expect(credentials.fetchHeadersFor('http://127.0.0.1:4000/private', {}, basicAuth)).toBeUndefined();
  });

  it('answers the challenge of each hop of a redirect once, by the hop the request sent last', async () => {
    const { sent, connection, emit } = fakeConnection();
    const credentials = new HttpCredentials({ credentialOrigins: ['http://api.test:4000'] }, ownerFor({ username: 'preview', password: 'pw' }));
    credentials.init('http://127.0.0.1:3000');
    await credentials.attach(connection);
    await credentials.enableBasicAuth(connection);
    sent.length = 0;
    const provided = { action: 'provideCredentials', credentials: { type: 'password', username: 'preview', password: 'pw' } };
    // Chromium: each hop's challenge names that hop.
    await emit('network.beforeRequestSent', sentHop('r1', 'http://127.0.0.1:3000/a', 0));
    await emit('network.authRequired', request('r1', 'http://127.0.0.1:3000/a', ['i1']));
    await emit('network.beforeRequestSent', sentHop('r1', 'http://api.test:4000/b', 1));
    await emit('network.authRequired', request('r1', 'http://api.test:4000/b', ['i1'], [], 'tab', 1));
    await emit('network.authRequired', request('r1', 'http://api.test:4000/b', ['i1'], [], 'tab', 1));
    // Firefox: a later hop's challenge names the first hop; the hop sent last says where it went.
    await emit('network.beforeRequestSent', sentHop('r2', 'http://127.0.0.1:3000/r', 0));
    await emit('network.beforeRequestSent', sentHop('r2', 'http://elsewhere.test/private', 1));
    await emit('network.authRequired', request('r2', 'http://127.0.0.1:3000/r', ['i1']));
    await emit('network.beforeRequestSent', sentHop('r3', 'http://127.0.0.1:3000/a', 0));
    await emit('network.authRequired', request('r3', 'http://127.0.0.1:3000/a', ['i1']));
    await emit('network.beforeRequestSent', sentHop('r3', 'http://api.test:4000/b', 1));
    await emit('network.authRequired', request('r3', 'http://127.0.0.1:3000/a', ['i1']));
    expect(sent.filter(({ method }) => method === 'network.continueWithAuth').map(({ params }) => params)).toEqual([
      { request: 'r1', ...provided },
      { request: 'r1', ...provided },
      { request: 'r1', action: 'cancel' },
      { request: 'r2', action: 'default' },
      { request: 'r3', ...provided },
      { request: 'r3', ...provided },
    ]);
  });

  it('on Firefox, holds every challenge and refuses one it does not answer', async () => {
    const { sent, connection, emit } = fakeConnection();
    const credentials = new HttpCredentials({}, ownerFor(), true);
    credentials.init('http://127.0.0.1:3000');
    await credentials.attach(connection);
    expect(sent.filter(({ method }) => method === 'network.addIntercept').map(({ params }) => params)).toEqual([{ phases: ['authRequired'] }]);
    sent.length = 0;
    await emit('network.authRequired', request('r1', 'http://127.0.0.1:3000/private', ['i1']));
    expect(sent.map(({ params }) => params)).toEqual([{ request: 'r1', action: 'cancel' }]);

    const scoped = fakeConnection();
    const withAuth = new HttpCredentials({}, ownerFor({ username: 'preview', password: 'pw' }), true);
    withAuth.init('http://127.0.0.1:3000');
    await withAuth.attach(scoped.connection);
    expect(scoped.sent.filter(({ method }) => method === 'network.addIntercept').map(({ params }) => params)).toEqual([{ phases: ['authRequired'] }]);
    scoped.sent.length = 0;
    await scoped.emit('network.authRequired', request('r2', 'http://127.0.0.1:3000/private', ['i1']));
    await scoped.emit('network.authRequired', request('r3', 'http://127.0.0.1:4000/private', ['i1']));
    await scoped.emit('network.authRequired', request('r4', 'http://127.0.0.1:3000/private', ['i1'], [], 'users-tab'));
    expect(scoped.sent.map(({ params }) => params)).toEqual([
      { request: 'r2', action: 'provideCredentials', credentials: { type: 'password', username: 'preview', password: 'pw' } },
      { request: 'r3', action: 'cancel' },
      { request: 'r4', action: 'cancel' },
    ]);
  });

  it('fails closed on proxy 407 and ambiguous authRequired challenges, and uses CDP source on Chromium', async () => {
    for (const refusesUnanswered of [false, true]) {
      const { sent, connection, emit } = fakeConnection({ rejectCdp: true });
      const credentials = new HttpCredentials({}, ownerFor({ username: 'preview', password: 'pw' }), refusesUnanswered);
      credentials.init('http://127.0.0.1:3000');
      await credentials.attach(connection);
      await credentials.enableBasicAuth(connection);
      sent.length = 0;

      // Proxy 407 challenge for an allowed app URL must never receive app.basicAuth.
      await emit('network.authRequired', request('r-proxy', 'http://127.0.0.1:3000/private', ['i1'], [], 'tab', 0, { status: 407, headers: [{ name: 'Proxy-Authenticate', value: { type: 'string', value: 'Basic realm="proxy"' } }] }));
      // Ambiguous challenge status without CDP auth source must fail closed immediately.
      await emit('network.authRequired', request('r-ambiguous', 'http://127.0.0.1:3000/private', ['i1'], [], 'tab', 0, { status: -1, headers: [] }));
      await emit('network.authRequired', request('r-missing', 'http://127.0.0.1:3000/private', ['i1'], [], 'tab', 0, null));
      // Even a 401 carrying Proxy-Authenticate fails closed.
      await emit('network.authRequired', request('r-mixed', 'http://127.0.0.1:3000/private', ['i1'], [], 'tab', 0, { status: 401, headers: [{ name: 'Proxy-Authenticate', value: { type: 'string', value: 'Basic realm="proxy"' } }] }));

      const expectedAction = refusesUnanswered ? 'cancel' : 'default';
      expect(sent.map(({ params }) => params)).toEqual([
        { request: 'r-proxy', action: expectedAction },
        { request: 'r-ambiguous', action: expectedAction },
        { request: 'r-missing', action: expectedAction },
        { request: 'r-mixed', action: expectedAction },
      ]);
    }

    // Chromium path: status -1 resolved via goog:cdp.Fetch.authRequired source ('Server' vs 'Proxy').
    const { sent, connection, emit } = fakeConnection();
    const credentials = new HttpCredentials({}, ownerFor({ username: 'preview', password: 'pw' }));
    credentials.init('http://127.0.0.1:3000');
    await credentials.attach(connection);
    await credentials.enableBasicAuth(connection);
    sent.length = 0;

    await emit('goog:cdp.Fetch.requestPaused', { event: 'Fetch.requestPaused', params: { requestId: 'fetch-1', networkId: 'r-server' } });
    await emit('network.authRequired', request('r-server', 'http://127.0.0.1:3000/private', ['i1'], [], 'tab', 0, { status: -1, headers: [] }));
    expect(sent).toEqual([]);
    await emit('goog:cdp.Fetch.authRequired', { event: 'Fetch.authRequired', params: { requestId: 'fetch-1', authChallenge: { source: 'Server', origin: 'http://127.0.0.1:3000' } } });

    await emit('goog:cdp.Fetch.requestPaused', { event: 'Fetch.requestPaused', params: { requestId: 'fetch-2', networkId: 'r-proxy-cdp' } });
    await emit('network.authRequired', request('r-proxy-cdp', 'http://127.0.0.1:3000/private', ['i1'], [], 'tab', 0, { status: -1, headers: [] }));
    await emit('goog:cdp.Fetch.authRequired', { event: 'Fetch.authRequired', params: { requestId: 'fetch-2', authChallenge: { source: 'Proxy', origin: 'http://proxy.internal:8080' } } });

    expect(sent.map(({ params }) => params)).toEqual([
      { request: 'r-server', action: 'provideCredentials', credentials: { type: 'password', username: 'preview', password: 'pw' } },
      { request: 'r-proxy-cdp', action: 'default' },
    ]);
  });

  it('clears hop bookkeeping on terminal 304 responses and browsingContext.contextDestroyed without clearing active redirects', async () => {
    const { sent, connection, emit } = fakeConnection({ rejectCdp: true });
    const credentials = new HttpCredentials(
      {},
      (event) => (event.context === 'tab' || event.context === 'child-frame' || event.context === 'other-tab' ? { own: true, basicAuth: { username: 'preview', password: 'pw' } } : { own: false }),
      true,
    );
    credentials.init('http://127.0.0.1:3000');
    await credentials.attach(connection);
    sent.length = 0;

    // Record out-of-scope redirect hops (redirectCount 1) for both requests.
    await emit('network.beforeRequestSent', sentHop('r-304', 'http://elsewhere.test/cached', 1));
    await emit('network.beforeRequestSent', sentHop('r-302', 'http://elsewhere.test/redirect', 1));

    // Terminal 304 clears the stored hop; 302 keeps it alive for the redirect chain.
    await emit('network.responseCompleted', { request: { request: 'r-304' }, response: { status: 304 } });
    await emit('network.responseCompleted', { request: { request: 'r-302' }, response: { status: 302 } });

    await emit('network.authRequired', request('r-304', 'http://127.0.0.1:3000/cached', ['i1']));
    await emit('network.authRequired', request('r-302', 'http://127.0.0.1:3000/redirect', ['i1']));
    expect(sent.map(({ params }) => params)).toEqual([
      { request: 'r-304', action: 'provideCredentials', credentials: { type: 'password', username: 'preview', password: 'pw' } },
      { request: 'r-302', action: 'cancel' },
    ]);
    sent.length = 0;

    // Destroying a browsing context clears its requests (and nested child frames) while preserving other tabs.
    await emit('network.beforeRequestSent', { context: 'child-frame', isBlocked: false, redirectCount: 1, request: { request: 'r-child', url: 'http://elsewhere.test/f', headers: [] } });
    await emit('network.beforeRequestSent', { context: 'other-tab', isBlocked: false, redirectCount: 1, request: { request: 'r-other', url: 'http://elsewhere.test/o', headers: [] } });
    await emit('browsingContext.contextDestroyed', { context: 'tab', children: [{ context: 'child-frame', children: [] }] });

    await emit('network.authRequired', request('r-302', 'http://127.0.0.1:3000/redirect', ['i1']));
    await emit('network.authRequired', request('r-child', 'http://127.0.0.1:3000/f', ['i1'], [], 'child-frame'));
    await emit('network.authRequired', request('r-other', 'http://127.0.0.1:3000/o', ['i1'], [], 'other-tab'));
    expect(sent.map(({ params }) => params)).toEqual([
      { request: 'r-302', action: 'provideCredentials', credentials: { type: 'password', username: 'preview', password: 'pw' } },
      { request: 'r-child', action: 'provideCredentials', credentials: { type: 'password', username: 'preview', password: 'pw' } },
      { request: 'r-other', action: 'cancel' },
    ]);
  });
});
