import { AsyncLocalStorage } from 'node:async_hooks';
import { request as secureRequest } from 'node:https';
import { request, type IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { callAborted, EngineError, raceAbort } from '@e2e-dev/core/engine';
import type {
  Engine,
  EngineDisposeOptions,
  EngineLaunchOptions,
  EngineProvisionOptions,
  EngineStartOptions,
  EngineRuntime,
  EngineProvisionResult,
} from '@e2e-dev/core/engine';
import { createWriteStream, openAsBlob } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve as resolvePath } from 'node:path';
import {
  afterHeader,
  connectionHeader,
  defaultLeaseMs,
  freedHeader,
  leaseHeader,
  maxHoldMs,
  openMs,
  blobBytes,
  partBytes,
  requestBytes,
  partsHeader,
  digestHeader,
  buildHeader,
  bearer,
  receive,
  check,
  decode,
  disconnected,
  encode,
  failure,
  hello,
  secretProofs,
  type Batch,
  type Command,
  type Frame,
  type Ready,
  type Ticket,
} from './wire.ts';
import { Peer } from './peer.ts';

import { pipeline } from 'node:stream/promises';
import { scratch, archive, archiveDigest, buildPath, sessionFiles, stage, sweep } from './uploads.ts';
import { packOptions } from './options.ts';
import { proxy, type Ahead, type Manifest } from './operations.ts';
import type { JsonValue } from '@e2e-dev/core/engine';
import { importExtension, sendInOrder } from './extension/index.ts';

class ConnectionError extends EngineError {
  constructor(message: string, cause?: Error) {
    super('ENGINE_FAILURE', message, { retryable: false, cause });
  }
}

function sendable<T extends { overrides?: object | undefined; services?: object | undefined }>(options: T): T {
  return {
    ...options,
    ...(options.overrides !== undefined && { overrides: packOptions(options.overrides, 'overrides') }),
    ...(options.services !== undefined && { services: packOptions(options.services, 'services', true) }),
  };
}

function runDevice({ device = process.env['E2E_DEVICE'] }: { device?: string | undefined }) {
  return device === undefined ? {} : { device };
}

function bounded(signal: AbortSignal, timeoutMs?: number) {
  if (timeoutMs === undefined) return signal;
  const ms = Math.max(0, Math.min(2147483647, Math.ceil(timeoutMs)));
  const timeout = ms ? AbortSignal.timeout(ms) : AbortSignal.abort(new DOMException('Timed out', 'TimeoutError'));
  return AbortSignal.any([signal, timeout]);
}

class TransferError extends Error {}

class Interrupted extends Error {}

class Unavailable extends Interrupted {}

const maxAnswerBytes = 64 * 1024 * 1024;
const maxBacklogBytes = 32 * 1024 * 1024;

const partsAtOnce = 4;

async function* cut(source: AsyncIterable<string | Buffer>): AsyncGenerator<Buffer<ArrayBuffer>> {
  let held: Buffer[] = [];
  let size = 0;
  for await (const piece of source) {
    let chunk = typeof piece === 'string' ? Buffer.from(piece) : piece;
    while (size + chunk.length >= partBytes) {
      const taken = partBytes - size;
      yield Buffer.concat([...held, chunk.subarray(0, taken)], partBytes);
      held = [];
      size = 0;
      chunk = chunk.subarray(taken);
    }
    if (chunk.length) {
      held.push(chunk);
      size += chunk.length;
    }
  }
  if (size) yield Buffer.concat(held, size);
}

async function* slices({ text, attachments }: Body): AsyncGenerator<Buffer<ArrayBuffer>> {
  const body = new Blob([text, ...attachments]);
  for (let at = 0; at < body.size; at += partBytes) yield Buffer.from(await body.slice(at, at + partBytes).arrayBuffer());
}

