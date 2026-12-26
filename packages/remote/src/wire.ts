import type {
  EngineEvent,
  EngineProvisionOptions,
  EngineStartOptions,
  EngineLaunchOptions,
  EngineDisposeOptions,
  EngineCall,
} from '@e2e-dev/core/engine';
import type { JsonValue } from '@e2e-dev/core/engine';
import type { Message } from './peer.ts';

import {
  ConfigurationError,
  InfrastructureError,
  TestError,
  isE2EError,
  isSecret,
  EngineError,
  isTimeoutReason,
  type Engine,
} from '@e2e-dev/core/engine';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
export const protocol = 7;
/** How long a host keeps a lease nobody asks about. */
export const defaultLeaseMs = 30_000;
/** The longest a host leaves a request unanswered. Proxies commonly cap a response at 15 s or more. */
export const maxHoldMs = 5000;
export const openMs = 8000;
/** The same on every request of a run, so a load balancer can send them all to one host. */
export const leaseHeader = 'x-e2e-lease';
/** Which of the run's connections (its coordinator or one worker) is asking. */
export const connectionHeader = 'x-run';
/** The number of the last host message the runner processed. */
export const afterHeader = 'x-e2e-after';
/** Attachments the runner has in full, so the host can let go of them. */
export const freedHeader = 'x-e2e-freed';
/** On a request whose body was sent ahead in parts: the transfer they belong to and how many there are, as `id:count`. */
export const partsHeader = 'x-e2e-parts';
/** The sha256 of a build or file, in hex: of the one a runner asks about, or of the body it sends. */
export const digestHeader = 'x-e2e-digest';
/** The name a build takes in the runner's project, URI-encoded. Its archive carries only the last component. */
export const buildHeader = 'x-e2e-build';
/**
 * The most a runner puts in the body of one request. A stock nginx refuses a
 * body over 1 MB, so anything larger crosses in parts of this size.
 */
export const partBytes = 512 * 1024;

/** The versions of this package and of the core it runs on, which a host reports before any runner says hello. */
export function packages() {
  return {
    remoteVersion: require('../package.json').version as string,
    coreVersion: require(join(dirname(require.resolve('@e2e-dev/core/engine')), '../../package.json'))
      .version as string,
  };
}

/** Identify both the wire format and the exact implementation behind the proxy. */
export function hello(engine: Engine) {
  return { protocol, name: engine.name, version: engine.version, platform: engine.platform, ...packages() };
}

export type Hello = ReturnType<typeof hello>;

/** Reject incompatible peers before allocating any resources. */
export function check(engine: Engine, peer: Hello, runner = false) {
  const own = { protocol, name: engine.name, version: engine.version, platform: engine.platform };
  for (const [field, expected] of Object.entries(own)) {
    const actual = peer[field as keyof Hello];
    if (expected !== actual) {
      const [hostValue, runnerValue] = runner ? [actual, expected] : [expected, actual];
      // An engine that takes its platform from the machine it runs on names a different one on each side.
      const hint = field === 'platform' ? `. Set the platform in the options of remote(), so both sides are given the same one` : '';
      throw new Error(`Remote ${field} mismatch (host ${hostValue}, runner ${runnerValue})${hint}`);
    }
  }
}

/** Keep invalid credentials out of Node's header validation diagnostics. */
export function bearer(token: string) {
  if (typeof token !== 'string' || !/^[!-~]+$/.test(token)) throw new Error('A non-empty bearer token is required');
  return 'Bearer ' + token;
}

/** Preserve the contract error taxonomy: an abort reason that is no error of ours becomes one. */
export function failure(reason: unknown) {
  if (reason instanceof Error && (reason.name === 'EngineError' || isE2EError(reason))) return reason;
  if (isTimeoutReason(reason)) return new EngineError('OPERATION_TIMEOUT', 'Timed out', { retryable: false });
  return reason instanceof Error ? reason : new Error(String(reason));
}

/** Keys that reach an object's prototype machinery. A record off the wire never keeps one. */
const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** Whether `key` must not become a key of an object rebuilt from the wire. */
export function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key);
}

/** An object of the entries whose key is safe to keep. */
function record(entries: readonly (readonly [string, unknown])[]): Record<string, unknown> {
  return Object.fromEntries(entries.filter(([key]) => !isUnsafeKey(key)));
}

/** An error as it crosses: plain JSON, built by `errorFields` and read by `errorFrom`. */
type ErrorFields = { [key: string]: JsonValue };

/** How many causes deep an error crosses. */
const MAX_CAUSES = 5;
/** How much of the other machine's stack an error carries. */
const MAX_STACK_FRAMES = 30;
const MAX_TEXT = 16_384;

