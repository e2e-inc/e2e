import { resolve } from 'node:path';
import { callAborted, EngineError, raceAbort, TestError, type EngineCall, type EngineSessionHandle } from '@e2e-dev/core/engine';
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
const facts = ['actions', 'pointerActions', 'logs', 'errors', 'domClasses'] as const;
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

/** What the host read before the runner asked, which saves the runner the request. */
export interface Ahead {
  info?: Readonly<Record<string, string>>;
}

/** How long a reply waits for what it reads ahead. Past it the runner asks as it always did. */
const aheadMs = 1000;

/**
 * Makes the read the harness makes next: the handle's facts, once a session
 * opens and once a flush ends. It is a read, so making it early changes
 * nothing in the app, and the runner drops it when anything else ran on the
 * session meanwhile. A read slower than the reply waits for is aborted, so
 * none runs beside the operation the runner sends next.
 */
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
    // An engine that does not watch its signal is not waited for either.
    const read = await raceAbort(async () => info({ signal, timeoutMs: wait, origin: 'test' }), signal, 'reading handle facts');
    return { info: read as NonNullable<Ahead['info']> };
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

/** Bind only contract methods, never arbitrary properties named by a request. */
export function expose(handle: EngineSessionHandle) {
  const calls = new Map<string, (...args: unknown[]) => unknown>();
  /** Keep the original receiver for engines implemented as classes. */
  function bind(owner: object, names: readonly string[], prefix = '') {
    for (const name of names) {
      const member = Reflect.get(owner, name);
      if (typeof member === 'function') calls.set(prefix + name, member.bind(owner));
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

/** Omit absent members so core grades the same surface on both machines. */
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
    owner[second ?? method] = (...args: unknown[]) => {
      const call = args.pop() as EngineCall;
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
