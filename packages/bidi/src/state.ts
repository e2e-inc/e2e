/**
 * Saved sessions: what a setup test's `session.save` keeps of a handle
 * and an ordinary test's restore puts back. The snapshot uses the web engine's
 * format (`playwright-storage-state`, Playwright's `storageState({ indexedDB: true })`)
 * inside a JSON `Blob`: the user context's cookies, `httpOnly` ones included,
 * and the `localStorage` and IndexedDB of every origin the handle's tabs and
 * frames loaded. A snapshot of this engine's first format (`e2e-bidi-storage`)
 * still restores. Restoring replaces the handle's whole user context, never
 * merges into it. The harness owns the bytes once `storage.get` returns;
 * nothing here keeps, logs, or prints them.
 */

import { EngineError, type EngineStorageData } from '@e2e-dev/core/engine';
import type { Network, Storage } from 'webdriver-bidi-protocol';
import { sameSiteOf } from './cookies.ts';
import { collectStorage, restoreStorage } from './in-page/storage.ts';
import type { BrowserName } from './install/index.ts';
import { PRISTINE } from './page-lib.ts';
import { BidiError, type BidiConnection } from './protocol/connection.ts';

/** The web engine's format, which this engine writes. */
const STATE_FORMAT = 'playwright-storage-state';
const STATE_VERSION = 1;
/** This engine's first format, read only. */
const LEGACY_FORMAT = 'e2e-bidi-storage';
const LEGACY_VERSION = 1;

/**
 * The built-ins the storage halves name that the preload script keeps a
 * copy of. Each half runs with these bound to that copy, so a page that
 * replaces one (`window.JSON = undefined`) still saves and restores.
 */
const STORAGE_GLOBALS = ['JSON', 'Object', 'Array', 'Number', 'String', 'Error', 'Promise', 'Map', 'Set', 'URL', 'RegExp', 'Uint8Array', 'atob'] as const;
const PRISTINE_BINDINGS = `const { ${STORAGE_GLOBALS.join(', ')} } = ${PRISTINE};`;

const COLLECT = `async function () {
  ${PRISTINE_BINDINGS}
  return await (${collectStorage.toString()})();
}`;
const RESTORE = `async function (origin, json) {
  ${PRISTINE_BINDINGS}
  return await (${restoreStorage.toString()})(origin, json);
}`;

/** A cookie as the saved session keeps it, in the web engine's shape. */
interface SavedCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  /** Seconds since the epoch; -1 for a session cookie. */
  readonly expires: number;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite: 'Strict' | 'Lax' | 'None';
}

/** One origin's storage, as the saved session keeps it. `indexedDB` holds the web engine's database records as they are. */
export interface SavedOrigin {
  readonly origin: string;
  readonly localStorage: readonly { readonly name: string; readonly value: string }[];
  readonly indexedDB?: readonly unknown[];
}

/** The snapshot as JSON: its format and version, and its state (`playwright-storage-state`, matching `@e2e-dev/web`). */
interface StoredEnvelope {
  readonly format: typeof STATE_FORMAT;
  readonly version: typeof STATE_VERSION;
  readonly state: {
    readonly cookies: readonly SavedCookie[];
    readonly origins: readonly SavedOrigin[];
  };
}

/** What a restore puts back: the cookies as the protocol sets them, and each origin's storage. */
export interface RestorableState {
  readonly cookies: readonly Storage.PartialCookie[];
  readonly origins: readonly SavedOrigin[];
}

/** What the browser needs to read or seed an origin's storage with no tab on it: a tab of the user context to load it in, and a way to close that tab. */
export interface SeedTabs {
  open(): Promise<string>;
  close(context: string): Promise<void>;
  /** Throws once the owning call's budget ended or its context changed hands. */
  check?(): void;
}

