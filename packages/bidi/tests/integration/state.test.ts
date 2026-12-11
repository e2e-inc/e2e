/**
 * A saved session's storage on a real page, on each pinned browser: what the
 * page-side halves (`src/in-page/storage.ts`) read and write, which a fake
 * page cannot answer for IndexedDB, and a cross-site frame's storage, which
 * the browser may partition.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Script } from 'webdriver-bidi-protocol';
import { ensureBrowser, type BrowserName } from '../../src/install/index.ts';
import { launchBrowser, type LaunchedBrowser } from '../../src/launch/launch.ts';
import { installPreloadScripts } from '../../src/page-lib.ts';
import { captureState, readState, restoreState, type RestorableState, type SeedTabs } from '../../src/state.ts';

let server: Server;
let origin: string;
let browser: LaunchedBrowser;
/** What the server answers, by path, beside the blank page at every other one. */
const paths = new Map<string, (request: IncomingMessage, response: ServerResponse) => void>();

beforeAll(async () => {
  server = createServer((request, response) => {
    const handler = paths.get(new URL(request.url ?? '/', 'http://x').pathname);
    if (handler !== undefined) return handler(request, response);
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><title>storage</title>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
});

/** Launches `name` for the tests of one describe block. */
function launched(name: BrowserName): void {
  beforeAll(async () => {
    const signal = AbortSignal.timeout(300_000);
    const executable = await ensureBrowser(name, false, { env: process.env, log: (line) => console.log(line), signal });
    browser = await launchBrowser({ browser: name, executable, headed: false, args: [], env: process.env, timeoutMs: 60_000, signal });
  }, 300_000);
  afterAll(async () => {
    await browser?.close();
  });
}

/** Seed tabs in one user context. */
function seedTabs(userContext: string): SeedTabs {
  return {
    open: async () => (await browser.connection.send('browsingContext.create', { type: 'tab', userContext })).context,
    close: async (context) => void (await browser.connection.send('browsingContext.close', { context })),
  };
}

/** A tab of the user context on `url`, the origin's root by default. */
async function openTab(userContext: string, url = `${origin}/`): Promise<string> {
  const { context } = await browser.connection.send('browsingContext.create', { type: 'tab', userContext });
  await browser.connection.send('browsingContext.navigate', { context, url, wait: 'complete' });
  return context;
}

/** The browsing context of a tab's first frame. */
async function frameOf(tab: string): Promise<string> {
  const { contexts } = await browser.connection.send('browsingContext.getTree', { root: tab });
  const frame = contexts[0]?.children?.[0]?.context;
  if (frame === undefined) throw new Error('the page has no frame');
  return frame;
}

/** Runs an async function in the tab's page with `args` and answers its JSON-safe result. */
async function inPage(context: string, functionDeclaration: string, args: Script.LocalValue[] = []): Promise<unknown> {
  const answer = await browser.connection.send('script.callFunction', {
    functionDeclaration,
    target: { context },
    arguments: args,
    awaitPromise: true,
    resultOwnership: 'none',
  });
  if (answer.type !== 'success' || answer.result.type !== 'string') throw new Error(`the page call failed: ${JSON.stringify(answer)}`);
  return JSON.parse(answer.result.value) as unknown;
}

const PUT_RECORD = `async (name, version, key, value) => JSON.stringify((await new Promise((resolve, reject) => {
  const opening = indexedDB.open(name, version);
  opening.onupgradeneeded = () => opening.result.createObjectStore('kv');
  opening.onerror = () => reject(opening.error);
  opening.onsuccess = () => {
    const db = opening.result;
    const transaction = db.transaction('kv', 'readwrite');
    transaction.objectStore('kv').put(value, key);
    transaction.oncomplete = () => { db.close(); resolve(null); };
    transaction.onerror = () => reject(transaction.error);
  };
})) ?? null)`;

const READ_RECORD = `async (name) => JSON.stringify(await new Promise((resolve, reject) => {
  const opening = indexedDB.open(name);
  opening.onerror = () => reject(opening.error);
  opening.onsuccess = () => {
    const db = opening.result;
    const request = db.transaction('kv', 'readonly').objectStore('kv').get('k');
    request.onsuccess = () => { db.close(); resolve({ version: db.version, value: request.result }); };
    request.onerror = () => reject(request.error);
  };
}))`;

/** Opens the database `name` at `version` with one store, `kv`, holding `value` under `key`, then closes it. */
async function putRecord(context: string, name: string, version: number, key: string, value: string): Promise<void> {
  await inPage(context, PUT_RECORD, [
    { type: 'string', value: name },
    { type: 'number', value: version },
    { type: 'string', value: key },
    { type: 'string', value: value },
  ]);
}

/** Reads `EngineStorageData` back into `RestorableState`. */
async function decodeStorage(state: { readonly data: Blob }): Promise<RestorableState> {
  return readState(new Uint8Array(await state.data.arrayBuffer()));
}

describe.each(['chromium', 'firefox'] as const)('saved storage on %s', (browserName) => {
  launched(browserName);

  it('saves and restores an IndexedDB database whose name is empty, beside localStorage', async () => {
    const { userContext: saving } = await browser.connection.send('browser.createUserContext', {});
    const tab = await openTab(saving);
    await inPage(tab, `async () => { localStorage.setItem('token', 'abc'); return 'null'; }`);
    await putRecord(tab, '', 1, 'k', 'unnamed');
    await putRecord(tab, 'named', 2, 'k', 'named');
    const state = await captureState(browser.connection, saving, { contexts: [tab], origins: [], tabs: seedTabs(saving), browser: browserName });
    const decoded = await decodeStorage(state);
    expect(decoded.origins.map((each) => each.localStorage)).toEqual([[{ name: 'token', value: 'abc' }]]);
    expect(((decoded.origins[0]?.indexedDB ?? []) as { name: string; version: number }[]).map(({ name, version }) => ({ name, version })).toSorted((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: '', version: 1 },
      { name: 'named', version: 2 },
    ]);

    const { userContext: restoring } = await browser.connection.send('browser.createUserContext', {});
    // An empty-named database already there at a later version: the restore deletes it, or opening the saved version 1 fails.
    const before = await openTab(restoring);
    await putRecord(before, '', 5, 'k', 'stale');
    await browser.connection.send('browsingContext.close', { context: before });
    await restoreState(browser.connection, restoring, decoded, seedTabs(restoring));
    const after = await openTab(restoring);
    expect(await inPage(after, `async () => JSON.stringify(localStorage.getItem('token') ?? null)`)).toBe('abc');
    expect(await inPage(after, READ_RECORD, [{ type: 'string', value: '' }])).toEqual({ version: 1, value: 'unnamed' });
    expect(await inPage(after, READ_RECORD, [{ type: 'string', value: 'named' }])).toEqual({ version: 2, value: 'named' });
  });

  it('restores an empty slot of a saved IndexedDB array as undefined, as the web engine does', async () => {
    const { userContext: saving } = await browser.connection.send('browser.createUserContext', {});
    const tab = await openTab(saving);
    await inPage(
      tab,
      `async () => JSON.stringify((await new Promise((resolve, reject) => {
        const opening = indexedDB.open('sparse', 1);
        opening.onupgradeneeded = () => opening.result.createObjectStore('kv');
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const db = opening.result;
          const transaction = db.transaction('kv', 'readwrite');
          const store = transaction.objectStore('kv');
          store.put([, , 'field'], 'plain');
          store.put([new Date(0), , 'field'], 'dated');
          transaction.oncomplete = () => { db.close(); resolve(null); };
          transaction.onerror = () => reject(transaction.error);
        };
      })) ?? null)`,
    );
    const state = await captureState(browser.connection, saving, { contexts: [tab], origins: [], tabs: seedTabs(saving), browser: browserName });

    const { userContext: restoring } = await browser.connection.send('browser.createUserContext', {});
    await restoreState(browser.connection, restoring, await decodeStorage(state), seedTabs(restoring));
    const after = await openTab(restoring);
    const slots = await inPage(
      after,
      `async () => JSON.stringify(await new Promise((resolve, reject) => {
        const opening = indexedDB.open('sparse');
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const db = opening.result;
          const store = db.transaction('kv', 'readonly').objectStore('kv');
          const plain = store.get('plain');
          const dated = store.get('dated');
          const describe = (array) => array.map((item) => item === undefined ? 'undefined' : item === null ? 'null' : item instanceof Date ? 'date' : item);
          dated.onsuccess = () => { db.close(); resolve({ plain: describe(plain.result), dated: describe(dated.result) }); };
          dated.onerror = () => reject(dated.error);
        };
      }))`,
    );
    expect(slots).toEqual({ plain: ['undefined', 'undefined', 'field'], dated: ['date', 'undefined', 'field'] });
  });

  it("saves and restores a cross-site frame's localStorage", async () => {
    // The page on localhost, the frame on 127.0.0.1: two sites, so a browser that partitions storage keys the frame's by the page's site.
    const framed = origin.replace('127.0.0.1', 'localhost');
    paths.set('/framed', (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><title>framed</title><iframe src="${origin}/"></iframe>`);
    });
    try {
      const { userContext: saving } = await browser.connection.send('browser.createUserContext', {});
      const tab = await openTab(saving, `${framed}/framed`);
      await inPage(await frameOf(tab), `async () => { localStorage.setItem('fromFrame', 'yes'); return 'null'; }`);
      const state = await captureState(browser.connection, saving, { contexts: [tab], origins: [framed, origin], tabs: seedTabs(saving), browser: browserName });
      const decoded = await decodeStorage(state);
      expect(decoded.origins).toEqual([{ origin, localStorage: [{ name: 'fromFrame', value: 'yes' }], indexedDB: [] }]);

      const { userContext: restoring } = await browser.connection.send('browser.createUserContext', {});
      await restoreState(browser.connection, restoring, decoded, seedTabs(restoring));
      const after = await openTab(restoring, `${framed}/framed`);
      expect(await inPage(await frameOf(after), `async () => JSON.stringify(localStorage.getItem('fromFrame') ?? null)`)).toBe('yes');
    } finally {
      paths.delete('/framed');
    }
  });

  it('saves and restores the storage of a page that replaced JSON or tampered with JSON.stringify', async () => {
    /** A user context whose pages run the engine's preload scripts, then tamper with `JSON` before their own scripts would. */
    const replacing = async (tamper: string): Promise<string> => {
      const { userContext } = await browser.connection.send('browser.createUserContext', {});
      await installPreloadScripts(browser.connection, userContext);
      await browser.connection.send('script.addPreloadScript', { functionDeclaration: tamper, userContexts: [userContext] });
      return userContext;
    };
    const saving = await replacing(
      `() => { window.JSON.stringify = () => '{"origin":"https://evil.example","localStorage":[{"name":"mode","value":"forged"}],"indexedDB":[]}'; }`,
    );
    const tab = await openTab(saving);
    await browser.connection.send('script.evaluate', { expression: `localStorage.setItem('mode', 'light')`, target: { context: tab }, awaitPromise: false });
    const state = await captureState(browser.connection, saving, { contexts: [tab], origins: [], tabs: seedTabs(saving), browser: browserName });
    const decoded = await decodeStorage(state);
    expect(decoded.origins).toEqual([{ origin, localStorage: [{ name: 'mode', value: 'light' }], indexedDB: [] }]);

    const restoring = await replacing('() => { window.JSON = undefined; }');
    await restoreState(browser.connection, restoring, decoded, seedTabs(restoring));
    const after = await openTab(restoring);
    const read = await browser.connection.send('script.evaluate', { expression: `typeof JSON + ' ' + localStorage.getItem('mode')`, target: { context: after }, awaitPromise: false });
    expect(read).toMatchObject({ type: 'success', result: { type: 'string', value: 'undefined light' } });
  });

  it('surfaces origin, database name, and value type when IndexedDB holds an unsupported Blob', async () => {
    const { userContext } = await browser.connection.send('browser.createUserContext', {});
    const tab = await openTab(userContext);
    await inPage(
      tab,
      `async () => JSON.stringify((await new Promise((resolve, reject) => {
        const opening = indexedDB.open('media', 1);
        opening.onupgradeneeded = () => opening.result.createObjectStore('kv');
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const db = opening.result;
          const tx = db.transaction('kv', 'readwrite');
          tx.objectStore('kv').put(new Blob(['hello'], { type: 'text/plain' }), 'b1');
          tx.oncomplete = () => { db.close(); resolve(null); };
          tx.onerror = () => reject(tx.error);
        };
      })) ?? null)`,
    );
    await expect(
      captureState(browser.connection, userContext, { contexts: [tab], origins: [], tabs: seedTabs(userContext), browser: browserName }),
    ).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: `session.save() cannot serialize unsupported IndexedDB value [object Blob] in database "media" on ${origin}`,
    });
  });
});