/** The plain facts of a failure's `details`: text, numbers, and flags under safe keys. */
function plainDetails(details: unknown, clean: (text: string) => string): { [key: string]: string | number | boolean } | undefined {
  if (typeof details !== 'object' || details === null) return undefined;
  const kept: { [key: string]: string | number | boolean } = {};
  for (const [key, value] of Object.entries(details)) {
    if (isUnsafeKey(key)) continue;
    if (typeof value === 'string') kept[key] = clean(value).slice(0, MAX_TEXT);
    else if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) kept[key] = value;
  }
  return Object.keys(kept).length === 0 ? undefined : kept;
}

/** The frames of `stack`, without the lines that repeat the message. */
function frames(stack: unknown, clean: (text: string) => string): string | undefined {
  if (typeof stack !== 'string') return undefined;
  const lines = stack.split('\n').filter((line) => /^\s+at /.test(line)).slice(0, MAX_STACK_FRAMES);
  return lines.length === 0 ? undefined : clean(lines.join('\n')).slice(0, MAX_TEXT);
}

/**
 * What `error` is on the other machine: its name and message, the class and
 * code of an `EngineError` or a runner error with its `details`, the `code`
 * any other error has, the frames of its stack, and its causes,
 * `MAX_CAUSES` deep. `clean` passes over every text, to redact it.
 */
export function errorFields(error: Error, clean: (text: string) => string = (text) => text, depth = 0): ErrorFields {
  const fields: ErrorFields = { name: clean(String(error.name)), message: clean(String(error.message)) };
  const code: unknown = 'code' in error ? error.code : undefined;
  const retryable = 'retryable' in error && error.retryable === true;
  if (error.name === 'EngineError' && typeof code === 'string') {
    Object.assign(fields, { kind: 'engine', code, retryable });
  } else if (isE2EError(error)) {
    const details = plainDetails(error.details, clean);
    Object.assign(fields, { kind: error.category, code: error.code, retryable, ...(details === undefined ? {} : { details }) });
  } else if (typeof code === 'string') {
    fields['code'] = clean(code);
  }
  const stack = frames(error.stack, clean);
  if (stack !== undefined) fields['stack'] = stack;
  const { cause } = error;
  if (depth < MAX_CAUSES) {
    if (cause instanceof Error) fields['cause'] = errorFields(cause, clean, depth + 1);
    else if (typeof cause === 'string') fields['cause'] = clean(cause).slice(0, MAX_TEXT);
  }
  return fields;
}

/**
 * The error `fields` describe, off the wire: an `EngineError`, `TestError`,
 * `ConfigurationError`, or `InfrastructureError` with its code where it was
 * one, else an `Error` of the same name. Its stack is this machine's, so it
 * points at the code that made the call, followed by the frames of the
 * machine that threw it.
 */
export function errorFrom(fields: unknown, depth = 0): Error {
  const item = (typeof fields === 'object' && fields !== null ? fields : {}) as { readonly [key: string]: unknown };
  const message = String(item['message'] ?? '');
  const code = typeof item['code'] === 'string' ? item['code'] : undefined;
  const retryable = item['retryable'] === true;
  const sent = item['cause'];
  let cause: unknown;
  if (depth < MAX_CAUSES && sent !== undefined) cause = typeof sent === 'string' ? sent : errorFrom(sent, depth + 1);
  const details = plainDetails(item['details'], (text) => text);
  const options = { ...(cause === undefined ? {} : { cause }), ...(details === undefined ? {} : { details }) };
  const error = classified(item['kind'], code, message, retryable, options) ?? named(String(item['name'] ?? 'Error'), code, message, cause);
  const remote = frames(item['stack'], (text) => text);
  if (remote !== undefined) error.stack = `${error.stack ?? `${error.name}: ${message}`}\nRemote stack:\n${remote}`;
  return error;
}

/** The error of a class this package can build for `kind`, or undefined for any other. */
function classified(kind: unknown, code: string | undefined, message: string, retryable: boolean, options: { cause?: unknown; details?: { [key: string]: string | number | boolean } }): Error | undefined {
  if (code === undefined) return undefined;
  switch (kind) {
    case 'engine':
      return new EngineError(code as EngineError['code'], message, { retryable, ...(options.cause === undefined ? {} : { cause: options.cause }) });
    case 'test':
      return new TestError(code, message, { retryable, ...options });
    case 'configuration':
      return new ConfigurationError(code, message, options);
    case 'infrastructure':
      return new InfrastructureError(code, message, options);
    default:
      return undefined;
  }
}

/** An `Error` called `name`, with the `code` it had, such as Node's `ENOENT`. */
function named(name: string, code: string | undefined, message: string, cause: unknown): Error {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.name = name;
  if (code !== undefined) Object.defineProperty(error, 'code', { value: code, enumerable: true, writable: true, configurable: true });
  return error;
}