function mebibytes(bytes: number) {
  return (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
}

async function whole(res: IncomingMessage, tooLarge: () => Error) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxAnswerBytes) {
      res.destroy();
      throw tooLarge();
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

function refusal(answer: string) {
  try {
    const { error } = (decode(answer) as { error?: unknown });
    return error instanceof Error ? error : undefined;
  } catch {
    return undefined;
  }
}

function transient(status: number | undefined) {
  return status !== undefined && (status >= 500 || status === 408 || status === 425 || status === 429);
}

export class Link {
  private readonly lost = new Map<string, EngineError>();
  retryMs = defaultLeaseMs - maxHoldMs;
  private readonly clients = new Map<Client, string>();

  join(client: Client, run: string) {
    const lost = this.lost.get(run);
    if (lost) throw lost;
    this.clients.set(client, run);
  }

  leave(client: Client) {
    this.clients.delete(client);
  }

  lose(client: Client, run: string, error: EngineError) {
    const reason = this.lost.get(run) ?? error;
    this.lost.set(run, reason);
    client.stop(reason);
    for (const [other, joined] of this.clients) {
      if (joined === run) other.stop(reason);
    }
    return reason;
  }
}

class LeaseLost extends Error {}

type Outcome = Extract<Frame, { kind: 'done' }>;

interface Listener {
  context: ReturnType<typeof AsyncLocalStorage.snapshot>;
  download: Download;
  done(outcome: Outcome | Promise<Outcome>): void;
  lost(): void;
}

type Download = (id: string, type: string, size: number) => Promise<Blob>;

export interface Lease {
  id: string;
  route: string;
}

interface Body {
  text: string | Buffer<ArrayBuffer>;
  attachments: Blob[];
  size: number;
  parts?: string;
}

export class Transport {
  private readonly request: typeof request;
  private readonly authorization: string;
  constructor(
    private readonly endpoint: string,
    private readonly token: string,
  ) {
    this.authorization = bearer(token);
    const url = new URL(endpoint);
    this.request = url.protocol === 'https:' ? secureRequest : request;
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Expected an HTTP or HTTPS endpoint without credentials');
    }
  }

  private url(path: string) {
    const url = new URL(this.endpoint);
    const [name = '', query] = path.split('?');
    url.pathname = url.pathname.replace(/\/$/, '') + name;
    if (query !== undefined) url.search = query;
    return url;
  }

  issue(detail: string, cause?: Error) {
    const url = new URL(this.endpoint);
    return new ConnectionError(
      ('Remote endpoint ' + url.origin + url.pathname + ' ' + detail).replaceAll(this.token, '[redacted]'),
      cause,
    );
  }

  private headers(lease: Lease, extra?: Record<string, string>) {
    return { authorization: this.authorization, [connectionHeader]: lease.id, [leaseHeader]: lease.route, ...extra };
  }

  private oversized() {
    return this.issue(`answered with more than ${mebibytes(maxAnswerBytes)}, which the runner does not hold in memory`);
  }

  async binary(lease: Lease, id: string, signal?: AbortSignal) {
    const waited = AbortSignal.timeout(60_000);
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      let answered = false;
      const asked = this.request(this.url('/binary/' + encodeURIComponent(id)), { signal, headers: this.headers(lease) }, (answer) => {
        answered = true;
        resolve(answer);
      }).on('error', (cause) => reject(interrupted(cause)));
      waited.addEventListener('abort', () => {
        if (!answered) asked.destroy(new Error('Remote endpoint sent no answer to a binary transfer in 60 s'));
      });
      asked.end();
    });
    res.setTimeout(60_000, () => res.destroy());
    if (res.statusCode !== 200) {
      res.destroy();
      if (transient(res.statusCode)) throw new Unavailable('Remote endpoint returned HTTP ' + res.statusCode);
      throw new Error('Invalid binary response');
    }
    return res;
  }

  async download(lease: Lease, id: string, file: string | undefined, type: string, size: number, signal?: AbortSignal) {
    if (!file && !(size <= blobBytes)) {
      throw this.issue(
        `sent ${mebibytes(size)} of saved storage, and the runner holds at most ${mebibytes(blobBytes)} of it in memory`,
      );
    }
    const res = await this.binary(lease, id, signal);
    if (Number(res.headers['content-length']) !== size) {
      res.destroy();
      throw new Error('Invalid binary response');
    }
    try {
      if (!file) {
        const chunks: Buffer[] = [];
        for await (const piece of res) {
          const chunk: unknown = piece;
          if (!Buffer.isBuffer(chunk)) throw new Error('Invalid binary response');
          chunks.push(chunk);
        }
        return new Blob([Buffer.concat(chunks)], { type });
      }
      await pipeline(res, createWriteStream(file, { flags: 'wx' }), { signal });
    } catch (cause) {
      if (file) await rm(file, { force: true }).catch(() => {});
      throw interrupted(cause);
    }
    return openAsBlob(file, { type });
  }

  proofs(engine: Engine) {
    return secretProofs(engine, this.token).map(({ proof }) => proof);
  }

  clean(text: string) {
    return text.replaceAll(this.token, '[redacted]');
  }

  body(data: unknown): Body {
    const attachments: Blob[] = [];
    let offset = 0;
    const text = encode(data, this.token, (blob) => {
      attachments.push(blob);
      const start = offset;
      offset += blob.size;
      return String(start);
    });
    const length = Buffer.byteLength(text);
    if (length > requestBytes) throw new Error('Remote request exceeds 16 MiB');
    if (offset > blobBytes) throw new Error(`Remote request holds ${mebibytes(offset)} of saved storage, and a host accepts at most ${mebibytes(blobBytes)}`);
    return { text, attachments, size: length + offset };
  }

  async exchange(
    path: string,
    { text, attachments, size, parts }: Body,
    lease: Lease,
    { method = 'POST', signal, idleMs, headers }: ExchangeOptions = {},
  ): Promise<string> {
    signal?.throwIfAborted();
    let status: number | undefined;
    let html: boolean | undefined;
    let answer: string;
    try {
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = this.request(
          this.url(path),
          {
            method,
            signal,
            headers: this.headers(lease, { ...headers, ...(parts && { [partsHeader]: parts }), 'content-length': String(size) }),
          },
          resolve,
        );
        req.on('error', reject);
        if (idleMs !== undefined) req.setTimeout(idleMs, () => req.destroy(new Error('no answer')));
        if (attachments.length) {
          void pipeline(new Blob([text, ...attachments]).stream(), req).catch(reject);
        } else {
          req.end(text);
        }
      });
      status = res.statusCode;
      html = res.headers['content-type']?.includes('text/html');
      answer = await whole(res, () => this.oversized());
    } catch (cause) {
      signal?.throwIfAborted();
      if (cause instanceof ConnectionError) throw cause;
      throw interrupted(cause);
    }
    if (status === 200) {
      if (html) throw this.issue('returned HTML (HTTP 200)');
      return answer;
    }
    if (status === 401) throw new Error('Remote authentication failed');
    const error = refusal(answer);
    if (error) {
      if (status === 410) throw new LeaseLost(error.message);
      throw error;
    }
    if (status === 413) {
      throw this.issue(
        `refused a request of ${mebibytes(size)} as too large (HTTP 413). Raise the request body limit of the proxy in front of the host to at least 1 MiB: the runner sends no more than ${partBytes / 1024} KiB in one request`,
      );
    }
    if (transient(status)) throw new Unavailable('returned HTTP ' + status);
    throw this.issue('returned HTTP ' + status);
  }

  async ask<T>(
    path: string,
    data: unknown,
    lease: Lease,
    { again, ...options }: ExchangeOptions & { again?: (cause: Interrupted, failures: number) => boolean } = {},
  ): Promise<T> {
    const body = this.body(data);
    let answer: string;
    for (let failures = 0; ; failures += 1) {
      try {
        answer = await this.exchange(path, body, lease, options);
        break;
      } catch (error) {
        if (!(error instanceof Interrupted)) throw error;
        if (!again?.(error, failures)) throw this.issue('is unreachable: ' + error.message, error);
        await sleep(Math.min(500, 25 * 2 ** failures), undefined, { signal: options.signal }).catch(() => {});
        options.signal?.throwIfAborted();
      }
    }
    try {
      return (decode(answer) as { value: T }).value;
    } catch {
      throw this.issue('returned an invalid remote response');
    }
  }
}

