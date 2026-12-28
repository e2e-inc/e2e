import { resolve } from 'node:path';
import { callAborted, EngineError, isSecret, raceAbort, TestError, type EngineCall, type EngineSessionHandle } from '@e2e-dev/core/engine';
import type { SessionFiles } from './channel.ts';

const methods = [
  'observe',
  'locate',
  'perform',
  'performAt',
  'measureViewportIntersection',
  'info',
  'navigate',
  'back',
  'resize',
  'openApp',
  'closeApp',
  'reset',
  'flush',
] as const;
const groups = {
  keyboard: ['type', 'press', 'dismiss'],
  screens: ['list', 'focus', 'close', 'open', 'url', 'title'],
  storage: ['get', 'set'],
  artifacts: ['screenshot', 'startVideo', 'stopVideo'],
} as const;
const facts = ['baseUrl', 'actions', 'pointerActions', 'logs', 'errors', 'domClasses'] as const;
const reads = new Set([
  'observe',
  'locate',
  'measureViewportIntersection',
  'info',
  'screens.list',
  'screens.url',
  'screens.title',
  'storage.get',
  'artifacts.screenshot',
]);

export interface Manifest {
  facts: Pick<EngineSessionHandle, (typeof facts)[number]>;
  operations: string[];
}

export interface Ahead {
  info?: Readonly<Record<string, string>>;
}

const aheadMs = 1000;

export async function readAhead(
  calls: ReturnType<typeof expose>['calls'],
  closed: AbortSignal,
  deadline: number | undefined,
): Promise<Ahead> {
  const info = calls.get('info');
  if (!info) return {};
  const wait = Math.min(aheadMs, deadline === undefined ? aheadMs : Math.max(0, (deadline - Date.now()) / 2));
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(new EngineError('OPERATION_TIMEOUT', 'Timed out', { retryable: false })), wait).unref();
  const signal = AbortSignal.any([closed, late.signal]);
  try {
    const read = await raceAbort(async () => info({ signal, timeoutMs: wait, origin: 'test' }), signal, 'reading handle facts');
    return { info: read as NonNullable<Ahead['info']> };
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

export function expose(handle: EngineSessionHandle) {
  const calls = new Map<string, (...args: unknown[]) => unknown>();
  function bind(owner: object, names: readonly string[], prefix = '') {
    for (const name of names) {
      const member: unknown = Reflect.get(owner, name);
      if (typeof member === 'function') calls.set(prefix + name, (...args: unknown[]): unknown => Reflect.apply(member, owner, args));
    }
  }
  bind(handle, methods);
  for (const [name, names] of Object.entries(groups)) {
    const group = handle[name as keyof typeof groups];
    if (group) bind(group, names, name + '.');
  }
  const manifest: Manifest = {
    facts: Object.fromEntries(facts.filter((key) => handle[key] !== undefined).map((key) => [key, handle[key]])),
    operations: [...calls.keys()],
  };
  return { manifest, calls };
}

function uncrossable(value: unknown, name: string, path: readonly object[] = []): string | undefined {
  if (typeof value === 'function' || typeof value === 'symbol') return `${name}: a ${typeof value}`;
  if (typeof value !== 'object' || value === null || isSecret(value)) return undefined;
  if (path.includes(value)) return `${name}: an object that contains itself`;
  if ([Blob, Uint8Array, Date, RegExp, URL, Error].some((kind) => value instanceof kind)) return undefined;
  const within = [...path, value];
  const inner = (entries: Iterable<readonly [string | number, unknown]>) => {
    for (const [key, item] of entries) {
      const found = uncrossable(item, typeof key === 'number' ? `${name}[${key}]` : `${name}.${key}`, within);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  if (Array.isArray(value)) return inner(value.entries());
  if (value instanceof Map) return inner([...value].flat().entries());
  if (value instanceof Set) return inner([...value].entries());
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return `${name}: a ${(prototype as { constructor?: { name?: string } }).constructor?.name ?? 'class'} instance`;
  }
  return inner(Object.entries(value));
}

export function proxy(
  manifest: Manifest,
  files: SessionFiles,
  projectRoot: string,
  invoke: (method: string, args: unknown[], call: EngineCall, mutation: boolean) => Promise<unknown>,
): Omit<EngineSessionHandle, 'dispose'> {
  const result: Record<string, unknown> = {};
  for (const key of facts) if (manifest.facts[key] !== undefined) result[key] = manifest.facts[key];
  for (const method of manifest.operations) {
    const [first, second] = method.split('.');
    const group = first as keyof typeof groups;
    const root = (methods as readonly string[]).includes(method);
    const nested =
      Object.hasOwn(groups, group) &&
      second &&
      (groups[group] as readonly string[]).includes(second) &&
      method === group + '.' + second;
    if (!root && !nested) {
      throw new EngineError('INVALID_STATE', 'Invalid remote capability', { retryable: false });
    }
    const owner = root ? result : ((result[group] ??= {}) as Record<string, unknown>);
    owner[second ?? method] = async (...args: unknown[]) => {
      const call = args.pop() as EngineCall;
      for (const [index, arg] of args.entries()) {
        const found = uncrossable(arg, `${method}(argument ${index + 1})`);
        if (found !== undefined) {
          throw new EngineError('UNSUPPORTED_CAPABILITY', `${found} cannot cross to a remote target`, { retryable: false });
        }
      }
      return invoke(method, args, call, !reads.has(method));
    };
  }
  const handle = result as Omit<EngineSessionHandle, 'dispose'>;
  const perform = handle.perform;
  if (perform) {
    handle.perform = async (ref, action, call) => {
      if (action.kind !== 'setInputFiles') return perform(ref, action, call);
      const deadline = Date.now() + call.timeoutMs;
      const signal = AbortSignal.any([call.signal, AbortSignal.timeout(Math.max(0, Math.ceil(call.timeoutMs)))]);
      const paths: string[] = [];
      for (const file of action.paths) {
        try {
          paths.push(await files.send(resolve(projectRoot, file), { signal }));
        } catch (error) {
          if (signal.aborted) throw callAborted(signal, 'Uploading input files');
          if (!(error instanceof TestError) || error.code !== 'INVALID_ARGUMENT') throw error;
          throw new TestError(
            'INVALID_ARGUMENT',
            'setInputFiles path does not exist or is under a directory the runner cannot search: ' + error.message,
          );
        }
      }
      return perform(ref, { ...action, paths }, { ...call, signal, timeoutMs: Math.max(0, deadline - Date.now()) });
    };
  }
  return handle;
}
