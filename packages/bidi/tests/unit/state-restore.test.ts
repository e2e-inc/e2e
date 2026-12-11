import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { readState, restoreState, type SeedTabs } from '../../src/state.ts';
import { deferred } from './support/fake-browser.ts';

/** A command the fake browser received. */
interface Sent {
  readonly id: number;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

/**
 * A connection to a fake browser: `answer` returns a command's result, an
 * error string for an error reply, or undefined to leave it unanswered.
 * `emit` sends an event.
 */
function fakeBrowser(answer: (sent: Sent, emit: (method: string, params: unknown) => void, reply: (id: number, result: unknown) => void) => unknown): { connection: BidiConnection; sent: Sent[] } {
  let receive: (message: string) => void = () => undefined;
  const sent: Sent[] = [];
  const reply = (id: number, result: unknown): void => {
    const message = typeof result === 'string' ? { type: 'error', id, error: result, message: '' } : { type: 'success', id, result };
    queueMicrotask(() => receive(JSON.stringify(message)));
  };
  const emit = (method: string, params: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'event', method, params })));
  const transport: BidiTransport = {
    send: (message) => {
      const command = JSON.parse(message) as Sent;
      sent.push(command);
      const result = answer(command, emit, reply);
      if (result instanceof Promise) void result.then((settled) => reply(command.id, settled));
      else if (result !== undefined) reply(command.id, result);
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return { connection: new BidiConnection(transport), sent };
}

/** Seed tabs that hand out `seed` and record which were closed. */
function seedTabs(): SeedTabs & { readonly closed: string[] } {
  const closed: string[] = [];
  return { closed, open: async () => 'seed', close: async (context) => void closed.push(context) };
}

/**
 * An IndexedDB with no database to begin with, enough for a restore: `open`
 * upgrades and then opens a database with no stores, and records its name
 * and version in `opened`.
 */
function fakeIndexedDB(opened: string[]) {
  return {
    databases: async () => [],
    open: (name: string, version: number) => {
      const listeners = new Map<string, () => void>();
      const request = {
        result: { objectStoreNames: [], createObjectStore: () => ({ createIndex: () => undefined }), close: () => undefined },
        addEventListener: (type: string, listener: () => void) => void listeners.set(type, listener),
      };
      queueMicrotask(() => {
        opened.push(`${name}@${String(version)}`);
        listeners.get('upgradeneeded')?.();
        listeners.get('success')?.();
      });
      return request;
    },
  };
}

/** Runs a `script.callFunction` declaration the way a page at `origin` would, against `storage`, with the databases it opens in `opened`. */
async function runInPage(sent: Sent, origin: string, storage: Map<string, string>, opened: string[] = []): Promise<unknown> {
  const { functionDeclaration, arguments: args } = sent.params as { functionDeclaration: string; arguments: unknown[] };
  const localStorage = { clear: () => storage.clear(), setItem: (key: string, value: string) => void storage.set(key, value) };
  const page = { location: { origin }, localStorage, sessionStorage: { clear: () => undefined }, indexedDB: fakeIndexedDB(opened) };
  const fn = runInNewContext(`(${functionDeclaration})`, page) as (...values: unknown[]) => unknown;
  const decode = (value: unknown): unknown => {
    const { type, value: inner } = value as { type: string; value: unknown };
    return type === 'array' ? (inner as unknown[]).map(decode) : inner;
  };
  const returned = await fn(...args.map(decode));
  return { type: 'success', realm: 'r', result: typeof returned === 'boolean' ? { type: 'boolean', value: returned } : { type: 'undefined' } };
}

const data = { cookies: [], origins: [{ origin: 'http://localhost:3000', localStorage: [{ name: 'token', value: 'secret-token' }] }] };

describe('restoreState', () => {
  it("writes the saved storage into the saved origin's page inside the isolated storage sandbox", async () => {
    const storage = new Map<string, string>();
    const { connection, sent } = fakeBrowser((command) => (command.method === 'script.callFunction' ? runInPage(command, 'http://localhost:3000', storage) : {}));
    const tabs = seedTabs();
    await restoreState(connection, 'user', data, tabs);
    expect([...storage]).toEqual([['token', 'secret-token']]);
    expect(tabs.closed).toEqual(['seed']);
    expect(sent.find((command) => command.method === 'script.callFunction')?.params['target']).toEqual({ context: 'seed', sandbox: 'e2e.storage' });
  });

  it('writes nothing, and fails, when loading the origin ended on another one', async () => {
    const storage = new Map<string, string>();
    const { connection } = fakeBrowser((sent) => (sent.method === 'script.callFunction' ? runInPage(sent, 'https://elsewhere.example', storage) : {}));
    const tabs = seedTabs();
    await expect(restoreState(connection, 'user', data, tabs)).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining('another origin') });
    expect(storage.size).toBe(0);
    expect(tabs.closed).toEqual(['seed']);
  });

  it('fails the seed request when the engine cannot answer it, so the navigation ends', async () => {
    let navigation: number | undefined;
    const { connection, sent } = fakeBrowser((command, emit, reply) => {
      if (command.method === 'session.subscribe') return { subscription: 's' };
      if (command.method === 'network.addIntercept') return { intercept: 'i' };
      if (command.method === 'browsingContext.navigate') {
        navigation = command.id;
        emit('network.beforeRequestSent', { context: 'seed', isBlocked: true, request: { request: 'r1' } });
        return undefined;
      }
      if (command.method === 'network.provideResponse') return 'unsupported operation';
      if (command.method === 'network.failRequest') {
        if (navigation !== undefined) reply(navigation, 'unknown error');
        return {};
      }
      return {};
    });
    const tabs = seedTabs();
    await expect(restoreState(connection, 'user', data, tabs)).rejects.toThrow(/unknown error/);
    expect(sent.find((command) => command.method === 'network.failRequest')?.params).toEqual({ request: 'r1' });
    expect(tabs.closed).toEqual(['seed']);
  });

  it('seeds an origin that holds only IndexedDB', async () => {
    const storage = new Map<string, string>();
    const opened: string[] = [];
    const { connection } = fakeBrowser((command) => (command.method === 'script.callFunction' ? runInPage(command, 'http://localhost:3000', storage, opened) : {}));
    const tabs = seedTabs();
    await restoreState(connection, 'user', { cookies: [], origins: [{ origin: 'http://localhost:3000', localStorage: [], indexedDB: [{ name: 'db', version: 3, stores: [] }] }] }, tabs);
    expect(opened).toEqual(['db@3']);
    expect(tabs.closed).toEqual(['seed']);
  });

  it('waits for the IndexedDB transaction to commit and fails if it aborts after add() succeeds', async () => {
    let finishTransaction: ((event: 'complete' | 'abort') => void) | undefined;
    let notifyAdded: (() => void) | undefined;
    const added: { key: unknown; value: unknown }[] = [];
    const runWithTx = async (sent: Sent): Promise<unknown> => {
      const { functionDeclaration, arguments: args } = sent.params as { functionDeclaration: string; arguments: unknown[] };
      const indexedDB = {
        databases: async () => [],
        open: () => {
          const openListeners = new Map<string, () => void>();
          const db = {
            objectStoreNames: ['kv'],
            createObjectStore: () => ({ createIndex: () => undefined }),
            transaction: () => {
              const txListeners = new Map<string, () => void>();
              finishTransaction = (event) => txListeners.get(event)?.();
              return {
                error: new Error('commit failed'),
                addEventListener: (type: string, fn: () => void) => void txListeners.set(type, fn),
                objectStore: () => ({
                  add: (value: unknown, key?: unknown) => {
                    added.push({ key, value });
                    const reqListeners = new Map<string, () => void>();
                    queueMicrotask(() => {
                      reqListeners.get('success')?.();
                      notifyAdded?.();
                    });
                    return { result: undefined, addEventListener: (type: string, fn: () => void) => void reqListeners.set(type, fn) };
                  },
                }),
              };
            },
            close: () => undefined,
          };
          queueMicrotask(() => {
            openListeners.get('upgradeneeded')?.();
            openListeners.get('success')?.();
          });
          return { result: db, addEventListener: (type: string, fn: () => void) => void openListeners.set(type, fn) };
        },
      };
      const page = {
        location: { origin: 'http://localhost:3000' },
        localStorage: { clear: () => undefined, setItem: () => undefined },
        sessionStorage: { clear: () => undefined },
        indexedDB,
      };
      const fn = runInNewContext(`(${functionDeclaration})`, page) as (...values: unknown[]) => Promise<unknown>;
      const decode = (value: unknown): unknown => (value as { value: unknown }).value;
      try {
        const returned = await fn(...args.map(decode));
        return { type: 'success', realm: 'r', result: { type: 'boolean', value: returned } };
      } catch (cause) {
        return { type: 'exception', realm: 'r', exceptionDetails: { text: String(cause) } };
      }
    };

    const record = {
      key: 'shared',
      valueEncoded: {
        o: [
          { k: 'first', v: { o: [{ k: 'n', v: 1 }], id: 2 } },
          { k: 'second', v: { ref: 2 } },
          { k: '__proto__', v: { o: [{ k: 'polluted', v: true }], id: 3 } },
        ],
        id: 1,
      },
    };
    const snapshot = {
      cookies: [],
      origins: [{ origin: 'http://localhost:3000', localStorage: [], indexedDB: [{ name: 'db', version: 1, stores: [{ name: 'kv', autoIncrement: false, indexes: [], records: [record] }] }] }],
    };

    // 1. Waits for 'complete' across a full event-loop turn before resolving, and preserves shared-object identity and own __proto__ fields.
    let settled = false;
    const firstAdded = deferred<void>();
    notifyAdded = firstAdded.resolve;
    const { connection } = fakeBrowser((command) => (command.method === 'script.callFunction' ? runWithTx(command) : {}));
    const pending = restoreState(connection, 'user', snapshot, seedTabs()).then(() => {
      settled = true;
    });
    await firstAdded.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(added).toHaveLength(1);
    expect(settled).toBe(false);
    finishTransaction!('complete');
    await pending;
    expect(settled).toBe(true);
    const restored = added[0]!.value as { first: object; second: object };
    expect(restored.first).toBe(restored.second);
    expect(Object.getOwnPropertyDescriptor(restored, '__proto__')?.value).toEqual({ polluted: true });
    expect(Object.getPrototypeOf(restored)).toBe(Object.getPrototypeOf(restored.first));
    expect(Object.getPrototypeOf(Object.getPrototypeOf(restored))).toBeNull();
    expect('polluted' in restored).toBe(false);

    // 2. Rejects when the transaction aborts after add() succeeded and a full turn elapsed.
    const secondAdded = deferred<void>();
    notifyAdded = secondAdded.resolve;
    const { connection: aborting } = fakeBrowser((command) => (command.method === 'script.callFunction' ? runWithTx(command) : {}));
    const failing = restoreState(aborting, 'user', snapshot, seedTabs());
    await secondAdded.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    finishTransaction!('abort');
    await expect(failing).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });
});