interface ExchangeOptions {
  method?: string;
  signal?: AbortSignal | undefined;
  idleMs?: number;
  headers?: Record<string, string>;
}

function interrupted(cause: unknown) {
  return new Interrupted((cause as Error).message, { cause });
}

function head(line: string | undefined): Batch {
  const value: unknown = JSON.parse(line ?? '');
  const { at, from, gone } = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  if (typeof at !== 'number' || typeof from !== 'number') throw new SyntaxError('Invalid batch');
  return { at, from, ...(gone === true && { gone }) };
}

export class Client {
  private readonly id = randomUUID();
  private route: string = this.id;
  private hostId = '';
  private readonly lifetime = new AbortController();
  private readonly peers = new Map<string, Peer>();
  private readonly calls = new Map<string, Listener>();
  private readonly events = new Map<string, Pick<EngineLaunchOptions, 'onEvent' | 'onTiming'>>();
  private readonly ahead = new Map<string, NonNullable<Ahead['info']>>();
  private readonly activity = new Map<string, { open: number; seen: number }>();
  private readonly callbacks = this.channel('');
  private leaseMs = defaultLeaseMs;
  private holdMs = maxHoldMs;
  private after = 0;
  private readonly freed: string[] = [];
  private heard = 0;
  private opened = false;
  private run: string = this.id;
  private releasing = false;
  private reason: EngineError | undefined;
  private queue = Promise.resolve();
  private backlog = 0;
  private drained: (() => void) | undefined;
  private readonly snapshots = new Map<string, Promise<void>>();
  private readonly leads: number[] = [];
  private directory?: Promise<string>;
  private cleanup?: Promise<void>;
  private readonly transfers = new Set<Promise<string>>();

  private root() {
    return (this.directory ??= sweep().then(() => scratch()));
  }

  private readonly download: Download = async (id, type, size) => {
    const root = await this.root();
    return this.fetch(id, (signal) => this.http.download(this.lease, id, join(root, randomUUID()), type, size, signal));
  };
  readonly closed: AbortSignal = this.lifetime.signal;

  get lease(): Lease {
    return { id: this.id, route: this.route };
  }

  constructor(
    private readonly http: Transport,
    private readonly engine: Engine,
    private readonly build: string | undefined,
    private readonly link: Link,
  ) {}

  private lose(error: EngineError) {
    return this.link.lose(this, this.run, error);
  }

  private get retryMs() {
    return this.leaseMs - this.holdMs;
  }

  private channel(session: string) {
    const peer = new Peer(
      (message, signal) => {
        this.touch(session);
        return this.deliver(
          '/channel',
          { id: randomUUID(), session, message },
          signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal,
        );
      },
      (timeoutMs) => this.hostDeadline(timeoutMs),
    );
    this.peers.set(session, peer);
    return peer;
  }

  private touch(session: string) {
    this.ahead.delete(session);
    const activity = this.activity.get(session);
    if (activity) activity.seen += 1;
  }