/** What a capture reads besides the cookies. */
export interface CaptureSources {
  /** The handle's open tabs, read where they are. */
  readonly contexts: readonly string[];
  /** Every http(s) origin the handle's tabs and frames loaded; one no tab shows is read in a seed tab. */
  readonly origins: Iterable<string>;
  readonly tabs: SeedTabs;
  /** The browser, for the SameSite a cookie with none reports, as the web engine reports it there. */
  readonly browser: BrowserName;
}

/** Captures the user context's cookies and the storage of each origin the handle loaded. */
export async function captureState(connection: BidiConnection, userContext: string, sources: CaptureSources): Promise<EngineStorageData> {
  const { cookies } = await connection.send('storage.getCookies', { partition: { type: 'storageKey', userContext } });
  const origins = new Map<string, SavedOrigin>();
  const read = new Set<string>();
  for (const context of sources.contexts) {
    sources.tabs.check?.();
    // A read that fails throws, since a snapshot missing a tab's storage would restore a session the setup test never saved; a tab that closed meanwhile shows nothing to save.
    const found = await readStorage(connection, context).catch((cause: unknown) => {
      if (cause instanceof BidiError && cause.error === 'no such frame') return undefined;
      throw cause;
    });
    // An opaque origin (about:blank, data:) keeps no storage a restore could put back.
    if (found === undefined || !isOrigin(found.origin) || read.has(found.origin)) continue;
    read.add(found.origin);
    if (holdsStorage(found)) origins.set(found.origin, found);
  }
  for (const origin of sources.origins) {
    if (!isOrigin(origin) || read.has(origin)) continue;
    read.add(origin);
    const found = await inSeedTab(connection, sources.tabs, origin, (context) => readStorage(connection, context));
    if (found.origin !== origin) {
      throw new EngineError('ENGINE_FAILURE', `the saved session's storage could not be read for ${origin}: loading ${origin}/ ended on another origin`, { retryable: false });
    }
    if (holdsStorage(found)) origins.set(origin, found);
  }
  const state = {
    cookies: cookies.map((cookie): SavedCookie => ({
      name: cookie.name,
      value: decodeCookieValue(cookie),
      domain: cookie.domain,
      path: cookie.path,
      expires: cookie.expiry ?? -1,
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      sameSite: sameSiteOf(cookie.sameSite, sources.browser).sameSite ?? 'None',
    })),
    origins: [...origins.values()],
  };
  const envelope: StoredEnvelope = { format: STATE_FORMAT, version: STATE_VERSION, state };
  return { data: new Blob([JSON.stringify(envelope)], { type: 'application/json' }) };
}

/** The data of snapshot bytes this engine or the web engine wrote, or `INVALID_STATE` for any other, without echoing its contents. */
export function readState(bytes: Uint8Array): RestorableState {
  let envelope: unknown;
  try {
    envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new EngineError('INVALID_STATE', 'the saved session is not a bidi storage snapshot', { retryable: false });
  }
  const { format, version, data, state } = (typeof envelope === 'object' && envelope !== null ? envelope : {}) as Partial<Record<'format' | 'version' | 'data' | 'state', unknown>>;
  if (format === LEGACY_FORMAT && version === LEGACY_VERSION) {
    if (!isLegacyState(data)) throw new EngineError('INVALID_STATE', 'the saved session is not a bidi storage snapshot', { retryable: false });
    return {
      cookies: data.cookies,
      origins: data.origins.map(({ origin, localStorage }) => ({ origin, localStorage: localStorage.map(([name, value]) => ({ name, value })) })),
    };
  }
  if (format !== STATE_FORMAT || version !== STATE_VERSION) {
    throw new EngineError('INVALID_STATE', `unsupported state format ${typeof format === 'string' ? format : 'unknown'}@${typeof version === 'number' ? String(version) : 'unknown'}`, { retryable: false });
  }
  if (!isSavedState(state)) throw new EngineError('INVALID_STATE', 'the saved session is not a storage-state snapshot', { retryable: false });
  return { cookies: state.cookies.map(toPartialCookie), origins: state.origins };
}

