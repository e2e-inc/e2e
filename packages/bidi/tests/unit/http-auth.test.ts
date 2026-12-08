import { describe, expect, it } from 'vitest';
import { HttpCredentials, resolveCredentialOptions } from '../../src/http-auth.ts';
import { resolveOptions, type BidiOptions } from '../../src/options.ts';
import type { BidiConnection } from '../../src/protocol/connection.ts';

/** A connection that records commands, answers addIntercept with numbered ids, and lets a test emit events. */
function fakeConnection() {
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const handlers = new Map<string, (params: unknown) => void>();
  let intercepts = 0;
  const connection = {
    send: (method: string, params: Record<string, unknown>) => {
      sent.push({ method, params });
      return Promise.resolve(method === 'network.addIntercept' ? { intercept: `i${(intercepts += 1)}` } : {});
    },
    on: (event: string, handler: (params: unknown) => void) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
  } as unknown as BidiConnection;
  const emit = async (event: string, params: unknown): Promise<void> => {
    handlers.get(event)?.(params);
    await Promise.resolve();
  };
  return { sent, connection, emit, handlers };
}

const request = (id: string, url: string, intercepts: string[], headers: { name: string; value: { type: 'string'; value: string } }[] = [], context = 'tab', redirectCount = 0) => ({
  context,
  isBlocked: true,
  intercepts,
  redirectCount,
  request: { request: id, url, headers },
});

/** A request's hop as `beforeRequestSent` reports it to a subscriber that holds no intercept for it. */
const sentHop = (id: string, url: string, redirectCount: number) => ({ context: 'tab', isBlocked: false, redirectCount, request: { request: id, url, headers: [] } });

/** The attempt's requests in these tests: those of the context `tab`. */
const attemptTab = (event: { readonly context: string | null }): boolean => event.context === 'tab';

describe('credential options', () => {
  it('lowercases header names and keeps only what was given', () => {
    expect(resolveCredentialOptions({ headers: { 'X-Token': 'a' } })).toEqual({ headers: { 'x-token': 'a' } });
    expect(resolveCredentialOptions({})).toEqual({});
  });

  it.each([
    [{ headers: 'x' }, 'bidi({ headers }) must be an object of header name to value'],
    [{ headers: { 'bad name': 'x' } }, 'bidi({ headers }) has an invalid header name: "bad name"'],
    [{ headers: { 'x-a': 'a\r\nb' } }, 'bidi({ headers }) header "x-a" must not contain a control character'],
    [{ headers: { 'User-Agent': 'x' }, userAgent: 'y' }, 'bidi({ userAgent }) and a user-agent header in bidi({ headers }) conflict; set userAgent only'],
    [{ headers: { 'accept-language': 'x' }, locale: 'de-DE' }, 'bidi({ locale }) and an accept-language header in bidi({ headers }) conflict; set locale only'],
    [{ basicAuth: { username: 'a:b', password: 'p' } }, 'bidi({ basicAuth }) username must not contain ":"'],
    [{ basicAuth: { username: 'a', password: 1 } }, 'bidi({ basicAuth }) requires a password string or secrets.get(name)'],
    [{ credentialOrigins: ['https://a.example'] }, 'bidi({ credentialOrigins }) requires headers or basicAuth: it lists more origins that receive them'],
    [{ headers: {}, credentialOrigins: ['https://a.example/path'] }, 'bidi({ credentialOrigins })[0] must be an origin such as "https://preview.example.com": an http or https URL with no path, query, or fragment, got "https://a.example/path"'],
    [{ headers: {}, credentialOrigins: ['https://*.example'] }, 'bidi({ credentialOrigins })[0] must be an exact origin, got "https://*.example": a wildcard matches no request, so list each origin'],
  ])('refuses %j', (options, message) => {
    expect(() => resolveOptions(options as BidiOptions)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message }));
  });

  it('needs a runner that reports the app origin', () => {
    expect(() => new HttpCredentials({ headers: { a: 'b' } }, attemptTab).init(undefined)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => new HttpCredentials({}, attemptTab).init(undefined)).not.toThrow();
  });
});

