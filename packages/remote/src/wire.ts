import type { EngineEvent, JsonValue } from '@e2e-dev/core/engine';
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
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
export const protocol = 10;
export const defaultLeaseMs = 30_000;
export const maxHoldMs = 5000;
export const openMs = 8000;
export const leaseHeader = 'x-e2e-lease';
export const connectionHeader = 'x-run';
export const afterHeader = 'x-e2e-after';
export const freedHeader = 'x-e2e-freed';
export const partsHeader = 'x-e2e-parts';
export const digestHeader = 'x-e2e-digest';
export const buildHeader = 'x-e2e-build';
export const partBytes = 512 * 1024;
export const requestBytes = 16 * 1024 * 1024;
export const blobBytes = 64 * 1024 * 1024;

export function packages() {
  return {
    remoteVersion: (require('../package.json') as { version: string }).version,
    coreVersion: (require(join(dirname(require.resolve('@e2e-dev/core/engine')), '../../package.json')) as { version: string }).version,
  };
}

export function hello(engine: Engine) {
  return { protocol, name: engine.name, version: engine.version, platform: engine.platform, ...packages() };
}

export type Hello = ReturnType<typeof hello>;

export function check(engine: Engine, peer: Hello, runner = false) {
  const own = { protocol, name: engine.name, version: engine.version, platform: engine.platform };
  for (const [field, expected] of Object.entries(own)) {
    const actual = peer[field as keyof Hello];
    if (expected !== actual) {
      const [hostValue, runnerValue] = runner ? [actual, expected] : [expected, actual];
      const hint = field === 'platform' ? `. Set the platform in the options of remote(), so both sides are given the same one` : '';
      throw new Error(`Remote ${field} mismatch (host ${hostValue}, runner ${runnerValue})${hint}`);
    }
  }
}

export function bearer(token: string) {
  if (typeof token !== 'string' || !/^[!-~]+$/.test(token)) throw new Error('A non-empty bearer token is required');
  return 'Bearer ' + token;
}

export function secretProofs(engine: Engine, token: string): { name: string; proof: string }[] {
  return (engine.redactions?.() ?? []).flatMap(({ name, values }) =>
    values.map((value) => ({ name, proof: createHmac('sha256', token).update(value).digest('hex') })),
  );
}

export function failure(reason: unknown) {
  if (reason instanceof Error && (reason.name === 'EngineError' || isE2EError(reason))) return reason;
  if (isTimeoutReason(reason)) return new EngineError('OPERATION_TIMEOUT', 'Timed out', { retryable: false });
  return reason instanceof Error ? reason : new Error(String(reason));
}

export function isUnsafeKey(key: string): boolean {
  return key === '__proto__';
}

function record(entries: readonly (readonly [string, unknown])[]): Record<string, unknown> {
  return Object.fromEntries(entries.filter(([key]) => !isUnsafeKey(key)));
}

type ErrorFields = { [key: string]: JsonValue };

const MAX_CAUSES = 5;
const MAX_STACK_FRAMES = 30;
const MAX_TEXT = 16_384;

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

function frames(stack: unknown, clean: (text: string) => string): string | undefined {
  if (typeof stack !== 'string') return undefined;
  const lines = stack.split('\n').filter((line) => /^\s+at /.test(line)).slice(0, MAX_STACK_FRAMES);
  return lines.length === 0 ? undefined : clean(lines.join('\n')).slice(0, MAX_TEXT);
}

export function wireText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return String(value);
  return typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' ? String(value) : '';
}