/**
 * Puts a snapshot into a fresh user context: its cookies, then each origin's
 * `localStorage` and IndexedDB, written from a page of that origin in a tab
 * opened for it. The engine answers that page's request itself with an
 * empty document, so the app's server never sees it; a browser that cannot
 * intercept loads the origin's root from the app instead.
 */
export async function restoreState(connection: BidiConnection, userContext: string, data: RestorableState, tabs: SeedTabs): Promise<void> {
  const partition = { type: 'storageKey', userContext } as const;
  for (const cookie of data.cookies) {
    tabs.check?.();
    await connection.send('storage.setCookie', { partition, cookie });
  }
  for (const saved of data.origins) {
    if (!holdsStorage(saved)) continue;
    const { origin } = saved;
    await inSeedTab(connection, tabs, origin, async (context) => {
      // Writes only into the saved origin: loaded from the app's server, the page can have redirected elsewhere.
      const answer = await connection.send('script.callFunction', {
        functionDeclaration: RESTORE,
        target: { context },
        arguments: [
          { type: 'string', value: origin },
          { type: 'string', value: JSON.stringify({ localStorage: saved.localStorage, indexedDB: saved.indexedDB ?? [] }) },
        ],
        awaitPromise: true,
        resultOwnership: 'none',
      });
      if (answer.type === 'exception') throw new EngineError('INVALID_STATE', `the saved session's storage could not be written for ${origin}`, { retryable: false });
      if (answer.result.type !== 'boolean' || !answer.result.value) {
        throw new EngineError('INVALID_STATE', `the saved session's storage was not written for ${origin}: loading ${origin}/ ended on another origin`, { retryable: false });
      }
    });
  }
}

/** Runs `work` in a tab opened for the origin and loaded at its root, then closes the tab. */
async function inSeedTab<T>(connection: BidiConnection, tabs: SeedTabs, origin: string, work: (context: string) => Promise<T>): Promise<T> {
  const context = await tabs.open();
  try {
    tabs.check?.();
    await loadBlank(connection, context, `${origin}/`, tabs.check);
    tabs.check?.();
    return await work(context);
  } finally {
    await tabs.close(context);
  }
}

/** Whether an origin's saved storage holds anything to put back. */
function holdsStorage(saved: SavedOrigin): boolean {
  return saved.localStorage.length > 0 || (saved.indexedDB?.length ?? 0) > 0;
}

/** Loads `url` in `context` as an empty document the engine serves, or from the network when interception is not available. */
async function loadBlank(connection: BidiConnection, context: string, url: string, check?: () => void): Promise<void> {
  let intercept: string | undefined;
  let subscription: string | undefined;
  const stop = connection.on('network.beforeRequestSent', (event) => {
    if (event.context !== context || !event.isBlocked) return;
    void connection
      .send('network.provideResponse', {
        request: event.request.request,
        statusCode: 200,
        reasonPhrase: 'OK',
        headers: [{ name: 'content-type', value: { type: 'string', value: 'text/html; charset=utf-8' } }],
        body: { type: 'string', value: '<!doctype html><title></title>' },
      })
      // A request left blocked would keep the navigation below waiting for good; failed, it ends the navigation with an error.
      .catch(() => connection.send('network.failRequest', { request: event.request.request }))
      .catch(() => undefined);
  });
  try {
    try {
      const subscribed = await connection.send('session.subscribe', { events: ['network.beforeRequestSent'], contexts: [context] });
      subscription = (subscribed as { subscription?: string }).subscription;
      ({ intercept } = await connection.send('network.addIntercept', { phases: ['beforeRequestSent'], contexts: [context], urlPatterns: [{ type: 'string', pattern: url }] }));
    } catch {
      // No interception here: the page comes from the app's server.
    }
    check?.();
    await connection.send('browsingContext.navigate', { context, url, wait: 'complete' });
  } finally {
    stop();
    if (intercept !== undefined) await connection.send('network.removeIntercept', { intercept }).catch(() => undefined);
    if (subscription !== undefined) await connection.send('session.unsubscribe', { subscriptions: [subscription] }).catch(() => undefined);
  }
}