  async open(
    signal: AbortSignal,
    { ticket, ...membership }: { runId: string; ticket?: Ticket | undefined; options: unknown },
  ) {
    const route = ticket?.route;
    this.run = ticket?.owner ?? this.id;
    if (ticket?.retryMs !== undefined) this.link.retryMs = ticket.retryMs;
    try {
      this.link.join(this, this.run);
      if (typeof ticket?.lost === 'string') throw this.lose(new ConnectionError(ticket.lost));
    } catch (error) {
      this.stop();
      throw error;
    }
    const opening = bounded(signal, route === undefined ? openMs : this.link.retryMs - (ticket?.silentMs ?? 0));
    this.route = route ?? membership.runId;
    try {
      await raceAbort(() => this.handshake(opening, { ...membership, owner: ticket?.owner }, route !== undefined), opening, 'Opening remote connection');
    } catch (error) {
      if (route !== undefined && !signal.aborted) {
        if (opening.aborted) throw this.lose(this.silent(this.link.retryMs));
        if (error instanceof LeaseLost) throw this.lose(this.ended(error.message));
      }
      this.stop();
      if (opening.aborted) throw callAborted(opening, 'Opening remote connection');
      throw error;
    }
    void this.listen();
  }

  private silent(ms: number, cause?: Error) {
    const detail = cause ? ' (' + cause.message + ')' : '';
    return this.http.issue(
      `did not answer for ${Math.round(ms / 100) / 10} s${detail}, which is as long as a host keeps a run it does not hear from`,
      cause,
    );
  }

  private ended(detail: string) {
    return this.http.issue(
      `no longer holds this run (${detail}). A host frees a run when it closes, when the runner is silent for ${Math.round(this.leaseMs / 1000)} s, or when the runner falls too far behind`,
    );
  }

  private again(error: unknown) {
    if (error instanceof LeaseLost) {
      this.opened = false;
      if (this.releasing) this.stop();
      else this.lose(this.ended(error.message));
    } else if (error instanceof Interrupted) {
      const silence = performance.now() - this.heard;
      if (silence <= this.retryMs) return true;
      this.lose(this.silent(silence, error));
    }
    return false;
  }

  private gone(acted: boolean) {
    const { reason } = this;
    if (!reason) return disconnected(acted);
    if (!acted) return reason;
    return new EngineError('ACTION_MAY_HAVE_COMMITTED', reason.message + '. The action may have committed.', {
      retryable: false,
      cause: reason,
    });
  }

  private async handshake(signal: AbortSignal, membership: object, known: boolean) {
    const data = { ...hello(this.engine), ...membership, id: this.id, secrets: this.http.proofs(this.engine) };
    this.opened = true;
    const ready = await this.http.ask<Ready>('/run', data, this.lease, {
      signal,
      again: (cause, failures) =>
        known || (cause.cause as NodeJS.ErrnoException | undefined)?.code === 'ECONNRESET' || (cause instanceof Unavailable && failures < 5),
    });
    check(this.engine, ready.host, true);
    this.hostId = ready.hostId;
    this.sync(ready.at);
    this.leaseMs = ready.leaseMs;
    this.holdMs = ready.holdMs;
    this.link.retryMs = this.retryMs;
  }

  private async listen() {
    const nothing = this.http.body({});
    for (let failures = 0; !this.closed.aborted; ) {
      try {
        await this.room();
        await this.exchange(failures ? '/poll?now' : '/poll', nothing, this.closed);
        failures = 0;
      } catch (error) {
        if (this.closed.aborted) return;
        if (!this.again(error)) {
          if (!this.closed.aborted) {
            this.lose(error instanceof EngineError ? error : this.http.issue('failed: ' + (error as Error).message));
          }
          return;
        }
        await this.backoff(failures++, this.closed);
      }
    }
  }

  private async room() {
    if (this.backlog <= maxBacklogBytes) return;
    const waiting = new AbortController();
    await new Promise<void>((resolve) => {
      this.drained = resolve;
      sleep(this.holdMs, undefined, { signal: AbortSignal.any([waiting.signal, this.closed]) }).then(resolve, resolve);
    });
    waiting.abort();
    this.drained = undefined;
  }

  private async backoff(failures: number, signal: AbortSignal) {
    if (failures) await sleep(Math.min(500, 25 * 2 ** failures), undefined, { signal }).catch(() => {});
  }

  private async exchange(path: string, body: Body, signal: AbortSignal, method = 'POST') {
    const freed = this.freed.splice(0, 100);
    let answer: string;
    try {
      answer = await this.http.exchange(path, body, this.lease, {
        method,
        signal,
        idleMs: this.holdMs + 3000,
        headers: { [afterHeader]: String(this.after), ...(freed.length && { [freedHeader]: freed.join(',') }) },
      });
    } catch (error) {
      this.freed.push(...freed);
      throw error;
    }
    const lines = answer.split('\n');
    if (lines.pop() !== '') throw new Interrupted('incomplete answer');
    let batch: Batch;
    try {
      batch = head(lines.shift());
    } catch {
      throw this.http.issue('returned an invalid remote response');
    }
    this.sync(batch.at);
    if (this.closed.aborted) return;
    try {
      for (const line of lines.slice(this.after - batch.from)) {
        if (this.backlog > maxBacklogBytes) break;
        this.after += 1;
        this.receive(line);
      }
    } catch {
      throw this.lose(this.http.issue('returned an invalid remote response'));
    }
    if (batch.gone) {
      this.opened = false;
      void this.queue.then(() => {
        if (this.releasing) this.stop();
        else this.lose(this.ended('the lease is over'));
      });
    }
  }

