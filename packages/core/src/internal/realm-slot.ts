import { createRequire } from 'node:module';
import path from 'node:path';
import { ConfigurationError } from './error-classes.ts';

/**
 * Typed accessor for a `Symbol.for` slot on a host object. A project can load
 * a copy of e2e other than the runner's (a second install, a linked checkout,
 * a fresh module registry under a test runner), so runner-owned instances are
 * shared through registry symbols instead of module state. All unsafe reads
 * live here; call sites stay fully typed.
 *
 * Every slot's shape is one version's, so copies of two versions refuse to
 * share a process: the first copy records its version below, and a copy of
 * another version throws as it loads. `e2e` and `@e2e-dev/core` release at
 * one version, so this module, which both reach, covers both.
 */
export interface RealmSlot<T> {
  set(host: object, value: T): void;
  get(host: unknown): T | undefined;
  delete(host: object): void;
}

export function realmSlot<T>(key: string | symbol): RealmSlot<T> {
  const symbol = typeof key === 'symbol' ? key : Symbol.for(key);
  return {
    set(host, value) {
      Object.defineProperty(host, symbol, {
        value,
        enumerable: false,
        configurable: true,
        writable: false,
      });
    },
    get(host) {
      if ((typeof host !== 'object' || host === null) && typeof host !== 'function') {
        return undefined;
      }
      return (host as Record<PropertyKey, unknown>)[symbol] as T | undefined;
    },
    delete(host) {
      delete (host as Record<PropertyKey, unknown>)[symbol];
    },
  };
}

interface LoadedCopy {
  readonly version: string;
  readonly root: string;
}

function claimVersion(): void {
  let loaded: LoadedCopy;
  try {
    const require = createRequire(import.meta.url);
    const manifest = require.resolve('../../package.json');
    const read = require(manifest) as { name?: unknown; version?: unknown };
    if (read.name !== '@e2e-dev/core' || typeof read.version !== 'string') return;
    loaded = { version: read.version, root: path.dirname(manifest) };
  } catch {
    // A bundle has no manifest beside it to read.
    return;
  }
  const slot = realmSlot<LoadedCopy>('e2e.loadedVersion.v1');
  const first = slot.get(process);
  if (first === undefined) slot.set(process, loaded);
  else if (first.version !== loaded.version) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `@e2e-dev/core ${loaded.version} (${loaded.root}) was loaded into a process that already runs @e2e-dev/core ${first.version} (${first.root}). ` +
        "Install one version of e2e and @e2e-dev/core for the project and every package it loads (`npm ls e2e @e2e-dev/core` lists them), and run the project's own e2e" +
        ` (for e2e mcp, refresh ~/.e2e/engines with e2e@${first.version} @e2e-dev/core@${first.version}).`,
    );
  }
}

claimVersion();
