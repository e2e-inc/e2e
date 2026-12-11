import { describe, expect, it } from 'vitest';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { captureState, readState, type CaptureSources } from '../../src/state.ts';

/** The bytes of a snapshot as `storage.get` hands it over. */
const stored = (envelope: unknown) => new TextEncoder().encode(JSON.stringify(envelope));

/** A connection that answers `storage.getCookies` with no cookies and each tab's storage read with `reads[context]`, an error when that is a string. */
function browserWith(reads: Readonly<Record<string, unknown>>): BidiConnection {
  let receive: (message: string) => void = () => undefined;
  const transport: BidiTransport = {
    send: (message) => {
      const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { target?: { context: string } } };
      const read = reads[params.target?.context ?? ''];
      const reply = method === 'storage.getCookies' ? { type: 'success', id, result: { cookies: [], partitionKey: {} } } : typeof read === 'string' ? { type: 'error', id, error: read, message: '' } : { type: 'success', id, result: read };
      queueMicrotask(() => receive(JSON.stringify(reply)));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return new BidiConnection(transport);
}

/** The same browser, answering `storage.getCookies` with `cookies`. */
function withCookies(connection: BidiConnection, cookies: readonly unknown[]): BidiConnection {
  const send = connection.send.bind(connection);
  return Object.assign(Object.create(connection) as BidiConnection, {
    send: (method: string, params: unknown) => (method === 'storage.getCookies' ? Promise.resolve({ cookies, partitionKey: {} }) : send(method as never, params as never)),
  });
}

/** What the page's storage read answers for an origin: its `localStorage` and IndexedDB as one JSON text. */
const storageRead = (origin: string, entries: readonly (readonly [string, string])[], indexedDB: readonly unknown[] = []) => ({
  type: 'success',
  realm: 'r',
  result: { type: 'string', value: JSON.stringify({ origin, localStorage: entries.map(([name, value]) => ({ name, value })), indexedDB }) },
});

/** Sources for a capture of `contexts` alone: no origin to read in a seed tab. */
const only = (contexts: readonly string[]): CaptureSources => ({ contexts, origins: [], browser: 'chromium', tabs: { open: () => Promise.reject(new Error('no seed tab')), close: () => Promise.resolve() } });

describe('captureState', () => {
  it("keeps the storage of each http(s) origin in the web engine's format and skips an opaque one and a tab that closed", async () => {
    const connection = browserWith({ app: storageRead('http://localhost:3000', [['token', 'abc']]), blank: storageRead('null', []), gone: 'no such frame' });
    const state = await captureState(connection, 'user', only(['app', 'blank', 'gone']));
    expect(state.data.type).toBe('application/json');
    expect(JSON.parse(await state.data.text())).toEqual({
      format: 'playwright-storage-state',
      version: 1,
      data: { cookies: [], origins: [{ origin: 'http://localhost:3000', localStorage: [{ name: 'token', value: 'abc' }], indexedDB: [] }] },
    });
  });

  it("keeps an origin's IndexedDB databases as the page read them", async () => {
    const database = { name: 'firebaseLocalStorageDb', version: 1, stores: [{ name: 'firebaseLocalStorage', records: [{ value: { fbase_key: 'user', value: { uid: 'u1' } } }], indexes: [], autoIncrement: false, keyPath: 'fbase_key' }] };
    const connection = browserWith({ app: storageRead('http://localhost:3000', [], [database]) });
    const state = await captureState(connection, 'user', only(['app']));
    expect((JSON.parse(await state.data.text()) as { data: unknown }).data).toMatchObject({ origins: [{ origin: 'http://localhost:3000', localStorage: [], indexedDB: [database] }] });
  });

  it('reads an origin the handle loaded that no tab shows now in a seed tab, and closes it', async () => {
    const opened: string[] = [];
    const closed: string[] = [];
    const connection = browserWith({ app: storageRead('http://localhost:3000', []), seed: storageRead('http://auth.localhost:4000', [['refresh', 'r1']]) });
    const state = await captureState(connection, 'user', {
      contexts: ['app'],
      origins: ['http://localhost:3000', 'http://auth.localhost:4000', 'file:///etc'],
      browser: 'firefox',
      tabs: { open: async () => (opened.push('seed'), 'seed'), close: async (context) => void closed.push(context) },
    });
    expect(opened).toEqual(['seed']);
    expect(closed).toEqual(['seed']);
    expect((JSON.parse(await state.data.text()) as { data: unknown }).data).toMatchObject({ origins: [{ origin: 'http://auth.localhost:4000', localStorage: [{ name: 'refresh', value: 'r1' }] }] });
  });

  it('writes cookies the way the web engine saves them', async () => {
    const connection = browserWith({});
    const cookies = [
      { name: 'sid', value: { type: 'string', value: 's' }, domain: 'localhost', path: '/', size: 4, httpOnly: true, secure: false, sameSite: 'default', expiry: 2_000_000_000 },
      { name: 'bin', value: { type: 'base64', value: Buffer.from('é').toString('base64') }, domain: '.example.test', path: '/a', size: 4, httpOnly: false, secure: true, sameSite: 'none' },
    ];
    const state = await captureState(withCookies(connection, cookies), 'user', only([]));
    expect((JSON.parse(await state.data.text()) as { data: unknown }).data).toEqual({
      cookies: [
        { name: 'sid', value: 's', domain: 'localhost', path: '/', expires: 2_000_000_000, httpOnly: true, secure: false, sameSite: 'Lax' },
        { name: 'bin', value: 'é', domain: '.example.test', path: '/a', expires: -1, httpOnly: false, secure: true, sameSite: 'None' },
      ],
      origins: [],
    });
  });

  it("fails when a tab's storage cannot be read, rather than saving a session without it", async () => {
    const thrown = { type: 'exception', realm: 'r', exceptionDetails: { text: 'SecurityError', columnNumber: 0, lineNumber: 0, stackTrace: { callFrames: [] }, exception: { type: 'error' } } };
    await expect(captureState(browserWith({ app: thrown }), 'user', only(['app']))).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(captureState(browserWith({ app: 'unknown error' }), 'user', only(['app']))).rejects.toThrow(/unknown error/);
  });
});

const valid = {
  cookies: [{ name: 'sid', value: { type: 'string', value: 'secret-session' }, domain: 'localhost', path: '/', httpOnly: true, secure: false, sameSite: 'lax' }],
  origins: [{ origin: 'http://localhost:3000', localStorage: [['token', 'abc']] }],
};

describe('readState', () => {
  it("reads a snapshot of this engine's first format", () => {
    expect(readState(stored({ format: 'e2e-bidi-storage', version: 1, data: valid }))).toEqual({
      cookies: valid.cookies,
      origins: [{ origin: 'http://localhost:3000', localStorage: [{ name: 'token', value: 'abc' }] }],
    });
  });

  it('reads a snapshot the web engine wrote, with its IndexedDB', () => {
    const database = { name: 'db', version: 3, stores: [{ name: 'kv', records: [{ key: 'k', value: 'v' }], indexes: [], autoIncrement: false }] };
    const web = {
      cookies: [
        { name: 'sid', value: 'secret-session', domain: 'localhost', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' },
        { name: 'cross', value: 'c', domain: '.example.test', path: '/', expires: 2_000_000_000.5, httpOnly: false, secure: false, sameSite: 'None' },
      ],
      origins: [{ origin: 'http://localhost:3000', localStorage: [{ name: 'token', value: 'abc' }], indexedDB: [database] }],
    };
    expect(readState(stored({ format: 'playwright-storage-state', version: 1, data: web }))).toEqual({
      cookies: [
        { name: 'sid', value: { type: 'string', value: 'secret-session' }, domain: 'localhost', path: '/', httpOnly: true, secure: false, sameSite: 'lax' },
        // SameSite=None without Secure, which no browser takes, is left to the browser's default.
        { name: 'cross', value: { type: 'string', value: 'c' }, domain: '.example.test', path: '/', httpOnly: false, secure: false, expiry: 2_000_000_000 },
      ],
      origins: web.origins,
    });
  });

  it('refuses bytes that are not a snapshot', () => {
    expect(() => readState(new Uint8Array([0xff, 0xfe]))).toThrow(/not a bidi storage snapshot/);
    expect(() => readState(stored([1, 2]))).toThrow(/unsupported state format/);
  });

  it('refuses another format or version', () => {
    expect(() => readState(stored({ format: 'e2e-web-storage', version: 1, data: valid }))).toThrow(/unsupported state format e2e-web-storage@1/);
    expect(() => readState(stored({ format: 'e2e-bidi-storage', version: 2, data: valid }))).toThrow(/INVALID_STATE|unsupported/);
    expect(() => readState(stored({ format: 'playwright-storage-state', version: 2, data: valid }))).toThrow(/unsupported/);
  });

  it.each([
    ['a cookie with no expires', { cookies: [{ name: 'a', value: 'secret-session', domain: 'x', path: '/', httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] }],
    ['a storage entry that is a pair', { cookies: [], origins: [{ origin: 'http://a', localStorage: [['k', 'secret-session']] }] }],
    ['a database with no version', { cookies: [], origins: [{ origin: 'http://a', localStorage: [], indexedDB: [{ name: 'secret-session', stores: [] }] }] }],
  ])('refuses a web snapshot with %s without echoing it', (_name, data) => {
    expect(() => readState(stored({ format: 'playwright-storage-state', version: 1, data: data as never }))).toThrow(
      expect.objectContaining({ code: 'INVALID_STATE', message: expect.not.stringContaining('secret-session') }),
    );
  });

  it.each([
    ['no cookies list', { origins: [] }],
    ['a cookie with no value', { cookies: [{ name: 'a', domain: 'x' }], origins: [] }],
    ['an opaque origin', { cookies: [], origins: [{ origin: 'file:///etc', localStorage: [] }] }],
    ['a storage entry that is not a pair of strings', { cookies: [], origins: [{ origin: 'http://a', localStorage: [['k', 1]] }] }],
  ])('refuses %s without echoing the snapshot', (_name, data) => {
    const error = (() => {
      try {
        readState(stored({ format: 'e2e-bidi-storage', version: 1, data: { ...data, marker: 'secret-session' } as never }));
      } catch (caught) {
        return caught as Error;
      }
      throw new Error('readState accepted it');
    })();
    expect(error.message).not.toContain('secret-session');
    expect(error).toMatchObject({ code: 'INVALID_STATE' });
  });
});