  private async deliver(path: string, command: Command, signal: AbortSignal, method?: string) {
    const body = this.http.body(command);
    if (body.size <= partBytes) return this.resend(path, body, signal, method);
    const id = randomUUID();
    try {
      const count = await this.sendParts(id, slices(body), signal, true);
      return await this.resend(path, { text: '', attachments: [], size: 0, parts: id + ':' + count }, signal, method);
    } catch (error) {
      this.forgetParts(id);
      throw error;
    }
  }

  private async persist<T>(path: string, signal: AbortSignal, attempt: (signal: AbortSignal) => Promise<T>): Promise<T> {
    let since: number | undefined;
    let last: Error | undefined;
    for (let failures = 0; ; ) {
      const limit = since === undefined ? undefined : AbortSignal.timeout(Math.max(0, Math.ceil(since + this.retryMs - performance.now())));
      try {
        return await attempt(limit ? AbortSignal.any([signal, limit]) : signal);
      } catch (error) {
        signal.throwIfAborted();
        const stalled = limit?.aborted === true;
        if (!stalled && !this.again(error)) throw error;
        const reason = stalled && last ? last : (error as Error);
        since ??= performance.now();
        const failing = performance.now() - since;
        if (stalled || failing > this.retryMs) {
          throw this.http.issue(
            `kept failing ${path.split('/', 2).join('/')} for ${Math.round(failing / 100) / 10} s (${reason.message}) while it answered other requests`,
            reason,
          );
        }
        last = reason;
        await this.backoff(failures++, signal);
      }
    }
  }

  private resend(path: string, body: Body, signal: AbortSignal, method?: string) {
    return this.persist(path, signal, (each) => this.exchange(path, body, each, method));
  }

  private async sendParts(id: string, parts: AsyncIterable<Buffer<ArrayBuffer>>, signal: AbortSignal, memory = false) {
    const stop = new AbortController();
    const each = AbortSignal.any([signal, stop.signal]);
    const sending = new Set<Promise<void>>();
    let failed: { error: unknown } | undefined;
    let count = 0;
    const suffix = memory ? '?memory' : '';
    try {
      for await (const bytes of parts) {
        const task: Promise<void> = this.resend('/part/' + id + '/' + count++ + suffix, { text: bytes, attachments: [], size: bytes.length }, each)
          .catch((error: unknown) => {
            failed ??= { error };
          })
          .finally(() => sending.delete(task));
        sending.add(task);
        if (sending.size >= partsAtOnce) await Promise.race(sending);
        if (failed) break;
      }
      await Promise.all(sending);
      if (failed) throw failed.error;
      return count;
    } finally {
      stop.abort();
      await Promise.all(sending);
    }
  }

  private forgetParts(id: string) {
    if (this.closed.aborted) return;
    const signal = bounded(this.closed, 2000);
    void this.http.exchange('/part/' + id, this.http.body({}), this.lease, { method: 'DELETE', signal }).catch(() => {});
  }

  private async stream(
    path: string,
    source: AsyncIterable<string | Buffer>,
    signal: AbortSignal,
    headers: Record<string, string>,
  ) {
    const parts = cut(source);
    const first = await parts.next();
    const second = first.done ? first : await parts.next();
    const id = randomUUID();
    try {
      let body: Body;
      if (second.done) {
        const bytes = first.done ? Buffer.alloc(0) : first.value;
        body = { text: bytes, attachments: [], size: bytes.length };
      } else {
        const all = (async function* () {
          yield first.value as Buffer<ArrayBuffer>;
          yield second.value;
          yield* parts;
        })();
        body = { text: '', attachments: [], size: 0, parts: id + ':' + (await this.sendParts(id, all, signal)) };
      }
      return await this.persist(
        path,
        signal,
        async (each) =>
          (decode(await this.http.exchange(path, body, this.lease, { signal: each, idleMs: 60_000, headers })) as { path?: string }).path,
      );
    } catch (error) {
      if (!second.done) this.forgetParts(id);
      throw error;
    } finally {
      await parts.return(undefined);
    }
  }

  private async sendOnce(
    path: string,
    source: () => AsyncIterable<string | Buffer>,
    digest: string,
    signal: AbortSignal,
    build?: string,
  ) {
    const headers = { [digestHeader]: digest, ...(build !== undefined && { [buildHeader]: encodeURIComponent(build) }) };
    const nothing = this.http.body({});
    const held = await this.persist(
      '/have' + path,
      signal,
      async (each) =>
        (decode(await this.http.exchange('/have' + path, nothing, this.lease, { signal: each, idleMs: this.holdMs + 3000, headers })) as {
          path?: string;
        }).path,
    );
    if (held !== undefined) return held;
    return this.stream(path, source(), signal, headers);
  }

  private async fetch<T>(id: string, read: (signal: AbortSignal) => Promise<T>, signal = this.closed) {
    const started = performance.now();
    for (let failures = 0; ; ) {
      try {
        const value = await read(signal);
        this.freed.push(id);
        return value;
      } catch (cause) {
        if (cause instanceof ConnectionError) throw cause;
        if (!(cause instanceof Interrupted) || signal.aborted || performance.now() - started > this.retryMs) {
          throw new TransferError('Remote binary transfer failed', { cause });
        }
        await this.backoff(failures++, signal);
      }
    }
  }