/** Decodes a BiDi cookie value to UTF-8, failing explicitly instead of silently corrupting non-UTF-8 bytes with U+FFFD. */
function decodeCookieValue(cookie: Network.Cookie): string {
  if (cookie.value.type === 'string') return cookie.value.value;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(cookie.value.value, 'base64'));
  } catch {
    throw new EngineError('ENGINE_FAILURE', `cookie "${cookie.name}" on ${cookie.domain} holds non-UTF-8 bytes that cannot be saved in ${STATE_FORMAT}`, { retryable: false });
  }
}

/** The origin a context shows and its storage; none for a page outside http(s), whose storage the page cannot read. */
async function readStorage(connection: BidiConnection, context: string): Promise<SavedOrigin> {
  const answer = await connection.send('script.callFunction', { functionDeclaration: COLLECT, target: { context }, awaitPromise: true, resultOwnership: 'none' });
  const unreadable = new EngineError('ENGINE_FAILURE', "a tab's storage could not be read for the saved session", { retryable: false });
  if (answer.type !== 'success' || answer.result.type !== 'string') throw unreadable;
  let parsed: unknown;
  try {
    // oxlint-disable-next-line e2e/no-unchecked-json -- checked by isSavedOrigin below
    parsed = JSON.parse(answer.result.value);
  } catch {
    throw unreadable;
  }
  const origin = (parsed as { origin?: unknown } | null)?.origin;
  if (typeof origin !== 'string') throw unreadable;
  // An opaque origin's answer carries no storage, and is dropped by the caller.
  if (!isOrigin(origin)) return { origin, localStorage: [] };
  if (!isSavedOrigin(parsed)) throw unreadable;
  return parsed;
}

/** A saved cookie as the protocol sets it: a cookie with no expiry is a session cookie, and SameSite=None without Secure, which no browser takes, is left to the browser's default. */
function toPartialCookie(cookie: SavedCookie): Storage.PartialCookie {
  const sameSite = cookie.sameSite === 'Strict' ? 'strict' : cookie.sameSite === 'Lax' ? 'lax' : cookie.secure ? 'none' : undefined;
  return {
    name: cookie.name,
    value: { type: 'string', value: cookie.value },
    domain: cookie.domain,
    path: cookie.path,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    ...(sameSite === undefined ? {} : { sameSite }),
    ...(cookie.expires > 0 ? { expiry: Math.floor(cookie.expires) } : {}),
  };
}

function isSavedState(value: unknown): value is { readonly cookies: readonly SavedCookie[]; readonly origins: readonly SavedOrigin[] } {
  if (typeof value !== 'object' || value === null) return false;
  const { cookies, origins } = value as { cookies?: unknown; origins?: unknown };
  return Array.isArray(cookies) && Array.isArray(origins) && cookies.every(isSavedCookie) && origins.every(isSavedOrigin);
}

function isSavedCookie(cookie: unknown): cookie is SavedCookie {
  if (typeof cookie !== 'object' || cookie === null) return false;
  const { name, value, domain, path, expires, httpOnly, secure, sameSite } = cookie as Record<string, unknown>;
  return (
    typeof name === 'string' &&
    typeof value === 'string' &&
    typeof domain === 'string' &&
    typeof path === 'string' &&
    typeof expires === 'number' &&
    Number.isFinite(expires) &&
    typeof httpOnly === 'boolean' &&
    typeof secure === 'boolean' &&
    (sameSite === 'Strict' || sameSite === 'Lax' || sameSite === 'None')
  );
}