/** The bytes of a snapshot as `storage.get` hands it over. */
const stored = (envelope: unknown) => new TextEncoder().encode(JSON.stringify(envelope));

describe('readState', () => {
  const cookie = { name: 'sid', value: { type: 'string', value: 'secret-session' }, domain: 'localhost' };

  it('reads a cookie whose optional fields are left out', () => {
    expect(readState(stored({ format: 'e2e-bidi-storage', version: 1, data: { cookies: [cookie], origins: [] } })).cookies).toEqual([cookie]);
  });

  it.each([
    ['a cookie path that is not a string', { cookies: [{ ...cookie, path: 42 }], origins: [] }],
    ['a cookie sameSite the protocol does not name', { cookies: [{ ...cookie, sameSite: 'loose' }], origins: [] }],
    ['a cookie expiry that is not a whole number', { cookies: [{ ...cookie, expiry: -1 }], origins: [] }],
    ['an origin that is no URL', { cookies: [], origins: [{ origin: 'http://[', localStorage: [] }] }],
    ['an origin with a path', { cookies: [], origins: [{ origin: 'http://localhost:3000/app', localStorage: [] }] }],
  ])('refuses %s before any state changes, without echoing the snapshot', (_name, snapshot) => {
    let error: Error | undefined;
    try {
      readState(stored({ format: 'e2e-bidi-storage', version: 1, data: snapshot as never }));
    } catch (caught) {
      error = caught as Error;
    }
    expect(error).toMatchObject({ code: 'INVALID_STATE' });
    expect(error?.message).not.toContain('secret-session');
  });
});