  private receive(line: string) {
    let binary = false;
    const frame = decode(line, () => {
      binary = true;
      return new Blob();
    }) as Frame;
    if (frame.kind === 'channel') {
      const peer = this.peers.get(frame.session);
      const { message } = frame;
      this.touch(frame.session);
      const delivered = message.kind === 'reply' && this.snapshots.get(message.id);
      if (delivered) void delivered.then(() => peer?.receive(message));
      else peer?.receive(message);
      return;
    }
    const context =
      frame.kind === 'event' && frame.event.type === 'snapshot' && frame.operation
        ? (this.calls.get(frame.operation)?.context ?? this.peers.get(frame.id)?.context(frame.operation))
        : undefined;
    this.backlog += line.length;
    this.queue = this.queue
      .then(async () => {
        if (this.closed.aborted) return;
        if (frame.kind === 'done') {
          const call = this.calls.get(frame.id);
          call?.done(binary ? receive<Outcome>(line, call.download) : frame);
        } else if (frame.kind === 'timing') {
          this.events.get(frame.id)?.onTiming?.(frame.phase, frame.duration);
        } else {
          let event = frame.event;
          if (binary) {
            try {
              event = (await receive<typeof frame>(line, this.download)).event;
            } catch {
              event = { type: 'notice', message: 'Remote binary transfer failed for ' + frame.event.type };
            }
          }
          const emit = this.events.get(frame.id)?.onEvent;
          if (emit && context) context(emit, event);
          else emit?.(event);
        }
      })
      .catch(() => this.stop())
      .then(() => {
        this.backlog -= line.length;
        if (this.backlog <= maxBacklogBytes) this.drained?.();
      });
    if (context && frame.kind === 'event' && frame.operation && !this.calls.has(frame.operation)) {
      const key = frame.operation;
      const delivered = this.queue;
      this.snapshots.set(key, delivered);
      void delivered.then(() => {
        if (this.snapshots.get(key) === delivered) this.snapshots.delete(key);
      });
    }
  }

  private async withdraw(id: string, reason: Error): Promise<boolean> {
    const signal = bounded(this.closed, this.retryMs);
    const body = this.http.body({ id, reason });
    for (let failures = 0; !signal.aborted; ) {
      try {
        const answer = await this.http.exchange('/abort', body, this.lease, { signal, idleMs: this.holdMs });
        return (decode(answer) as { value: { result: boolean } }).value.result;
      } catch (error) {
        if (!(error instanceof Interrupted)) return true;
        await this.backoff(failures++, signal);
      }
    }
    return true;
  }

  private async abandon(signal: AbortSignal) {
    const nothing = this.http.body({});
    for (let failures = 0; !signal.aborted; ) {
      try {
        await this.http.exchange('/run', nothing, this.lease, { method: 'DELETE', signal });
        return;
      } catch (error) {
        if (!(error instanceof Interrupted)) return;
        await this.backoff(failures++, signal);
      }
    }
  }

  stop(reason?: EngineError) {
    if (this.lifetime.signal.aborted) return;
    this.reason = reason;
    this.link.leave(this);
    this.lifetime.abort();
    if (this.opened) {
      void this.abandon(AbortSignal.timeout(2000));
    }
    for (const peer of this.peers.values()) peer.close(reason);
    for (const call of this.calls.values()) call.lost();
    this.events.clear();
    this.cleanup = Promise.allSettled(this.transfers).then(async () => {
      if (this.directory) await rm(await this.directory, { recursive: true, force: true });
    });
    void this.cleanup.catch(() => {});
  }

  private sync(at: number) {
    this.heard = performance.now();
    this.leads.push(at - Date.now());
    if (this.leads.length > 5) this.leads.shift();
  }

  private hostDeadline(timeoutMs: number) {
    return Date.now() + Math.ceil(timeoutMs) + Math.max(...this.leads);
  }

