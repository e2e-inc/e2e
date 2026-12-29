import { ConfigurationError } from '@e2e-dev/core/engine';
import { errorFields, errorFrom, isUnsafeKey } from './wire.ts';

type Packed = null | boolean | number | string | { u: true } | { f: string } | { x: true } | { d: number } | { r: [string, string] } | { b: string } | { i: string } | { c: number } | { e: ReturnType<typeof errorFields> } | { a: Packed[] } | { o: Record<string, Packed> };

function isProvider(value: object): boolean {
  const candidate = value as Record<string, unknown>;
  return typeof candidate['name'] === 'string' && typeof candidate['acquire'] === 'function' && typeof candidate['release'] === 'function';
}

export function packOptions(value: unknown, path = 'options', lenient = false, inside: readonly unknown[] = []): Packed {
  if (value === undefined) return { u: true };
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return value;
  if (typeof value === 'bigint') return { i: String(value) };
  if (typeof value === 'function') return lenient ? { x: true } : { f: String(value) };
  if (value instanceof Date) return { d: value.getTime() };
  if (value instanceof RegExp) return { r: [value.source, value.flags] };
  if (value instanceof Uint8Array) return { b: Buffer.from(value).toString('base64') };
  if (value instanceof Error) return { e: errorFields(value) };
  const above = inside.indexOf(value);
  if (above >= 0) return { c: above };
  const within = [...inside, value];
  if (Array.isArray(value)) return { a: value.map((item, index) => packOptions(item, `${path}[${index}]`, lenient, within)) };
  const prototype: unknown = typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
  if (typeof value !== 'object' || (!lenient && prototype !== Object.prototype && prototype !== null)) {
    const kind = typeof value === 'object' ? ((prototype as { constructor?: { name?: string } }).constructor?.name ?? 'object') : typeof value;
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `remote() cannot send ${path} to the host: it is a ${kind}, and only plain data, dates, regular expressions, bytes, errors and functions cross. To use one, give serveEngine() a factory that creates it on the host`,
    );
  }
  if (!lenient && isProvider(value)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `remote() cannot send ${path} to the host: it is a provider whose functions run on the host. To use one, give serveEngine() a factory that creates it on the host`,
    );
  }
  return { o: Object.fromEntries(Object.entries(value).map(([key, item]) => [key, packOptions(item, `${path}.${key}`, lenient, within)])) };
}

export function unpackOptions(packed: unknown, path = 'options', inside: readonly object[] = []): unknown {
  if (packed === null || typeof packed === 'boolean' || typeof packed === 'number' || typeof packed === 'string') return packed;
  const entries: [string, unknown][] = typeof packed === 'object' ? Object.entries(packed) : [];
  const [kind, body] = entries.length === 1 ? entries[0]! : [];
  if (kind === 'u') return undefined;
  if (kind === 'f' && typeof body === 'string') return unreadable(body, path);
  if (kind === 'x') return absent(path);
  if (kind === 'i' && typeof body === 'string' && /^-?\d+$/.test(body)) return BigInt(body);
  if (kind === 'c' && typeof body === 'number' && inside[body] !== undefined) return inside[body];
  if (kind === 'd' && typeof body === 'number') return new Date(body);
  if (kind === 'r' && Array.isArray(body) && body.length === 2 && body.every((part) => typeof part === 'string')) {
    try {
      return new RegExp(body[0] as string, body[1] as string);
    } catch {
      throw new ConfigurationError('INVALID_CONFIG', `Invalid remote engine ${path}`);
    }
  }
  if (kind === 'b' && typeof body === 'string') return new Uint8Array(Buffer.from(body, 'base64'));
  if (kind === 'e') return errorFrom(body);
  if (kind === 'a' && Array.isArray(body)) {
    const list: unknown[] = [];
    for (const [index, item] of body.entries()) list.push(unpackOptions(item, `${path}[${index}]`, [...inside, list]));
    return list;
  }
  if (kind === 'o' && typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const record: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(body)) {
      if (!isUnsafeKey(key)) record[key] = unpackOptions(item, `${path}.${key}`, [...inside, record]);
    }
    return record;
  }
  throw new ConfigurationError('INVALID_CONFIG', `Invalid remote engine ${path}`);
}

export function appPathOf(options: unknown): string | undefined {
  const app = (options as { app?: { appPath?: unknown } } | undefined)?.app;
  return typeof app?.appPath === 'string' ? app.appPath : undefined;
}

export function withAppPath(options: unknown, path: string | undefined): unknown {
  const { app, ...rest } = options as { app: { appPath?: unknown } };
  const { appPath: _appPath, ...kept } = app;
  return { ...rest, app: { ...kept, ...(path !== undefined && { appPath: path }) } };
}

function absent(path: string): () => never {
  return () => {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `The engine called ${path}, a function of a runner service. A service's functions stay on the runner: a remote host is given only the service's data`,
    );
  };
}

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