function isSavedOrigin(entry: unknown): entry is SavedOrigin {
  if (typeof entry !== 'object' || entry === null) return false;
  const { origin, localStorage, indexedDB } = entry as { origin?: unknown; localStorage?: unknown; indexedDB?: unknown };
  return (
    typeof origin === 'string' &&
    isOrigin(origin) &&
    Array.isArray(localStorage) &&
    localStorage.every((item: unknown) => typeof item === 'object' && item !== null && typeof (item as { name?: unknown }).name === 'string' && typeof (item as { value?: unknown }).value === 'string') &&
    (indexedDB === undefined || (Array.isArray(indexedDB) && indexedDB.every(isDatabase)))
  );
}

/** The outline of one saved IndexedDB database: its name, version, and stores; the records inside are the page's to read. */
function isDatabase(database: unknown): boolean {
  if (typeof database !== 'object' || database === null) return false;
  const { name, version, stores } = database as { name?: unknown; version?: unknown; stores?: unknown };
  return (
    typeof name === 'string' &&
    typeof version === 'number' &&
    Number.isSafeInteger(version) &&
    version > 0 &&
    Array.isArray(stores) &&
    stores.every((store: unknown) => {
      if (typeof store !== 'object' || store === null) return false;
      const { name: storeName, records, indexes, autoIncrement } = store as { name?: unknown; records?: unknown; indexes?: unknown; autoIncrement?: unknown };
      return typeof storeName === 'string' && Array.isArray(records) && Array.isArray(indexes) && typeof autoIncrement === 'boolean';
    })
  );
}

/** The data of this engine's first format: the protocol's own cookies and each origin's `localStorage` as pairs. */
interface LegacyState {
  readonly cookies: readonly Storage.PartialCookie[];
  readonly origins: readonly { readonly origin: string; readonly localStorage: readonly (readonly [string, string])[] }[];
}

function isLegacyState(value: unknown): value is LegacyState {
  if (typeof value !== 'object' || value === null) return false;
  const { cookies, origins } = value as { cookies?: unknown; origins?: unknown };
  if (!Array.isArray(cookies) || !Array.isArray(origins)) return false;
  const isBytes = (bytes: unknown): bytes is Network.BytesValue =>
    typeof bytes === 'object' && bytes !== null && ((bytes as { type?: unknown }).type === 'string' || (bytes as { type?: unknown }).type === 'base64') && typeof (bytes as { value?: unknown }).value === 'string';
  const optional = (field: unknown, type: 'string' | 'boolean'): boolean => field === undefined || typeof field === type;
  const cookieOk = (cookie: unknown): boolean => {
    if (typeof cookie !== 'object' || cookie === null) return false;
    const { name, domain, value: bytes, path, httpOnly, secure, sameSite, expiry } = cookie as Record<string, unknown>;
    return (
      typeof name === 'string' &&
      typeof domain === 'string' &&
      isBytes(bytes) &&
      optional(path, 'string') &&
      optional(httpOnly, 'boolean') &&
      optional(secure, 'boolean') &&
      (sameSite === undefined || sameSite === 'strict' || sameSite === 'lax' || sameSite === 'none' || sameSite === 'default') &&
      (expiry === undefined || (typeof expiry === 'number' && Number.isSafeInteger(expiry) && expiry >= 0))
    );
  };
  const originOk = (entry: unknown): boolean =>
    typeof entry === 'object' &&
    entry !== null &&
    typeof (entry as { origin?: unknown }).origin === 'string' &&
    isOrigin((entry as { origin: string }).origin) &&
    Array.isArray((entry as { localStorage?: unknown }).localStorage) &&
    (entry as { localStorage: unknown[] }).localStorage.every((pair) => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string');
  return cookies.every(cookieOk) && origins.every(originOk);
}

/** True for an http(s) origin as the browser writes one (`http://localhost:3000`), which a restore can load. */
function isOrigin(origin: string): boolean {
  if (!/^https?:\/\//.test(origin)) return false;
  try {
    return new URL(origin).origin === origin;
  } catch {
    return false;
  }
}

/** The http(s) origin of a URL a tab or frame loaded, or undefined for any other. */
export function loadedOrigin(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const { origin } = new URL(url);
  return isOrigin(origin) ? origin : undefined;
}