  private async call<T>(
    path: string,
    command: Command,
    signal: AbortSignal,
    mutation = false,
    reuse?: AbortSignal,
  ): Promise<T> {
    const budget = (command.options as { timeoutMs?: number } | undefined)?.timeoutMs;
    signal = bounded(signal, budget);
    if (signal.aborted) throw callAborted(signal, path);
    if (this.closed.aborted) throw this.gone(false);
    const { id } = command;
    const ends = budget === undefined ? undefined : performance.now() + Math.ceil(budget);
    if (budget !== undefined) command.deadline = this.hostDeadline(budget);
    let expired = false;
    let arrived: Promise<boolean> | undefined;
    const abort = () => {
      arrived = Promise.race([
        this.withdraw(id, callAborted(signal, path)),
        new Promise<boolean>((done) => setTimeout(done, 500, true).unref()),
      ]);
    };
    const revoke = () => void this.withdraw(id + '/reuse', failure(reuse!.reason));
    signal.addEventListener('abort', abort, { once: true });
    const outcome = new Promise<Outcome>((done, reject) => {
      const download: Download = path.endsWith('/storage.get')
        ? (blob, type, size) =>
            this.fetch(blob, (s) => this.http.download(this.lease, blob, undefined, type, size, s), signal)
        : this.download;
      this.calls.set(id, {
        context: AsyncLocalStorage.snapshot(),
        download,
        done,
        lost: () => reject(this.gone(mutation)),
      });
    });
    outcome.catch(() => {});
    if (reuse?.aborted) revoke();
    else reuse?.addEventListener('abort', revoke, { once: true });
    try {
      const method = /^\/(session|runtime)\/[^/]+$/.test(path) ? 'DELETE' : 'POST';
      const refused = new Promise<never>((_, reject) => {
        this.deliver(path, command, AbortSignal.any([signal, this.closed]), method).catch((error: unknown) => {
          if (!this.closed.aborted) reject(error);
        });
      });
      const result = await raceAbort(Promise.race([outcome, refused]), signal, path);
      if (result.error) throw result.error;
      expired = ends !== undefined && performance.now() >= ends;
      if (signal.aborted || expired) {
        throw new EngineError('OPERATION_TIMEOUT', 'Remote operation timed out', { retryable: false });
      }
      return result.result as T;
    } catch (error) {
      if (signal.aborted || expired) {
        const reason = signal.aborted ? callAborted(signal, path) : (error as EngineError);
        const acted = mutation && !!command.args;
        if (acted && (await (arrived ?? true))) {
          throw new EngineError('ACTION_MAY_HAVE_COMMITTED', reason.message + '. The action may have committed.', {
            retryable: false,
            cause: reason,
          });
        }
        throw reason;
      }
      if (this.closed.aborted) throw this.gone(mutation && !!command.args);
      throw error;
    } finally {
      this.calls.delete(id);
      signal.removeEventListener('abort', abort);
      reuse?.removeEventListener('abort', revoke);
    }
  }

  private async upload({ projectRoot, signal }: EngineProvisionOptions | EngineStartOptions<unknown>) {
    if (this.build === undefined) return;
    const name = buildPath(this.build) as string;
    const file = resolvePath(projectRoot, this.build);
    const leaf = name.split('/').at(-1) as string;
    const transfer = AbortSignal.any([signal, this.closed]);
    try {
      const digest = await archiveDigest(file, leaf, transfer);
      await this.sendOnce('/upload', () => archive(file, leaf, transfer), digest, transfer, name);
    } catch (error) {
      if (signal.aborted) throw callAborted(signal, 'Uploading remote build');
      if (this.closed.aborted) throw this.gone(false);
      throw error;
    }
  }

