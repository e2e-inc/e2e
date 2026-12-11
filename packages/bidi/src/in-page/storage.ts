/**
 * Page-side halves of a saved session: reading one origin's `localStorage`
 * and IndexedDB, and writing them back, in the shape the web engine saves
 * (Playwright's `storageState({ indexedDB: true })`). A record whose key or value is plain
 * JSON is kept as it is (`key`, `value`); any other is kept in Playwright's
 * serialized form (`keyEncoded`, `valueEncoded`): dates, typed arrays,
 * maps, sets, and the rest. Sent as source text (`toString()`) and run in an
 * isolated BiDi sandbox (`e2e.storage`), so each function is self-contained
 * and unaffected by page mutations to built-in globals.
 */

/**
 * The page's origin and, for an http(s) one, its storage, as one JSON text:
 * `{ origin, localStorage: [{ name, value }], indexedDB: [database] }`. An
 * opaque origin answers with no storage. A database that cannot be read
 * fails the call, so a save never leaves it out unnoticed.
 */
export async function collectStorage(): Promise<string> {
  const origin = location.origin;
  if (!/^https?:\/\//.test(origin)) return JSON.stringify({ origin, localStorage: [], indexedDB: [] });
  const localEntries: { name: string; value: string }[] = [];
  for (let index = 0; index < localStorage.length; index += 1) {
    const name = localStorage.key(index);
    if (name !== null) localEntries.push({ name, value: localStorage.getItem(name) ?? '' });
  }
  const typed: readonly [string, unknown][] = [
    ['i8', Int8Array],
    ['ui8', Uint8Array],
    ['ui8c', Uint8ClampedArray],
    ['i16', Int16Array],
    ['ui16', Uint16Array],
    ['i32', Int32Array],
    ['ui32', Uint32Array],
    ['f32', Float32Array],
    ['f64', Float64Array],
    ['bi64', BigInt64Array],
    ['bui64', BigUint64Array],
  ];
  const base64 = (bytes: Uint8Array): string => {
    let binary = '';
    for (let start = 0; start < bytes.length; start += 0x8000) binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
    return btoa(binary);
  };
  const tagOf = (value: object): string => Object.prototype.toString.call(value);
  /** Playwright's serialized form of one value (`serializeAsCallArgument` with its extended serialization). */
  const encode = (value: unknown, visited: Map<object, number>, counter: { last: number }, dbName: string): unknown => {
    if (typeof value === 'symbol' || value === undefined) return { v: 'undefined' };
    if (value === null) return { v: 'null' };
    if (typeof value === 'number') {
      if (Number.isNaN(value)) return { v: 'NaN' };
      if (value === Infinity) return { v: 'Infinity' };
      if (value === -Infinity) return { v: '-Infinity' };
      if (Object.is(value, -0)) return { v: '-0' };
      return value;
    }
    if (typeof value === 'boolean' || typeof value === 'string') return value;
    if (typeof value === 'bigint') return { bi: value.toString() };
    if (typeof value !== 'object') return { v: 'undefined' };
    if (value instanceof Error || tagOf(value) === '[object Error]') {
      const error = value as Error;
      const stack = error.stack?.startsWith(`${error.name}: ${error.message}`) === true ? error.stack : `${error.name}: ${error.message}\n${error.stack ?? ''}`;
      return { e: { n: error.name, m: error.message, s: stack } };
    }
    if (tagOf(value) === '[object Date]') return { d: (value as Date).toJSON() };
    if (tagOf(value) === '[object URL]') return { u: (value as URL).toJSON() };
    if (tagOf(value) === '[object RegExp]') return { r: { p: (value as RegExp).source, f: (value as RegExp).flags } };
    for (const [kind, constructor] of typed) {
      if (tagOf(value) === `[object ${(constructor as { name: string }).name}]`) {
        const view = value as ArrayBufferView;
        return { ta: { b: base64(new Uint8Array(view.buffer, view.byteOffset, view.byteLength)), k: kind } };
      }
    }
    if (tagOf(value) === '[object ArrayBuffer]') return { ab: { b: base64(new Uint8Array(value as ArrayBuffer)) } };
    const seen = visited.get(value);
    if (seen !== undefined) return { ref: seen };
    counter.last += 1;
    const id = counter.last;
    visited.set(value, id);
    if (tagOf(value) === '[object Map]') return { m: [...(value as Map<unknown, unknown>)].map(([key, item]) => ({ k: encode(key, visited, counter, dbName), v: encode(item, visited, counter, dbName) })), id };
    if (tagOf(value) === '[object Set]') return { s: [...(value as Set<unknown>)].map((item) => encode(item, visited, counter, dbName)), id };
    if (Array.isArray(value)) return { a: Array.from(value as unknown[], (item) => encode(item, visited, counter, dbName)), id };
    const tag = tagOf(value);
    const proto: unknown = Object.getPrototypeOf(value);
    if (tag !== '[object Object]' || (proto !== null && Object.getPrototypeOf(proto) !== null)) {
      throw new Error(`unsupported IndexedDB value ${tag} in database ${JSON.stringify(dbName)} on ${origin}`);
    }
    const fields: { k: string; v: unknown }[] = [];
    for (const name of Object.keys(value)) {
      let item: unknown;
      try {
        item = (value as Record<string, unknown>)[name];
      } catch {
        continue;
      }
      fields.push({ k: name, v: name === 'toJSON' && typeof item === 'function' ? { o: [], id: 0 } : encode(item, visited, counter, dbName) });
    }
    return { o: fields, id };
  };
  /**
   * Whether a value is a plain JSON tree throughout, which is kept as it is;
   * a value that holds or shares an object is not, nor an array with an empty
   * slot, which reads as `undefined` the way Playwright's serializer visits every index.
   */
  const plain = (value: unknown, seen: Set<object>): boolean => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
    if (typeof value !== 'object' || seen.has(value)) return false;
    const isArray = Array.isArray(value);
    if (!isArray) {
      const proto: unknown = Object.getPrototypeOf(value);
      if (tagOf(value) !== '[object Object]' || proto === null || Object.getPrototypeOf(proto) !== null) return false;
    }
    seen.add(value);
    return (isArray ? Array.from(value as unknown[]) : Object.values(value)).every((item: unknown) => plain(item, seen));
  };
  const keep = (value: unknown, raw: 'key' | 'value', encoded: 'keyEncoded' | 'valueEncoded', dbName: string): Record<string, unknown> =>
    plain(value, new Set()) ? { [raw]: value } : { [encoded]: encode(value, new Map(), { last: 0 }, dbName) };
  const ask = <T>(request: IDBRequest<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      request.addEventListener('success', () => resolve(request.result));
      request.addEventListener('error', () => reject(request.error ?? new Error('the IndexedDB request failed')));
    });
  const databases = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : undefined;
  if (databases === undefined) throw new Error('IndexedDB cannot list its databases in this browser');
  const indexedDBState = await Promise.all(
    databases.map(async (info) => {
      // `indexedDB.open('')` is a database like any other: only a missing name or version is an error.
      if (info.name === undefined || info.version === undefined) throw new Error('an IndexedDB database has no name or version');
      const dbName = info.name;
      const db = await ask(indexedDB.open(dbName));
      try {
        if (db.objectStoreNames.length === 0) return { name: dbName, version: db.version, stores: [] };
        const transaction = db.transaction([...db.objectStoreNames], 'readonly');
        const stores = await Promise.all(
          [...db.objectStoreNames].map(async (storeName) => {
            const store = transaction.objectStore(storeName);
            const keys = await ask(store.getAllKeys());
            const records = await Promise.all(
              keys.map(async (key) => ({
                ...(store.keyPath === null ? keep(key, 'key', 'keyEncoded', dbName) : {}),
                ...keep(await ask(store.get(key)), 'value', 'valueEncoded', dbName),
              })),
            );
            const indexes = [...store.indexNames].map((indexName) => {
              const index = store.index(indexName);
              return {
                name: index.name,
                ...(typeof index.keyPath === 'string' ? { keyPath: index.keyPath } : { keyPathArray: [...index.keyPath] }),
                multiEntry: index.multiEntry,
                unique: index.unique,
              };
            });
            return {
              name: storeName,
              records,
              indexes,
              autoIncrement: store.autoIncrement,
              ...(typeof store.keyPath === 'string' ? { keyPath: store.keyPath } : Array.isArray(store.keyPath) ? { keyPathArray: [...store.keyPath] } : {}),
            };
          }),
        );
        return { name: info.name, version: db.version, stores };
      } finally {
        db.close();
      }
    }),
  );
  return JSON.stringify({ origin, localStorage: localEntries, indexedDB: indexedDBState });
}

