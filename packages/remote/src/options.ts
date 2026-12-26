/**
 * How the options a runner's config gives `remote()` cross to the host, which
 * calls its own copy of the engine factory with them, and how the overrides
 * of one launch do. Plain data, dates and regular expressions cross by
 * value. A function crosses as its source: the host gets a function it can
 * read (`toString()`, as an engine reads a script it will run in the app) and
 * cannot call, since the runner's closure is not there. Anything else, such
 * as a class instance, fails where the config loads.
 */
import { ConfigurationError } from '@e2e-dev/core/engine';
import { isUnsafeKey } from './wire.ts';

/** One option value as it crosses: a primitive, or a single-key wrapper naming what to rebuild. */
type Packed = null | boolean | number | string | { u: true } | { f: string } | { d: number } | { r: [string, string] } | { a: Packed[] } | { o: Record<string, Packed> };

/** Runner side: `value` as the host can rebuild it. `path` names it in the error for one that cannot cross. */
export function packOptions(value: unknown, path = 'options'): Packed {
  if (value === undefined) return { u: true };
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return value;
  if (typeof value === 'function') return { f: String(value) };
  if (value instanceof Date) return { d: value.getTime() };
  if (value instanceof RegExp) return { r: [value.source, value.flags] };
  if (Array.isArray(value)) return { a: value.map((item, index) => packOptions(item, `${path}[${index}]`)) };
  const prototype: unknown = typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
  if (typeof value !== 'object' || (prototype !== Object.prototype && prototype !== null)) {
    const kind = typeof value === 'object' ? ((prototype as { constructor?: { name?: string } }).constructor?.name ?? 'object') : typeof value;
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `remote() cannot send ${path} to the host: it is a ${kind}, and only plain data, dates, regular expressions and functions cross. To use one, give serveEngine() a factory that creates it on the host`,
    );
  }
  return { o: Object.fromEntries(Object.entries(value).map(([key, item]) => [key, packOptions(item, `${path}.${key}`)])) };
}

/** Host side: the value a runner packed. It comes off the wire, so every shape is checked. */
export function unpackOptions(packed: unknown, path = 'options'): unknown {
  if (packed === null || typeof packed === 'boolean' || typeof packed === 'number' || typeof packed === 'string') return packed;
  const entries = typeof packed === 'object' ? Object.entries(packed) : [];
  const [kind, body] = entries.length === 1 ? entries[0]! : [];
  if (kind === 'u') return undefined;
  if (kind === 'f' && typeof body === 'string') return unreadable(body, path);
  if (kind === 'd' && typeof body === 'number') return new Date(body);
  if (kind === 'r' && Array.isArray(body) && body.length === 2 && body.every((part) => typeof part === 'string')) {
    try {
      return new RegExp(body[0] as string, body[1] as string);
    } catch {
      throw new ConfigurationError('INVALID_CONFIG', `Invalid remote engine ${path}`);
    }
  }
  if (kind === 'a' && Array.isArray(body)) return body.map((item, index) => unpackOptions(item, `${path}[${index}]`));
  if (kind === 'o' && typeof body === 'object' && body !== null && !Array.isArray(body)) {
    // A key that reaches the prototype machinery is dropped: no engine option is named so, and the host merges what it gets.
    return Object.fromEntries(Object.entries(body).filter(([key]) => !isUnsafeKey(key)).map(([key, item]) => [key, unpackOptions(item, `${path}.${key}`)]));
  }
  throw new ConfigurationError('INVALID_CONFIG', `Invalid remote engine ${path}`);
}

/** A stand-in for a runner's function: its source, and nothing to call. */
function unreadable(source: string, path: string): () => never {
  const stub = (): never => {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `remote() ${path} is a function the engine calls, and a runner's function cannot run on the host. To use one, give serveEngine() a factory that sets it on the host`,
    );
  };
  stub.toString = () => source;
  return stub;
}
