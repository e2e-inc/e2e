import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { collectStorage } from '../../src/in-page/storage.ts';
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
    const targets: unknown[] = [];
    const base = browserWith({ app: storageRead('http://localhost:3000', [['token', 'abc']]), blank: storageRead('null', []), gone: 'no such frame' });
    const origSend = base.send.bind(base);
    const connection = Object.assign(Object.create(base) as BidiConnection, {
      send: (method: string, params: Record<string, unknown>) => {
        if (method === 'script.callFunction') targets.push(params['target']);
        return origSend(method as never, params as never);
      },
    });
    const state = await captureState(connection, 'user', only(['app', 'blank', 'gone']));
    expect(state.data.type).toBe('application/json');
    expect(targets).toEqual([
      { context: 'app', sandbox: 'e2e.storage' },
      { context: 'blank', sandbox: 'e2e.storage' },
      { context: 'gone', sandbox: 'e2e.storage' },
    ]);
    expect(JSON.parse(await state.data.text())).toEqual({
      format: 'playwright-storage-state',
      version: 1,
      state: { cookies: [], origins: [{ origin: 'http://localhost:3000', localStorage: [{ name: 'token', value: 'abc' }], indexedDB: [] }] },
    });
  });

  it("keeps an origin's IndexedDB databases as the page read them", async () => {
    const database = { name: 'firebaseLocalStorageDb', version: 1, stores: [{ name: 'firebaseLocalStorage', records: [{ value: { fbase_key: 'user', value: { uid: 'u1' } } }], indexes: [], autoIncrement: false, keyPath: 'fbase_key' }] };
    const connection = browserWith({ app: storageRead('http://localhost:3000', [], [database]) });
    const state = await captureState(connection, 'user', only(['app']));
    expect((JSON.parse(await state.data.text()) as { state: unknown }).state).toMatchObject({ origins: [{ origin: 'http://localhost:3000', localStorage: [], indexedDB: [database] }] });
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
    expect((JSON.parse(await state.data.text()) as { state: unknown }).state).toMatchObject({ origins: [{ origin: 'http://auth.localhost:4000', localStorage: [{ name: 'refresh', value: 'r1' }] }] });
  });

  it('writes cookies the way the web engine saves them and rejects non-UTF-8 base64 cookies', async () => {
    const connection = browserWith({});
    const cookies = [
      { name: 'sid', value: { type: 'string', value: 's' }, domain: 'localhost', path: '/', size: 4, httpOnly: true, secure: false, sameSite: 'default', expiry: 2_000_000_000 },
      { name: 'bin', value: { type: 'base64', value: Buffer.from('é').toString('base64') }, domain: '.example.test', path: '/a', size: 4, httpOnly: false, secure: true, sameSite: 'none' },
    ];
    const state = await captureState(withCookies(connection, cookies), 'user', only([]));
    expect((JSON.parse(await state.data.text()) as { state: unknown }).state).toEqual({
      cookies: [
        { name: 'sid', value: 's', domain: 'localhost', path: '/', expires: 2_000_000_000, httpOnly: true, secure: false, sameSite: 'Lax' },
        { name: 'bin', value: 'é', domain: '.example.test', path: '/a', expires: -1, httpOnly: false, secure: true, sameSite: 'None' },
      ],
      origins: [],
    });

    const invalidUtf8 = [
      { name: 'raw', value: { type: 'base64', value: Buffer.from([0xff, 0xfe]).toString('base64') }, domain: '.example.test', path: '/', size: 2, httpOnly: true, secure: true, sameSite: 'lax' },
    ];
    await expect(captureState(withCookies(connection, invalidUtf8), 'user', only([]))).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('non-UTF-8'),
    });
  });

  it("fails when a tab's storage cannot be read, and surfaces unsupported IndexedDB value diagnostics", async () => {
    const thrown = { type: 'exception', realm: 'r', exceptionDetails: { text: 'SecurityError', columnNumber: 0, lineNumber: 0, stackTrace: { callFrames: [] }, exception: { type: 'error' } } };
    await expect(captureState(browserWith({ app: thrown }), 'user', only(['app']))).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(captureState(browserWith({ app: 'unknown error' }), 'user', only(['app']))).rejects.toThrow(/unknown error/);

    const unsupported = {
      type: 'exception',
      realm: 'r',
      exceptionDetails: {
        text: 'Error: unsupported IndexedDB value [object Blob] in database "files" on http://localhost:3000',
        columnNumber: 0,
        lineNumber: 0,
        stackTrace: { callFrames: [] },
        exception: { type: 'error' },
      },
    };
    await expect(captureState(browserWith({ app: unsupported }), 'user', only(['app']))).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'session.save() cannot serialize unsupported IndexedDB value [object Blob] in database "files" on http://localhost:3000',
    });
  });
  it('fails when a seed tab redirects to another origin, while still omitting a matching empty origin', async () => {
    const closed: string[] = [];
    const mismatched = browserWith({
      app: storageRead('http://localhost:3000', []),
      seed: storageRead('https://other.example', [['k', 'v']]),
    });
    await expect(
      captureState(mismatched, 'user', {
        contexts: ['app'],
        origins: ['http://auth.localhost:4000'],
        browser: 'chromium',
        tabs: { open: async () => 'seed', close: async (context) => void closed.push(context) },
      }),
    ).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('ended on another origin') });
    expect(closed).toEqual(['seed']);

    const empty = browserWith({
      app: storageRead('http://localhost:3000', []),
      seed: storageRead('http://auth.localhost:4000', []),
    });
    const state = await captureState(empty, 'user', {
      contexts: ['app'],
      origins: ['http://auth.localhost:4000'],
      browser: 'chromium',
      tabs: { open: async () => 'seed', close: async () => undefined },
    });
    expect((JSON.parse(await state.data.text()) as { state: { origins: unknown[] } }).state.origins).toEqual([]);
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
    expect(readState(stored({ format: 'playwright-storage-state', version: 1, state: web }))).toEqual({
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
    ['a payload under data instead of state', { cookies: [], origins: [] }],
  ])('refuses a playwright-storage-state snapshot with %s', (_name, payload) => {
    expect(() => readState(stored({ format: 'playwright-storage-state', version: 1, data: payload }))).toThrow(
      expect.objectContaining({ code: 'INVALID_STATE' }),
    );
  });

  it.each([
    ['a cookie with no expires', { cookies: [{ name: 'a', value: 'secret-session', domain: 'x', path: '/', httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] }],
    ['a storage entry that is a pair', { cookies: [], origins: [{ origin: 'http://a', localStorage: [['k', 'secret-session']] }] }],
    ['a database with no version', { cookies: [], origins: [{ origin: 'http://a', localStorage: [], indexedDB: [{ name: 'secret-session', stores: [] }] }] }],
  ])('refuses a web snapshot with %s without echoing it', (_name, payload) => {
    expect(() => readState(stored({ format: 'playwright-storage-state', version: 1, state: payload as never }))).toThrow(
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

describe('collectStorage', () => {
  interface FakeStore {
    readonly name: string;
    readonly keyPath?: string | string[] | null;
    readonly entries: readonly (readonly [unknown, unknown])[];
  }

  interface FakeDatabase {
    readonly name: string;
    readonly listedVersion: number;
    readonly openedVersion: number;
    readonly stores: readonly FakeStore[];
  }

  async function runCollect(databases: readonly FakeDatabase[]): Promise<{ origin: string; localStorage: unknown[]; indexedDB: { name: string; version: number; stores: { name: string; records: Record<string, unknown>[] }[] }[] }> {
    const request = <T>(result: T) => {
      const listeners = new Map<string, () => void>();
      queueMicrotask(() => listeners.get('success')?.());
      return { result, addEventListener: (type: string, fn: () => void) => void listeners.set(type, fn) };
    };
    const indexedDB = {
      databases: async () => databases.map((db) => ({ name: db.name, version: db.listedVersion })),
      open: (name: string) => {
        const spec = databases.find((db) => db.name === name)!;
        return request({
          version: spec.openedVersion,
          objectStoreNames: spec.stores.map((store) => store.name),
          transaction: () => ({
            objectStore: (storeName: string) => {
              const store = spec.stores.find((each) => each.name === storeName)!;
              return {
                keyPath: store.keyPath ?? null,
                autoIncrement: false,
                indexNames: [],
                getAllKeys: () => request(store.entries.map(([key]) => key)),
                get: (key: unknown) => request(store.entries.find(([k]) => k === key)?.[1]),
              };
            },
          }),
          close: () => undefined,
        });
      },
    };
    const page = {
      location: { origin: 'http://localhost:3000' },
      localStorage: { length: 0, key: () => null, getItem: () => null },
      indexedDB,
      Blob,
      btoa,
    };
    const fn = runInNewContext(`(${collectStorage.toString()})`, page) as () => Promise<string>;
    return JSON.parse(await fn()) as { origin: string; localStorage: unknown[]; indexedDB: { name: string; version: number; stores: { name: string; records: Record<string, unknown>[] }[] }[] };
  }

  it('fails explicitly with origin, database, and type rather than saving a Blob as an empty object', async () => {
    await expect(
      runCollect([{ name: 'files', listedVersion: 1, openedVersion: 1, stores: [{ name: 'blobs', entries: [['b1', new Blob(['hi'], { type: 'text/plain' })]] }] }]),
    ).rejects.toThrow(/unsupported IndexedDB value \[object Blob\] in database "files" on http:\/\/localhost:3000/);
  });

  it('encodes shared child objects by reference without expanding a deep DAG, while keeping trees as plain JSON', async () => {
    const shared = { tag: 'same' };
    let dag: Record<string, unknown> = { leaf: 1 };
    for (let depth = 0; depth < 20; depth += 1) dag = { left: dag, right: dag };
    const tree = { a: { x: 1 }, b: { x: 1 } };
    const result = await runCollect([
      {
        name: 'app',
        listedVersion: 1,
        openedVersion: 1,
        stores: [{ name: 'kv', entries: [['shared', { first: shared, second: shared }], ['dag', dag], ['tree', tree]] }],
      },
    ]);
    const records = result.indexedDB[0]!.stores[0]!.records;
    expect(records[0]).toHaveProperty('valueEncoded');
    expect(records[0]).not.toHaveProperty('value');
    expect(JSON.stringify(records[0]!['valueEncoded'])).toContain('"ref":');
    expect(records[1]).toHaveProperty('valueEncoded');
    expect(records[2]).toEqual({ key: 'tree', value: tree });
  });

  it('saves db.version from the opened connection rather than the stale enumerated version', async () => {
    const result = await runCollect([
      { name: 'empty', listedVersion: 1, openedVersion: 2, stores: [] },
      { name: 'migrated', listedVersion: 1, openedVersion: 3, stores: [{ name: 'kv', entries: [['k', 'v']] }] },
    ]);
    expect(result.indexedDB.map((db) => ({ name: db.name, version: db.version }))).toEqual([
      { name: 'empty', version: 2 },
      { name: 'migrated', version: 3 },
    ]);
  });
});