/** Encode special values separately from user objects, including objects with tag-like keys. */
function pack(value: unknown, token: string, register?: (blob: Blob) => string): unknown {
  if (value === undefined) return { $: 'undefined' };
  if (typeof value === 'number' && !Number.isFinite(value)) return { $: 'number', value: String(value) };
  if (!value || typeof value !== 'object') return value;
  if (isSecret(value)) throw new ConfigurationError('POLICY_DENIED', 'a secret cannot be sent to a remote host');
  if (value instanceof Blob) {
    if (!register) throw new Error('Unexpected binary input');
    return { $: 'blob', type: value.type, id: register(value), size: value.size };
  }
  if (value instanceof Uint8Array) return { $: 'bytes', bytes: Buffer.from(value).toString('base64') };
  if (value instanceof Error) return { $: 'error', ...errorFields(value, (text) => text.replaceAll(token, '[redacted]')) };
  if (Array.isArray(value)) return value.map((item) => pack(item, token, register));
  const entries = Object.entries(value).map(([key, item]) => [key, pack(item, token, register)]);
  return Object.hasOwn(value, '$') ? { $: 'entries', entries } : Object.fromEntries(entries);
}

/** Serialize a single newline-delimited message. */
export function encode(value: unknown, token: string, register?: (blob: Blob) => string) {
  return JSON.stringify(pack(value, token, register)) + '\n';
}

/** Rebuild binary and error values after parsing a frame. */
function unpack(value: unknown, binary?: (id: string, type: string, size: number) => Blob): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => unpack(item, binary));
  const item = value as Record<string, unknown>;
  switch (item.$) {
    case 'undefined':
      return undefined;
    case 'number':
      return Number(item.value);
    case 'blob':
      if (!binary) throw new Error('Unexpected remote binary');
      return binary(String(item.id), String(item.type), Number(item.size));
    case 'bytes':
      return new Uint8Array(Buffer.from(String(item.bytes), 'base64'));
    case 'error':
      return errorFrom(item);
    case 'entries':
      return record((item.entries as [string, unknown][]).map(([key, v]) => [key, unpack(v, binary)]));
    default:
      return record(Object.entries(item).map(([key, v]) => [key, unpack(v, binary)]));
  }
}

/** Decode the private protocol at its HTTP boundary. */
export function decode<T>(line: string, binary?: (id: string, type: string, size: number) => Blob): T {
  return unpack(JSON.parse(line), binary) as T;
}

/** A disconnected mutation cannot be safely repeated. */
export function disconnected(mutation: boolean) {
  return new EngineError(
    mutation ? 'ACTION_MAY_HAVE_COMMITTED' : 'ENGINE_FAILURE',
    mutation ? 'Remote connection lost. The action may have committed.' : 'Remote connection lost.',
    { retryable: false },
  );
}

export type Frame =
  | { kind: 'channel'; session: string; message: Message }
  | { kind: 'event'; id: string; operation?: string; event: EngineEvent }
  | { kind: 'timing'; id: string; phase: string; duration: number }
  | { kind: 'done'; id: string; result?: unknown; error?: Error };

/** First line of every exchange. Frames `from + 1`, `from + 2`, ... follow, one per line. */
export interface Batch {
  /** The host's clock when it answered. */
  at: number;
  from: number;
  /** The lease ended, so nothing follows. */
  gone?: boolean;
}

/** The host's answer to a runner that opened a lease. */
export interface Ready {
  at: number;
  uploads: boolean;
  host: Hello;
  leaseMs: number;
  holdMs: number;
}

export interface Ticket {
  owner: string;
  index: number;
  /** The owner's lease header value, so its workers reach the same host. */
  route: string;
}

export interface Command {
  id: string;
  session?: string;
  runtime?: string;
  /** On the host's clock, which the runner learns from every answer. */
  deadline?: number;
  /** The operation's place in the order the test started things on this session. */
  seq?: number;

  message?: Message;
  reason?: Error;
  reuse?: boolean;
  timing?: boolean;
  reservations?: boolean;
  args?: unknown[];
  options?: Omit<
    EngineProvisionOptions | EngineStartOptions<unknown> | EngineLaunchOptions | EngineDisposeOptions | EngineCall,
    'signal'
  >;
}

/** Resolve attachments before publishing a frame to the engine caller. */
export async function receive<T>(
  line: string,
  download: (id: string, type: string, size: number) => Promise<Blob>,
): Promise<T> {
  const raw: unknown = JSON.parse(line);
  const files = new Map<string, Blob>();
  const pending: Promise<void>[] = [];
  const value = unpack(raw, (id, type, size) => {
    pending.push(
      download(id, type, size).then((blob) => {
        files.set(id, blob);
      }),
    );
    return new Blob();
  });
  if (!pending.length) return value as T;
  await Promise.all(pending);
  return unpack(raw, (id) => files.get(id)!) as T;
}