describe('HttpCredentials', () => {
  it('scopes the headers to the app origin and credentialOrigins', () => {
    const credentials = new HttpCredentials({ headers: { 'x-gate': 'open' }, credentialOrigins: ['https://api.example.com/'] }, attemptTab);
    credentials.init('http://127.0.0.1:3000');
    expect(credentials.configuredHeadersFor('http://127.0.0.1:3000/a')).toEqual({ 'x-gate': 'open' });
    expect(credentials.configuredHeadersFor('https://api.example.com:443/x')).toEqual({ 'x-gate': 'open' });
    expect(credentials.configuredHeadersFor('http://localhost:3000/a')).toBeUndefined();
    expect(credentials.configuredHeadersFor('https://api.example.com:8443/x')).toBeUndefined();
  });

  it('installs nothing without headers or basicAuth', async () => {
    const { sent, connection } = fakeConnection();
    const credentials = new HttpCredentials({}, attemptTab);
    credentials.init('http://127.0.0.1:3000');
    await credentials.attach(connection);
    expect(sent).toEqual([]);
  });

  it('adds the headers to a request only its own intercept holds, replacing one of the same name', async () => {
    const { sent, connection, emit } = fakeConnection();
    const credentials = new HttpCredentials(resolveCredentialOptions({ headers: { 'X-Gate': 'open' }, credentialOrigins: ['https://api.example.com'] }), attemptTab);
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
    await emit('network.beforeRequestSent', request('r1', 'http://127.0.0.1:3000/', ['i1'], [{ name: 'X-GATE', value: { type: 'string', value: 'page' } }, { name: 'cookie', value: { type: 'string', value: 'a=1' } }]));
    // A default-port pattern matches every port; the handler sends nothing extra to another one.
    await emit('network.beforeRequestSent', request('r2', 'https://api.example.com:8443/', ['i1']));
    // A test's route holds this one too: its handler continues it.
    await emit('network.beforeRequestSent', request('r3', 'http://127.0.0.1:3000/', ['i1', 'route']));
    expect(sent).toEqual([
      {
        method: 'network.continueRequest',
        params: { request: 'r1', headers: [{ name: 'cookie', value: { type: 'string', value: 'a=1' } }, { name: 'x-gate', value: { type: 'string', value: 'open' } }] },
      },
      { method: 'network.continueRequest', params: { request: 'r2' } },
    ]);
  });

  it("sends neither headers nor credentials for a request of a tab that is not the attempt's", async () => {
    const { sent, connection, emit } = fakeConnection();
    const credentials = new HttpCredentials({ headers: { 'x-gate': 'open' }, basicAuth: { username: 'preview', password: 'pw' } }, attemptTab);
    credentials.init('http://127.0.0.1:3000');
    await credentials.attach(connection);
    await credentials.startAttempt({ resolveSecret: async () => 'unused' });
    sent.length = 0;
    await emit('network.beforeRequestSent', request('r1', 'http://127.0.0.1:3000/', ['i1'], [], 'users-tab'));
    await emit('network.authRequired', request('r2', 'http://127.0.0.1:3000/private', ['i2'], [], 'users-tab'));
    expect(sent.map(({ params }) => params)).toEqual([{ request: 'r1' }, { request: 'r2', action: 'default' }]);
  });

  it('answers a challenge from a credential origin once, with the attempt\'s resolved password, and refuses the second', async () => {
    const { sent, connection, emit } = fakeConnection();
    const password = { secret: true } as never;
    const credentials = new HttpCredentials({ basicAuth: { username: 'preview', password } }, attemptTab);
    credentials.init('http://127.0.0.1:3000');
    await credentials.attach(connection);
    const derived: string[][] = [];
    await credentials.startAttempt({
      resolveSecret: async (_secret, options) => {
        derived.push([...(await options!.derived!('pw'))]);
        return 'pw';
      },
    });
    expect(derived).toEqual([['cHJldmlldzpwdw==', 'cHJldmlldzpwdw']]);
    sent.length = 0;
    await emit('network.authRequired', request('r1', 'http://127.0.0.1:3000/private', ['i1']));
    await emit('network.authRequired', request('r1', 'http://127.0.0.1:3000/private', ['i1']));
    await emit('network.authRequired', request('r2', 'http://127.0.0.1:4000/private', ['i1']));
    credentials.endAttempt();
    await emit('network.authRequired', request('r3', 'http://127.0.0.1:3000/private', ['i1']));
    expect(sent.map(({ params }) => params)).toEqual([
      { request: 'r1', action: 'provideCredentials', credentials: { type: 'password', username: 'preview', password: 'pw' } },
      { request: 'r1', action: 'cancel' },
      { request: 'r2', action: 'default' },
      { request: 'r3', action: 'default' },
    ]);
  });
  it("gives route.fetch() the basic-auth credentials for an origin in scope, unless the request carries its own", async () => {
    const credentials = new HttpCredentials({ headers: { 'x-gate': 'open' }, basicAuth: { username: 'preview', password: { secret: true } as never } }, attemptTab);
    credentials.init('http://127.0.0.1:3000');
    expect(credentials.fetchHeadersFor('http://127.0.0.1:3000/private', {})).toEqual({ 'x-gate': 'open' });
    const derived: string[][] = [];
    await credentials.startAttempt({
      resolveSecret: async (_secret, options) => {
        derived.push([...(await options!.derived!('pw'))]);
        return 'pw';
      },
    });
    // The header's credential is one the attempt registered for redaction.
    expect(derived).toEqual([['cHJldmlldzpwdw==', 'cHJldmlldzpwdw']]);
    expect(credentials.fetchHeadersFor('http://127.0.0.1:3000/private', { accept: '*/*' })).toEqual({ 'x-gate': 'open', authorization: 'Basic cHJldmlldzpwdw==' });
    expect(credentials.fetchHeadersFor('http://127.0.0.1:3000/private', { authorization: 'Bearer page' })).toEqual({ 'x-gate': 'open' });
    expect(credentials.fetchHeadersFor('http://127.0.0.1:4000/private', {})).toBeUndefined();
    credentials.endAttempt();
    expect(credentials.fetchHeadersFor('http://127.0.0.1:3000/private', {})).toEqual({ 'x-gate': 'open' });
  });

  it('answers the challenge of each hop of a redirect once, by the hop the request sent last', async () => {
    const { sent, connection, emit } = fakeConnection();
    const credentials = new HttpCredentials({ basicAuth: { username: 'preview', password: 'pw' }, credentialOrigins: ['http://api.test:4000'] }, attemptTab);
    credentials.init('http://127.0.0.1:3000');
    await credentials.attach(connection);
    await credentials.startAttempt({ resolveSecret: async () => 'unused' });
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
    const credentials = new HttpCredentials({}, attemptTab, true);
    credentials.init('http://127.0.0.1:3000');
    await credentials.attach(connection);
    expect(sent.filter(({ method }) => method === 'network.addIntercept').map(({ params }) => params)).toEqual([{ phases: ['authRequired'] }]);
    sent.length = 0;
    await emit('network.authRequired', request('r1', 'http://127.0.0.1:3000/private', ['i1']));
    expect(sent.map(({ params }) => params)).toEqual([{ request: 'r1', action: 'cancel' }]);

    const scoped = fakeConnection();
    const withAuth = new HttpCredentials({ basicAuth: { username: 'preview', password: 'pw' } }, attemptTab, true);
    withAuth.init('http://127.0.0.1:3000');
    await withAuth.attach(scoped.connection);
    await withAuth.startAttempt({ resolveSecret: async () => 'unused' });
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
});