  private ownReservations(ids: readonly string[]) {
    const prefix = this.hostId + '/';
    return ids.filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length));
  }

  async provision({ run, ...input }: EngineProvisionOptions & { run: string }) {
    const { onEvent, signal, projectRoot: _projectRoot, reservedResources, ...asked } = input;
    const options = { ...asked, ...runDevice(input), ...(reservedResources && { reservedResources: this.ownReservations(reservedResources) }) };
    await this.upload(input);
    const id = randomUUID();
    this.events.set(id, {
      onEvent: (event) => {
        if (event.type === 'notice') onEvent(event);
      },
    });
    const result = await this.call<EngineProvisionResult<number>>('/provision', { id, options: sendable(options) }, signal);
    const count = result.resources?.length ?? Math.min(input.demand, result.limit ?? input.demand);
    const now = {
      retryMs: () => this.retryMs,
      silentMs: () => (this.closed.aborted ? 0 : Math.max(0, performance.now() - this.heard - this.holdMs)),
      lost: () => this.reason?.message ?? null,
    };
    const resources: Ticket[] = Array.from({ length: count }, (_, index) => ({
      owner: this.id,
      index,
      route: this.route,
      run,
      get retryMs() {
        return now.retryMs();
      },
      get silentMs() {
        return now.silentMs();
      },
      get lost() {
        return now.lost();
      },
    }));
    return {
      ...result,
      ...(result.reservedResources && { reservedResources: result.reservedResources.map((held) => `${this.hostId}/${held}`) }),
      resources,
    };
  }

  async start(input: EngineStartOptions<unknown>, index?: number): Promise<EngineRuntime> {
    const { onEvent, signal, projectRoot: _projectRoot, getReservedResources, ...asked } = input;
    const options = { ...asked, ...runDevice(input) };
    if (index === undefined) await this.upload(input);
    const id = randomUUID();
    if (getReservedResources) {
      this.callbacks.handle(id, async (_, ctx) => this.ownReservations(await getReservedResources(ctx.signal)));
    }
    this.events.set(id, {
      onEvent: (event) => {
        if (event.type === 'notice') onEvent(event);
      },
    });
    const runtime = await this.call<string>(
      '/start',
      { id, options: { ...sendable(options), resource: index }, reservations: !!getReservedResources },
      signal,
    );
    return {
      launch: (launch) => this.launch(runtime, input.projectRoot, launch),
      dispose: async (cleanup) => {
        const budget = bounded(cleanup.signal, cleanup.timeoutMs);
        try {
          await this.dispose('/runtime/' + runtime, { id: randomUUID(), runtime }, { ...cleanup, signal: budget });
        } finally {
          this.events.delete(id);
          if (budget.aborted) this.stop();
          else await this.release({ ...cleanup, signal: budget });
        }
      },
    };
  }

  private async launch(runtime: string, projectRoot: string, input: EngineLaunchOptions) {
    const { onEvent: _onEvent, onTiming, signal, ...options } = input;
    const session = randomUUID();
    const channel = this.channel(session);
    channel.handle('files.receive', async (id, ctx) => {
      if (typeof id !== 'string') throw new Error('Invalid file reference');
      const task = this.root().then((root) =>
        this.fetch(
          id,
          async (transfer) => {
            const source = await this.http.binary(this.lease, id, transfer);
            try {
              return await stage(root, source, transfer);
            } catch (cause) {
              throw source.errored ? interrupted(cause) : cause;
            } finally {
              source.destroy();
            }
          },
          ctx.signal,
        ),
      );
      this.transfers.add(task);
      try {
        return await task;
      } finally {
        this.transfers.delete(task);
      }
    });
    const files = {
      ...sessionFiles(channel.closed, async (source, transferSignal, digest) => {
        const path = await this.sendOnce('/files/' + session, source, await digest(), transferSignal);
        if (!path) throw new Error('Missing staged path');
        return path;
      }),
    };
    this.events.set(session, input);
    const path = '/session/' + session;
    const dispose = async (cleanup: EngineDisposeOptions) => {
      channel.close();
      try {
        await this.dispose(path, { id: randomUUID(), session }, cleanup);
      } finally {
        this.ahead.delete(session);
        this.activity.delete(session);
        this.events.delete(session);
        this.peers.delete(session);
      }
    };
    const activity = { open: 0, seen: 0 };
    this.activity.set(session, activity);
    let opened = false;
    try {
      const { manifest, extension, ahead } = await this.call<{ manifest: Manifest; extension?: JsonValue; ahead: Ahead }>(
        '/session',
        { id: session, runtime, options: sendable(options), timing: !!onTiming },
        signal,
      );
      opened = true;
      const extend = await raceAbort(
        () => importExtension({ engine: this.engine, channel, opened: extension, files, projectRoot, clean: (text) => this.http.clean(text) }),
        signal,
        'Opening remote session',
      );
      if (ahead?.info) this.ahead.set(session, ahead.info);
      return {
        ...proxy(manifest, files, projectRoot, async (method, args, { signal: callSignal, ...call }, mutation) => {
          const read = this.ahead.get(session);
          const alone = activity.open === 0 && channel.idle;
          this.touch(session);
          if (method === 'info' && read) return read;
          const { seen } = activity;
          activity.open += 1;
          try {
            const result = await sendInOrder(channel, (seq) =>
              this.call(
                path + '/e2e/' + method,
                { id: randomUUID(), session, args, options: call, ...(seq === undefined ? {} : { seq }) },
                callSignal,
                mutation,
              ),
            );
            if (method !== 'flush') return result;
            const facts = (result as { ahead?: Ahead } | undefined)?.ahead?.info;
            if (facts && alone && activity.seen === seen) this.ahead.set(session, facts);
            return;
          } finally {
            activity.open -= 1;
          }
        }),
        ...(extend && { extend }),
        dispose,
      };
    } catch (error) {
      if (opened && !signal.aborted) await dispose({ signal: AbortSignal.timeout(5000) }).catch(() => {});
      else if (signal.aborted) void this.discard(session, path, callAborted(signal, path));
      channel.close();
      this.peers.delete(session);
      this.events.delete(session);
      this.activity.delete(session);
      throw error;
    }
  }

  private async discard(session: string, path: string, reason: Error) {
    if (!(await this.withdraw(session, reason))) return;
    await this.dispose(path, { id: randomUUID(), session }, { signal: AbortSignal.timeout(5000) }).catch(() => {});
  }

  private async dispose(path: string, command: Command, { signal, reuseSignal, ...options }: EngineDisposeOptions) {
    if (this.closed.aborted) return;
    try {
      await this.call<void>(path, { ...command, options, reuse: !!reuseSignal }, signal, false, reuseSignal);
    } catch (error) {
      if (
        error instanceof ConnectionError || error instanceof LeaseLost || this.closed.aborted
      ) {
        this.stop();
        return;
      }
      throw error;
    }
  }

  async release({ signal, timeoutMs }: EngineDisposeOptions) {
    if (this.closed.aborted) return;
    this.releasing = true;
    signal = bounded(signal, timeoutMs ?? openMs);
    const body = this.http.body({ options: { timeoutMs } });
    try {
      for (let failures = 0; ; ) {
        try {
          await this.http.exchange('/run', body, this.lease, { signal, method: 'DELETE' });
          break;
        } catch (error) {
          if (!(error instanceof Interrupted) || this.closed.aborted) throw error;
          await this.backoff(failures++, signal);
        }
      }
      this.opened = false;
    } catch (error) {
      if (error instanceof LeaseLost) this.opened = false;
      else if (signal.aborted) throw callAborted(signal, 'Releasing remote run');
      else if (!(error instanceof ConnectionError) && !(error instanceof Interrupted)) throw error;
    } finally {
      this.stop();
      if (this.cleanup && !signal.aborted) await raceAbort(this.cleanup, signal, 'Cleaning up remote files');
    }
  }
}