/**
 * Writes one origin's saved storage (`json`: `{ localStorage, indexedDB }`)
 * into this page, after clearing what the origin holds, as the web engine
 * restores it. False, writing nothing, when the page is not on `origin`.
 */
export async function restoreStorage(origin: string, json: string): Promise<boolean> {
  if (location.origin !== origin) return false;
  // oxlint-disable-next-line e2e/no-unchecked-json -- the engine's own snapshot, checked in Node before it was sent
  const state = JSON.parse(json) as {
    readonly localStorage?: readonly { readonly name: string; readonly value: string }[];
    readonly indexedDB?: readonly {
      readonly name: string;
      readonly version: number;
      readonly stores: readonly {
        readonly name: string;
        readonly autoIncrement: boolean;
        readonly keyPath?: string;
        readonly keyPathArray?: string[];
        readonly records: readonly Record<string, unknown>[];
        readonly indexes: readonly { readonly name: string; readonly keyPath?: string; readonly keyPathArray?: string[]; readonly multiEntry: boolean; readonly unique: boolean }[];
      }[];
    }[];
  };
  const typed: Record<string, new (buffer: ArrayBuffer) => unknown> = {
    i8: Int8Array,
    ui8: Uint8Array,
    ui8c: Uint8ClampedArray,
    i16: Int16Array,
    ui16: Uint16Array,
    i32: Int32Array,
    ui32: Uint32Array,
    f32: Float32Array,
    f64: Float64Array,
    bi64: BigInt64Array,
    bui64: BigUint64Array,
  };
  const bytes = (text: string): ArrayBuffer => {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
    return out.buffer;
  };
  /** The value Playwright's serialized form stands for (`parseEvaluationResultValue`). */
  const decode = (value: unknown, refs: Map<number, unknown>): unknown => {
    if (typeof value !== 'object' || value === null) return value;
    const form = value as Record<string, unknown>;
    if ('ref' in form) return refs.get(form['ref'] as number);
    if ('v' in form) return ({ undefined, null: null, NaN, Infinity, '-Infinity': -Infinity, '-0': -0 } as Record<string, unknown>)[form['v'] as string];
    if ('d' in form) return new Date(form['d'] as string);
    if ('u' in form) return new URL(form['u'] as string);
    if ('bi' in form) return BigInt(form['bi'] as string);
    if ('e' in form) {
      const { n, m, s } = form['e'] as { n: string; m: string; s: string };
      const error = new Error(m);
      error.name = n;
      error.stack = s;
      return error;
    }
    if ('r' in form) {
      const { p, f } = form['r'] as { p: string; f: string };
      return new RegExp(p, f);
    }
    if ('a' in form) {
      const array: unknown[] = [];
      refs.set(form['id'] as number, array);
      for (const item of form['a'] as unknown[]) array.push(decode(item, refs));
      return array;
    }
    if ('o' in form) {
      const object: Record<string, unknown> = {};
      refs.set(form['id'] as number, object);
      for (const { k, v } of form['o'] as { k: string; v: unknown }[]) {
        Object.defineProperty(object, k, { value: decode(v, refs), writable: true, enumerable: true, configurable: true });
      }
      return object;
    }
    if ('m' in form) {
      const map = new Map<unknown, unknown>();
      refs.set(form['id'] as number, map);
      for (const { k, v } of form['m'] as { k: unknown; v: unknown }[]) map.set(decode(k, refs), decode(v, refs));
      return map;
    }
    if ('s' in form) {
      const set = new Set<unknown>();
      refs.set(form['id'] as number, set);
      for (const item of form['s'] as unknown[]) set.add(decode(item, refs));
      return set;
    }
    if ('ta' in form) {
      const { b, k } = form['ta'] as { b: string; k: string };
      const constructor = typed[k];
      return constructor === undefined ? undefined : new constructor(bytes(b));
    }
    if ('ab' in form) return bytes((form['ab'] as { b: string }).b);
    return value;
  };
  const ask = <T>(request: IDBRequest<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      request.addEventListener('success', () => resolve(request.result));
      request.addEventListener('error', () => reject(request.error ?? new Error('the IndexedDB request failed')));
    });
  for (const existing of typeof indexedDB.databases === 'function' ? await indexedDB.databases() : []) {
    if (existing.name !== undefined) indexedDB.deleteDatabase(existing.name);
  }
  await Promise.all(
    (state.indexedDB ?? []).map(async (info) => {
      const opening = indexedDB.open(info.name, info.version);
      opening.addEventListener('upgradeneeded', () => {
        const db = opening.result;
        for (const store of info.stores) {
          const created = db.createObjectStore(store.name, { autoIncrement: store.autoIncrement, keyPath: store.keyPathArray ?? store.keyPath ?? null });
          for (const index of store.indexes) created.createIndex(index.name, index.keyPathArray ?? index.keyPath ?? '', { unique: index.unique, multiEntry: index.multiEntry });
        }
      });
      const db = await ask(opening);
      try {
        if (db.objectStoreNames.length === 0) return;
        const transaction = db.transaction([...db.objectStoreNames], 'readwrite');
        const committed = new Promise<void>((resolve, reject) => {
          transaction.addEventListener('complete', () => resolve());
          transaction.addEventListener('abort', () => reject(transaction.error ?? new Error('the IndexedDB transaction aborted')));
          transaction.addEventListener('error', () => reject(transaction.error ?? new Error('the IndexedDB transaction failed')));
        });
        await Promise.all([
          committed,
          ...info.stores.map(async (store) => {
            const objects = transaction.objectStore(store.name);
            await Promise.all(
              store.records.map(async (record) => {
                const value = 'value' in record ? record['value'] : decode(record['valueEncoded'], new Map());
                const key = 'key' in record ? record['key'] : record['keyEncoded'] === undefined ? undefined : decode(record['keyEncoded'], new Map());
                await ask(key === undefined ? objects.add(value) : objects.add(value, key as IDBValidKey));
              }),
            );
          }),
        ]);
      } finally {
        db.close();
      }
    }),
  );
  sessionStorage.clear();
  localStorage.clear();
  for (const { name, value } of state.localStorage ?? []) localStorage.setItem(name, value);
  return true;
}
