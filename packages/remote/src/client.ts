import { AsyncLocalStorage } from 'node:async_hooks';
import { request as secureRequest } from 'node:https';
import { request, type IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { callAborted, ConfigurationError, EngineError, raceAbort } from '@e2e-dev/core/engine';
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
  partBytes,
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

/** `options` with a launch's overrides packed the way engine options are, so no value is lost on the way. */
function sendable<T extends { overrides?: object | undefined }>(options: T): T {
  return options.overrides === undefined ? options : { ...options, overrides: packOptions(options.overrides, 'overrides') };
}

/** Keep one budget across all phases of an operation. */
function bounded(signal: AbortSignal, timeoutMs?: number) {
  if (timeoutMs === undefined) return signal;
  const ms = Math.max(0, Math.min(2147483647, Math.ceil(timeoutMs)));
  const timeout = ms ? AbortSignal.timeout(ms) : AbortSignal.abort(new DOMException('Timed out', 'TimeoutError'));
  return AbortSignal.any([signal, timeout]);
}

class TransferError extends Error {}

/** No complete answer of the host's own came back. The host may or may not have the request. */
class Interrupted extends Error {}

/** The largest answer the runner reads into memory. The host fills one with 8 MiB, or with a single larger message. */
const maxAnswerBytes = 64 * 1024 * 1024;
/** The largest attachment the runner holds in memory rather than in a file, which is saved storage. */
const maxMemoryBlobBytes = 64 * 1024 * 1024;
/** Host messages received and not yet handed on. Past it the runner takes no more, and the host keeps them. */
const maxBacklogBytes = 32 * 1024 * 1024;

/** How many parts of one body are on their way at once. */
const partsAtOnce = 4;

/** Cut a stream into parts of `partBytes`. Only the last is shorter. */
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

/** The parts of a request body that is already in memory. */
async function* slices({ text, attachments }: Body): AsyncGenerator<Buffer<ArrayBuffer>> {
  const body = new Blob([text, ...attachments]);
  for (let at = 0; at < body.size; at += partBytes) yield Buffer.from(await body.slice(at, at + partBytes).arrayBuffer());
}

/** A size for a message, in the unit a proxy's limit is set in. */
function mebibytes(bytes: number) {
  return (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
}

/** Read an answer whole. One the runner will not hold ends as `tooLarge` says. */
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

/** The error in a refusal the host wrote itself. An answer a proxy made up has none. */
function refusal(answer: string) {
  try {
    const { error } = decode<{ error?: unknown }>(answer);
    return error instanceof Error ? error : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Statuses that say a request may work a moment later. The host answers with
 * none of them, so one comes from a proxy in front of it. Sending the request
 * again is safe, as the host runs one copy of a numbered request.
 */
function transient(status: number | undefined) {
  return status !== undefined && (status >= 500 || status === 408 || status === 425 || status === 429);
}

/**
 * What the connections one `remote()` engine makes have in common: the host
 * behind its endpoint, and for the workers of one provision, its lease there.
 * Once the host is lost to a run, each of the run's connections ends and its
 * later ones fail at once with the same error.
 */
export class Link {
  /** Why each lost run can no longer use the host, by the id of its provision. */
  private readonly lost = new Map<string, EngineError>();
  /** How long to keep asking a host that does not answer. A new connection takes it from the last one opened. */
  retryMs = defaultLeaseMs - maxHoldMs;
  private readonly clients = new Map<Client, string>();

  /** Count `client` among the connections of `run`. Throws what the run was lost to. */
  join(client: Client, run: string) {
    const lost = this.lost.get(run);
    if (lost) throw lost;
    this.clients.set(client, run);
  }

  /** Forget a connection that ended. */
  leave(client: Client) {
    this.clients.delete(client);
  }

  /** End every connection of the run `client` belongs to. The first reason stands. */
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

/** The host answered that the lease is over. */
class LeaseLost extends Error {}

class Busy extends Error {}

type Outcome = Extract<Frame, { kind: 'done' }>;

interface Listener {
  context: ReturnType<typeof AsyncLocalStorage.snapshot>;
  download: Download;
  done(outcome: Outcome | Promise<Outcome>): void;
  lost(): void;
}

type Download = (id: string, type: string, size: number) => Promise<Blob>;

/** What identifies one connection of a run on every request it makes. */
export interface Lease {
  id: string;
  route: string;
}

/** A request body, encoded once so that a copy is the same request. */
interface Body {
  text: string | Buffer<ArrayBuffer>;
  attachments: Blob[];
  size: number;
  /** Names the parts this body was sent ahead in, as `id:count`. The request itself is then empty. */
  parts?: string;
}

/** Never follow redirects. */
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

  /** Preserve reverse proxy mounts on every route. */
  private url(path: string) {
    const url = new URL(this.endpoint);
    url.pathname = url.pathname.replace(/\/$/, '') + path;
    return url;
  }

  /** Keep response bodies and credentials out of diagnostics. */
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

  /** An answer no host sends: a batch is far smaller. */
  private oversized() {
    return this.issue(`answered with more than ${mebibytes(maxAnswerBytes)}, which the runner does not hold in memory`);
  }

  /** Open an attachment the host keeps until the runner frees it. */
  async binary(lease: Lease, id: string, signal?: AbortSignal) {
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      this.request(this.url('/binary/' + encodeURIComponent(id)), { signal, headers: this.headers(lease) }, resolve)
        .on('error', (cause) => reject(interrupted(cause)))
        .end();
    });
    res.setTimeout(60_000, () => res.destroy());
    if (res.statusCode !== 200) {
      res.destroy();
      if (transient(res.statusCode)) throw new Interrupted('Remote endpoint returned HTTP ' + res.statusCode);
      throw new Error('Invalid binary response');
    }
    return res;
  }

  /** Stream directly into a private file, rejecting truncated responses. */
  async download(lease: Lease, id: string, file: string | undefined, type: string, size: number, signal?: AbortSignal) {
    if (!file && !(size <= maxMemoryBlobBytes)) {
      throw this.issue(
        `sent ${mebibytes(size)} of saved storage, and the runner holds at most ${mebibytes(maxMemoryBlobBytes)} of it in memory`,
      );
    }
    const res = await this.binary(lease, id, signal);
    if (Number(res.headers['content-length']) !== size) {
      res.destroy();
      throw new Error('Invalid binary response');
    }
    try {
      // Storage is a credential and must never be staged on disk.
      if (!file) {
        const chunks: Buffer[] = [];
        for await (const chunk of res) chunks.push(chunk);
        return new Blob([Buffer.concat(chunks)], { type });
      }
      await pipeline(res, createWriteStream(file, { flags: 'wx' }), { signal });
    } catch (cause) {
      if (file) await rm(file, { force: true }).catch(() => {});
      throw interrupted(cause);
    }
    return openAsBlob(file, { type });
  }

  /** Encode a request once, whatever number of times it is sent. */
  body(data: unknown): Body {
    const attachments: Blob[] = [];
    let offset = 0;
    const text = encode(data, this.token, (blob) => {
      attachments.push(blob);
      const start = offset;
      offset += blob.size;
      return String(start);
    });
    const size = Buffer.byteLength(text) + offset;
    // The host would hang up halfway, which reads as a cut connection and not as a refusal.
    if (size > 16 * 1024 * 1024) throw new Error('Remote request exceeds 16 MiB');
    return { text, attachments, size };
  }

  /** One short exchange. Resolves to a complete answer the host meant, or throws. */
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
    // Read before the status, which only says something about an answer that is not the host's.
    const error = refusal(answer);
    if (error) {
      if (status === 410) throw new LeaseLost(error.message);
      if (status === 409) throw new Busy(error.message);
      throw error;
    }
    // No retry gets past a proxy that refuses a request for its size.
    if (status === 413) {
      throw this.issue(
        `refused a request of ${mebibytes(size)} as too large (HTTP 413). Raise the request body limit of the proxy in front of the host to at least 1 MiB: the runner sends no more than ${partBytes / 1024} KiB in one request`,
      );
    }
    if (transient(status)) throw new Interrupted('returned HTTP ' + status);
    throw this.issue('returned HTTP ' + status);
  }

  /** Ask one question outside the message log. */
  async ask<T>(path: string, data: unknown, lease: Lease, options?: ExchangeOptions): Promise<T> {
    let answer: string;
    try {
      answer = await this.exchange(path, this.body(data), lease, options);
    } catch (error) {
      if (error instanceof Interrupted) throw this.issue('is unreachable: ' + error.message, error);
      throw error;
    }
    try {
      return decode<{ value: T }>(answer).value;
    } catch {
      throw this.issue('returned an invalid remote response');
    }
  }
}

interface ExchangeOptions {
  method?: string;
  signal?: AbortSignal | undefined;
  /** Give up on a connection that moves no bytes for this long. */
  idleMs?: number;
  headers?: Record<string, string>;
}

function interrupted(cause: unknown) {
  return new Interrupted((cause as Error).message, { cause });
}

/** Check the first line of an answer: a proxy can put anything there. */
function head(line: string | undefined): Batch {
  const value: unknown = JSON.parse(line ?? '');
  const { at, from, gone } = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  if (typeof at !== 'number' || typeof from !== 'number') throw new SyntaxError('Invalid batch');
  return { at, from, ...(gone === true && { gone }) };
}

/** One lease on the host. Every request names it, and none of them has to stay open. */
export class Client {
  private readonly id = randomUUID();
  private route: string = this.id;
  private readonly lifetime = new AbortController();
  private readonly peers = new Map<string, Peer>();
  private readonly calls = new Map<string, Listener>();
  private readonly events = new Map<string, Pick<EngineLaunchOptions, 'onEvent' | 'onTiming'>>();
  /** The facts the host read ahead for each session. Anything else on the session voids them: the app may have moved on. */
  private readonly ahead = new Map<string, NonNullable<Ahead['info']>>();
  /** Per session, the operations in flight and a count of all that started or arrived, so a flush can tell whether it ran alone. */
  private readonly activity = new Map<string, { open: number; seen: number }>();
  private readonly callbacks = this.channel('');
  private uploads = false;
  private leaseMs = defaultLeaseMs;
  private holdMs = maxHoldMs;
  /** The number of the last host message processed. */
  private after = 0;
  private readonly freed: string[] = [];
  /** When the host last answered anything. */
  private heard = 0;
  private opened = false;
  /** The provision this lease belongs to, or the lease itself: what is lost together. */
  private run: string = this.id;
  /** The runner asked for the lease to end, so its end says nothing about the host. */
  private releasing = false;
  /** Why the lease ended, when the host was lost rather than released. */
  private reason: EngineError | undefined;
  private queue = Promise.resolve();
  /** The size of the host messages in `queue`. */
  private backlog = 0;
  /** Wakes the poll that waits for `queue` to shrink. */
  private drained: (() => void) | undefined;
  /** Snapshots still on their way to the step that caused them. */
  private readonly snapshots = new Map<string, Promise<void>>();
  /** Recent `host clock - runner clock` readings, each low by that answer's travel time. */
  private readonly leads: number[] = [];
  private directory?: Promise<string>;
  private cleanup?: Promise<void>;
  private readonly transfers = new Set<Promise<string>>();

  /** Sweep abandoned runner files before allocating this lease's first directory. */
  private root() {
    return (this.directory ??= sweep().then(() => scratch()));
  }

  private readonly download: Download = async (id, type, size) => {
    const root = await this.root();
    return this.fetch(id, (signal) => this.http.download(this.lease, id, join(root, randomUUID()), type, size, signal));
  };
  readonly closed: AbortSignal = this.lifetime.signal;

  /** Identifies a live worker for a dedicated provision. */
  get lease(): Lease {
    return { id: this.id, route: this.route };
  }

  constructor(
    private readonly http: Transport,
    private readonly engine: Engine,
    /** Whether `app.appPath` names a build on this machine to send, rather than an app on the host. */
    private readonly uploadApp: boolean,
    private readonly link: Link,
  ) {}

  /** End the lease, and the run's other connections, because the host is lost to them. */
  private lose(error: EngineError) {
    return this.link.lose(this, this.run, error);
  }

  /** How long a request is sent again after the host last answered: until the host would free the lease. */
  private get retryMs() {
    return this.leaseMs - this.holdMs;
  }

  /** Create the session channel before launch so early callbacks have an owner. */
  private channel(session: string) {
    const peer = new Peer((message, signal) => {
      this.touch(session);
      return this.deliver(
        '/channel',
        { id: randomUUID(), session, message },
        signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal,
      );
    });
    this.peers.set(session, peer);
    return peer;
  }

  /** Note that something started or arrived on `session`: what the host read ahead no longer stands. */
  private touch(session: string) {
    this.ahead.delete(session);
    const activity = this.activity.get(session);
    if (activity) activity.seen += 1;
  }

  /**
   * Acquire the exclusive lease before reading a local build. A load
   * balancer picks the host by the lease header alone, so a busy host is
   * answered with another value of it. The values follow from the run, which
   * brings every target of one run to the same host.
   */
  async open(
    signal: AbortSignal,
    { route, ...membership }: { runId?: string; parent?: string | undefined; owner?: string | undefined; route?: string | undefined; options: unknown },
  ) {
    this.run = membership.owner ?? this.id;
    try {
      this.link.join(this, this.run);
    } catch (error) {
      this.stop();
      throw error;
    }
    // A worker knows the host is there, so it can wait out an outage.
    const opening = bounded(signal, route === undefined ? openMs : this.link.retryMs);
    const base = membership.runId ?? this.id;
    try {
      for (let attempt = 0; ; attempt += 1) {
        this.route = route ?? base + '.' + attempt;
        try {
          await raceAbort(() => this.handshake(opening, membership, route !== undefined), opening, 'Opening remote connection');
          break;
        } catch (error) {
          if (!(error instanceof Busy) || route !== undefined || attempt === 9) throw error;
        }
      }
    } catch (error) {
      if (route !== undefined && !signal.aborted) {
        // The host this worker's run is on: without it no later worker of the run opens either.
        if (opening.aborted) throw this.lose(this.silent(this.link.retryMs));
        if (error instanceof LeaseLost) throw this.lose(this.ended(error.message));
      }
      this.stop();
      if (opening.aborted) throw callAborted(opening, 'Opening remote connection');
      throw error;
    }
    void this.listen();
  }

  /** The host did not answer for as long as it keeps a lease nobody asks about. */
  private silent(ms: number, cause?: Error) {
    const detail = cause ? ' (' + cause.message + ')' : '';
    return this.http.issue(
      `did not answer for ${Math.round(ms / 100) / 10} s${detail}, which is as long as a host keeps a run it does not hear from`,
      cause,
    );
  }

  /** The host answered that it no longer has the lease. */
  private ended(detail: string) {
    return this.http.issue(
      `no longer holds this run (${detail}). A host frees a run when it closes, when the runner is silent for ${Math.round(this.leaseMs / 1000)} s, or when the runner falls too far behind`,
    );
  }

  /** Whether to send a failed request again. A host that is lost ends every connection of the run instead. */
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

  /** What an operation fails with once the lease has ended. */
  private gone(acted: boolean) {
    const { reason } = this;
    if (!reason) return disconnected(acted);
    if (!acted) return reason;
    return new EngineError('ACTION_MAY_HAVE_COMMITTED', reason.message + '. The action may have committed.', {
      retryable: false,
      cause: reason,
    });
  }

  /** Opening names the lease, so a cut connection is no reason not to ask again. */
  private async handshake(signal: AbortSignal, membership: object, known: boolean) {
    const data = { ...hello(this.engine), ...membership, id: this.id };
    this.opened = true;
    let ready: Ready;
    for (let failures = 0; ; ) {
      try {
        ready = await this.http.ask<Ready>('/run', data, this.lease, { signal });
        break;
      } catch (error) {
        const cause = (error as Error).cause;
        const reset = (cause as Error | undefined)?.cause as NodeJS.ErrnoException | undefined;
        if (!(cause instanceof Interrupted) || !(known || reset?.code === 'ECONNRESET')) throw error;
        await this.backoff(failures++, signal);
        signal.throwIfAborted();
      }
    }
    check(this.engine, ready.host, true);
    this.sync(ready.at);
    this.uploads = ready.uploads;
    this.leaseMs = ready.leaseMs;
    this.holdMs = ready.holdMs;
    this.link.retryMs = this.retryMs;
  }

  /** Ask for host messages, one request after another, for as long as the lease lives. */
  private async listen() {
    const nothing = this.http.body({});
    for (let failures = 0; !this.closed.aborted; ) {
      try {
        await this.room();
        // The first one after a cut is answered at once, which shows the host is still there.
        await this.exchange(failures ? '/poll?now' : '/poll', nothing, this.closed);
        failures = 0;
      } catch (error) {
        if (this.closed.aborted) return;
        if (!this.again(error)) {
          // Neither a cut nor the end of the lease, when it is still open: an answer that a retry does not change.
          if (!this.closed.aborted) {
            this.lose(error instanceof EngineError ? error : this.http.issue('failed: ' + (error as Error).message));
          }
          return;
        }
        await this.backoff(failures++, this.closed);
      }
    }
  }

  /**
   * Wait while the runner holds all the host messages it is willing to. The
   * poll still goes out within the time the host would hold it, so the lease
   * stays alive, and takes nothing until there is room.
   */
  private async room() {
    if (this.backlog <= maxBacklogBytes) return;
    const waiting = new AbortController();
    await new Promise<void>((resolve) => {
      this.drained = resolve;
      // The lease ending wakes it too, through the timer at the latest.
      sleep(this.holdMs, undefined, { signal: AbortSignal.any([waiting.signal, this.closed]) }).then(resolve, resolve);
    });
    waiting.abort();
    this.drained = undefined;
  }

  /** Reconnect at once, then ever slower, but fast enough to matter to an action with a few seconds left. */
  private async backoff(failures: number, signal: AbortSignal) {
    if (failures) await sleep(Math.min(500, 25 * 2 ** failures), undefined, { signal }).catch(() => {});
  }

  /** One exchange with the host, whose answer carries every message the runner has not processed. */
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
      // Answers overlap, as each carries all that was unacknowledged when it left the host.
      for (const line of lines.slice(this.after - batch.from)) {
        // Unacknowledged, the rest stays with the host, which sheds events and then the lease of a runner this far behind.
        if (this.backlog > maxBacklogBytes) break;
        this.after += 1;
        this.receive(line);
      }
    } catch {
      throw this.lose(this.http.issue('returned an invalid remote response'));
    }
    if (batch.gone) {
      this.opened = false;
      // The answers that came with it still count.
      void this.queue.then(() => {
        if (this.releasing) this.stop();
        else this.lose(this.ended('the lease is over'));
      });
    }
  }

  /** Get a request to the host however often the connection breaks. The host runs one copy. */
  private async deliver(path: string, command: Command, signal: AbortSignal, method?: string) {
    const body = this.http.body(command);
    if (body.size <= partBytes) return this.resend(path, body, signal, method);
    const id = randomUUID();
    try {
      const count = await this.sendParts(id, slices(body), signal);
      return await this.resend(path, { text: '', attachments: [], size: 0, parts: id + ':' + count }, signal, method);
    } catch (error) {
      this.forgetParts(id);
      throw error;
    }
  }

  /** Send one request again for as long as the connection breaks and the host is not lost. */
  private async resend(path: string, body: Body, signal: AbortSignal, method?: string) {
    for (let failures = 0; ; ) {
      try {
        return await this.exchange(path, body, signal, method);
      } catch (error) {
        signal.throwIfAborted();
        if (!this.again(error)) throw error;
        await this.backoff(failures++, signal);
      }
    }
  }

  /**
   * Send a body ahead of its request in parts, a few at a time, as a proxy
   * in front of the host may refuse a large one. Each part is sent again on
   * its own when the connection breaks, and the host keeps one copy of it.
   * Resolves to how many there were.
   */
  private async sendParts(id: string, parts: AsyncIterable<Buffer<ArrayBuffer>>, signal: AbortSignal) {
    const stop = new AbortController();
    const each = AbortSignal.any([signal, stop.signal]);
    const sending = new Set<Promise<void>>();
    let failed: { error: unknown } | undefined;
    let count = 0;
    try {
      for await (const bytes of parts) {
        const task: Promise<void> = this.resend('/part/' + id + '/' + count++, { text: bytes, attachments: [], size: bytes.length }, each)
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

  /** Tell the host to let go of the parts of a body that will not follow. It frees them with the lease at the latest. */
  private forgetParts(id: string) {
    if (this.closed.aborted) return;
    const signal = bounded(this.closed, 2000);
    void this.http.exchange('/part/' + id, this.http.body({}), this.lease, { method: 'DELETE', signal }).catch(() => {});
  }

  /**
   * Send a build or a file: in one request when it fits one, and ahead in
   * parts when it does not. The host takes a body sent in parts once, however
   * often its request arrives. `repeat` says a second copy of a body sent in
   * one request is safe too. `headers` go on the request the host answers.
   */
  private async stream(
    path: string,
    source: AsyncIterable<string | Buffer>,
    signal: AbortSignal,
    repeat: boolean,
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
      for (let failures = 0; ; ) {
        try {
          const answer = await this.http.exchange(path, body, this.lease, { signal, headers });
          return decode<{ path?: string }>(answer).path;
        } catch (error) {
          signal.throwIfAborted();
          if (!(repeat || body.parts) || !this.again(error)) throw error;
          await this.backoff(failures++, signal);
        }
      }
    } catch (error) {
      if (!second.done) this.forgetParts(id);
      throw error;
    } finally {
      await parts.return(undefined);
    }
  }

  /**
   * Send a build or a file unless the host has received the same bytes
   * before: it is asked first, by the sha256 of what would be sent, and a host
   * that has them answers with its copy. `build` is the name a build has in
   * the project. Resolves to the path on the host.
   */
  private async sendOnce(
    path: string,
    source: () => AsyncIterable<string | Buffer>,
    digest: string,
    signal: AbortSignal,
    repeat: boolean,
    build?: string,
  ) {
    const headers = { [digestHeader]: digest, ...(build !== undefined && { [buildHeader]: encodeURIComponent(build) }) };
    const nothing = this.http.body({});
    for (let failures = 0; ; ) {
      try {
        // Asking changes nothing a second copy would not, so it is repeated however it failed to answer.
        const held = decode<{ path?: string }>(await this.http.exchange('/have' + path, nothing, this.lease, { signal, headers })).path;
        if (held !== undefined) return held;
        break;
      } catch (error) {
        signal.throwIfAborted();
        if (!this.again(error)) throw error;
        await this.backoff(failures++, signal);
      }
    }
    return this.stream(path, source(), signal, repeat, headers);
  }

  /** Read an attachment, again from the start when the connection breaks. */
  private async fetch<T>(id: string, read: (signal: AbortSignal) => Promise<T>, signal = this.closed) {
    const started = performance.now();
    for (let failures = 0; ; ) {
      try {
        const value = await read(signal);
        this.freed.push(id);
        return value;
      } catch (cause) {
        if (cause instanceof ConnectionError) throw cause;
        // A file the host cannot read to its end looks like a cut connection every time.
        if (!(cause instanceof Interrupted) || signal.aborted || performance.now() - started > this.retryMs) {
          throw new TransferError('Remote binary transfer failed', { cause });
        }
        await this.backoff(failures++, signal);
      }
    }
  }

  /** Process one host message. Callbacks and answers never wait for an earlier event's download. */
  private receive(line: string) {
    let binary = false;
    const frame = decode<Frame>(line, () => {
      binary = true;
      return new Blob();
    });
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
          // Host messages arrive outside the async scope of the step that caused the snapshot.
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

  /** Withdraw a call. Resolves to whether it can have run, which no answer leaves open. */
  private async withdraw(id: string, reason: Error): Promise<boolean> {
    const signal = bounded(this.closed, this.retryMs);
    const body = this.http.body({ id, reason });
    for (let failures = 0; !signal.aborted; ) {
      try {
        const answer = await this.http.exchange('/abort', body, this.lease, { signal, idleMs: this.holdMs });
        return decode<{ value: { result: boolean } }>(answer).value.result;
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

  /** Drop all waiters when the lease ends. `reason` says the host was lost, and is what they then fail with. */
  stop(reason?: EngineError) {
    if (this.lifetime.signal.aborted) return;
    this.reason = reason;
    this.link.leave(this);
    this.lifetime.abort();
    if (this.opened) {
      // Frees the host at once when it can hear this. When it cannot, the lease runs out on its own.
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

  /** Keep few readings so a clock that is stepped mid-run is forgotten within seconds. */
  private sync(at: number) {
    this.heard = performance.now();
    this.leads.push(at - Date.now());
    if (this.leads.length > 5) this.leads.shift();
  }

  /** The answer is a numbered message, so it waits for the events before it and survives a lost response. */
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
    // The largest reading is the closest and still never ahead of the host, so the host expires a call no later than here.
    if (budget !== undefined) command.deadline = Date.now() + Math.ceil(budget) + Math.max(...this.leads);
    let expired = false;
    let arrived: Promise<boolean> | undefined;
    const abort = () => {
      // An answer the host cannot give in time counts as arrived: the action may still run there.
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
        this.deliver(path, command, AbortSignal.any([signal, this.closed]), method).catch((error) => {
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

  /**
   * Sends the runner's build of the app when the config asked for that. Only
   * the provision owner or an unprovisioned standalone runtime does.
   */
  private async upload({ app, projectRoot, signal }: EngineProvisionOptions | EngineStartOptions<unknown>) {
    if (!this.uploadApp || app.declared.appPath === undefined) return;
    if (!this.uploads) {
      throw new ConfigurationError('INVALID_CONFIG', 'remote({ uploadApp: true }) needs allowUploads: true on the host');
    }
    const name = buildPath(app) as string;
    const file = resolvePath(projectRoot, app.declared.appPath as string);
    // The archive is named as a test's own `install(path)` of this build names it, so that is the same bytes to the host.
    const leaf = name.split('/').at(-1) as string;
    const transfer = AbortSignal.any([signal, this.closed]);
    try {
      const digest = await archiveDigest(file, leaf, transfer);
      // A build that fits one request is not repeated when cut: the host takes one build, and may have this one.
      await this.sendOnce('/upload', () => archive(file, leaf, transfer), digest, transfer, false, name);
    } catch (error) {
      if (signal.aborted) throw callAborted(signal, 'Uploading remote build');
      if (this.closed.aborted) throw this.gone(false);
      throw error;
    }
  }

  /** Keep the host's opaque resources there and send their indices back at start. */
  async provision(input: EngineProvisionOptions) {
    const { onEvent, signal, projectRoot: _projectRoot, ...options } = input;
    await this.upload(input);
    const id = randomUUID();
    this.events.set(id, {
      onEvent: (event) => {
        if (event.type === 'notice') onEvent(event);
      },
    });
    const result = await this.call<EngineProvisionResult<number>>('/provision', { id, options: sendable(options) }, signal);
    const count = result.resources?.length ?? Math.min(input.demand, result.limit ?? input.demand);
    const resources: Ticket[] = Array.from({ length: count }, (_, index) => ({ owner: this.id, index, route: this.route }));
    return { ...result, resources };
  }

  /** Keep reservation callbacks live until the runtime releases them. */
  async start(input: EngineStartOptions<unknown>, index?: number): Promise<EngineRuntime> {
    const { onEvent, signal, projectRoot: _projectRoot, getReservedResources, ...options } = input;
    if (index === undefined) await this.upload(input);
    const id = randomUUID();
    if (getReservedResources) {
      this.callbacks.handle(id, async (_, ctx) => [...(await getReservedResources(ctx.signal))]);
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

  /** Install only the operations advertised by this particular handle. */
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
    const files = sessionFiles(channel.closed, async (source, transferSignal, digest) => {
      // The host keeps one copy of the same bytes, so a second one is safe.
      const path = await this.sendOnce('/files/' + session, source, await digest(), transferSignal, true);
      if (!path) throw new Error('Missing staged path');
      return path;
    });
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
        () => importExtension({ engine: this.engine, channel, opened: extension, files, projectRoot }),
        signal,
        'Opening remote session',
      );
      // After the import, whose own traffic says nothing about the app.
      if (ahead?.info) this.ahead.set(session, ahead.info);
      return {
        ...proxy(manifest, files, projectRoot, async (method, args, { signal: callSignal, ...call }, mutation) => {
          const read = this.ahead.get(session);
          // Nothing else in flight: the facts the host reads after this flush are of an app nothing else touched.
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
            // Whatever started or arrived meanwhile may have changed them after the host read them.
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
      // Only this session ends: the lease and its other sessions are the worker's.
      else if (signal.aborted) void this.discard(session, path, callAborted(signal, path));
      channel.close();
      this.peers.delete(session);
      this.events.delete(session);
      this.activity.delete(session);
      throw error;
    }
  }

  /** End a session whose launch the caller gave up on, as the host may have opened it all the same. */
  private async discard(session: string, path: string, reason: Error) {
    // Asked first, so the host has aborted the launch, or knows to refuse it, before it is told to dispose.
    if (!(await this.withdraw(session, reason))) return;
    await this.dispose(path, { id: randomUUID(), session }, { signal: AbortSignal.timeout(5000) }).catch(() => {});
  }

  /** Forward cleanup budgets and revocable reuse permission. */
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

  /** End the lease even if the remote disposer rejects. */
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