export function errorFields(error: Error, clean: (text: string) => string = (text) => text, depth = 0): ErrorFields {
  const fields: ErrorFields = { name: clean(wireText(error.name)), message: clean(wireText(error.message)) };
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

export function errorFrom(fields: unknown, depth = 0): Error {
  const item = (typeof fields === 'object' && fields !== null ? fields : {}) as { readonly [key: string]: unknown };
  const message = wireText(item['message'] ?? '');
  const code = typeof item['code'] === 'string' ? item['code'] : undefined;
  const retryable = item['retryable'] === true;
  const sent = item['cause'];
  let cause: unknown;
  if (depth < MAX_CAUSES && sent !== undefined) cause = typeof sent === 'string' ? sent : errorFrom(sent, depth + 1);
  const details = plainDetails(item['details'], (text) => text);
  const options = { ...(cause === undefined ? {} : { cause }), ...(details === undefined ? {} : { details }) };
  const error = classified(item['kind'], code, message, retryable, options) ?? named(wireText(item['name'] ?? 'Error'), code, message, cause);
  const remote = frames(item['stack'], (text) => text);
  if (remote !== undefined) error.stack = `${error.stack ?? `${error.name}: ${message}`}\nRemote stack:\n${remote}`;
  return error;
}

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

function named(name: string, code: string | undefined, message: string, cause: unknown): Error {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.name = name;
  if (code !== undefined) Object.defineProperty(error, 'code', { value: code, enumerable: true, writable: true, configurable: true });
  return error;
}

function pack(value: unknown, token: string, register?: (blob: Blob) => string): unknown {
  if (value === undefined) return { $: 'undefined' };
  if (typeof value === 'number' && !Number.isFinite(value)) return { $: 'number', value: String(value) };
  if (typeof value === 'bigint') return { $: 'bigint', value: String(value) };
  if (!value || typeof value !== 'object') return value;
  if (isSecret(value)) throw new ConfigurationError('POLICY_DENIED', 'a secret cannot be sent to a remote host');
  if (value instanceof Blob) {
    if (!register) throw new Error('Unexpected binary input');
    return { $: 'blob', type: value.type, id: register(value), size: value.size };
  }
  if (value instanceof Uint8Array) return { $: 'bytes', bytes: Buffer.from(value).toString('base64') };
  if (value instanceof Error) return { $: 'error', ...errorFields(value, (text) => text.replaceAll(token, '[redacted]')) };
  if (Array.isArray(value)) return value.map((item) => pack(item, token, register));
  if (value instanceof Date) return { $: 'date', value: Number.isNaN(value.getTime()) ? null : value.getTime() };
  if (value instanceof RegExp) return { $: 'regexp', source: value.source, flags: value.flags };
  if (value instanceof URL) return { $: 'url', href: value.href };
  if (value instanceof Map) return { $: 'map', entries: [...value].map((entry) => pack(entry, token, register)) };
  if (value instanceof Set) return { $: 'set', values: [...value].map((item) => pack(item, token, register)) };
  const entries = Object.entries(value).map(([key, item]) => [key, pack(item, token, register)]);
  return Object.hasOwn(value, '$') ? { $: 'entries', entries } : Object.fromEntries(entries);
}

export function encode(value: unknown, token: string, register?: (blob: Blob) => string) {
  return JSON.stringify(pack(value, token, register)) + '\n';
}

function unpack(value: unknown, binary?: (id: string, type: string, size: number) => Blob): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => unpack(item, binary));
  const item = value as Record<string, unknown>;
  switch (item.$) {
    case 'undefined':
      return undefined;
    case 'number':
      return Number(item.value);
    case 'bigint':
      return BigInt(String(item.value));
    case 'date':
      return new Date(item.value === null ? Number.NaN : Number(item.value));
    case 'regexp':
      return new RegExp(String(item.source), String(item.flags));
    case 'url':
      return new URL(String(item.href));
    case 'map':
      return new Map((item.entries as unknown[]).map((entry) => unpack(entry, binary) as [unknown, unknown]));
    case 'set':
      return new Set((item.values as unknown[]).map((entry) => unpack(entry, binary)));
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

export function decode(line: string, binary?: (id: string, type: string, size: number) => Blob): unknown {
  return unpack(JSON.parse(line), binary);
}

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

export interface Batch {
  at: number;
  from: number;
  gone?: boolean;
}

export interface Ready {
  at: number;
  hostId: string;
  host: Hello;
  leaseMs: number;
  holdMs: number;
}

export interface Ticket {
  owner: string;
  index: number;
  route: string;
  run?: string;
  readonly retryMs?: number;
  readonly silentMs?: number;
  readonly lost?: string | undefined;
}

export interface Command {
  id: string;
  session?: string;
  runtime?: string;
  deadline?: number;
  seq?: number;

  message?: Message;
  reason?: Error;
  reuse?: boolean;
  timing?: boolean;
  reservations?: boolean;
  args?: unknown[];
  options?: object;
}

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
