import { AsyncLocalStorage } from 'node:async_hooks';
import { rm } from 'node:fs/promises';
import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  raceAbort,
  EngineError,
  type Engine,
  type EngineRuntime,
  type EngineProvisionResult,
  type EngineSessionHandle,
  type EngineProvisionOptions,
  type EngineStartOptions,
  type EngineLaunchOptions,
  type EngineEvent,
} from '@e2e-dev/core/engine';
import { exportExtension, startInOrder } from './extension/index.ts';
import { Peer } from './peer.ts';
import { expose, readAhead } from './operations.ts';
import { unpackOptions } from './options.ts';
import { buildPath, scratch, sessionFiles } from './uploads.ts';
import type { Cache } from './cache.ts';
import { Parts } from './parts.ts';
import { Log, type Urgency } from './log.ts';
import { failure, encode, type Batch, type Command, type Frame } from './wire.ts';

const operationScope = new AsyncLocalStorage<string>();
/** How much one run may send to the host, its build and the files its tests pass by path together. */
const receiveBytes = 8 * 1024 ** 3;
/** The most one operation's request holds, however it arrives. */
export const requestBytes = 16 * 1024 * 1024;
/** How long a release waits for calls it has aborted before it disposes of what they used. */
const settleMs = 5000;
const disposeMs = 10_000;

interface Session {
  handle: EngineSessionHandle;
  peer: Peer;
  calls: ReturnType<typeof expose>['calls'];
}

/** Fail closed for stale ids, including those from an earlier run. */
function required<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new EngineError('INVALID_STATE', 'Unknown or closed remote resource', { retryable: false });
  }
  return value;
}

/** Bounded, because a copy or an abort of a call only trails it by as long as the runner keeps retrying. */
function remember(ids: Set<string>, id: string) {
  ids.add(id);
  if (ids.size > 65536) ids.delete(required(ids.values().next().value));
}

/** All mutable host state belongs to the runner holding the lease. */
export class Run {
  /** Calls whose runner left before the request arrived, as a proxy can deliver it late. */
  private readonly left = new Set<string>();
  /** Recent calls that did arrive: a copy of one never runs again, and a late abort hears that it may have run. */
  private readonly arrived = new Set<string>();
  /** The lease ran out, though its workers may still hold theirs. */
  gone = false;
  releasing = false;
  private readonly log = new Log();
  /** Resolves each running call once its answer is in the log. */
  private readonly answers = new Map<string, () => void>();
  /** Calls with a request open that will take their answer. */
  private readonly held = new Map<string, number>();
  private readonly blobs = new Map<string, Blob | (() => AsyncIterable<string | Buffer>)>();
  private readonly root: Promise<string>;
  private readonly lifetime = new AbortController();
  private readonly active = new Map<string, AbortController>();
  private readonly runtimes = new Map<string, EngineRuntime>();
  private readonly sessions = new Map<string, Session>();
  private readonly work = new Set<Promise<unknown>>();
  private readonly callbacks: Peer;
  capacity = 0;
  private provisioned?: EngineProvisionResult<unknown>;
  /** The runner's build: the name it has in the runner's project, and where the host keeps it. */
  private build?: { name: string; digest: string; path: string };
  private extraction: Promise<string> | undefined;
  private closing?: Promise<void>;
  /** Bytes this run and its workers sent that are still on disk. */
  private received = 0;
  private readonly parts: Parts;
  /** Operations whose body came in parts and was let go of. A copy of one is known by its ids alone. */
  private readonly consumed = new Map<string, Command>();
  /** Builds and files that came in parts, by their parts header, so a copy of the request gets the first one's answer. */
  private readonly commits = new Map<string, Promise<unknown>>();

  constructor(
    readonly id: string,
    readonly engine: Engine,
    readonly owner: Run | undefined,
    private readonly token: string,
    private readonly uploads: boolean,
    /** The host's own project, which the engine resolves what it installs and relative paths against. */
    private readonly projectRoot: string,
    /** The runner fell too far behind for its answers to be kept. */
    private readonly overflow: () => void,
    /** What the host has received, which a run takes by digest instead of being sent it again. */
    private readonly cache: Cache,
  ) {
    this.root = owner?.root ?? scratch();
    this.parts = new Parts(this.root, (bytes) => this.charge(bytes));
    this.callbacks = this.channel('');
  }

  /** Attach lease-scoped references to the JSON envelope. */
  envelope(value: unknown) {
    return encode(value, this.token, (blob) => {
      const id = randomUUID();
      this.blobs.set(id, blob);
      return id;
    });
  }

  /** Open an attachment. It stays available, as the response that carries it can be cut. */
  take(id: string) {
    const blob = required(this.blobs.get(id));
    return blob instanceof Blob ? { size: blob.size, source: blob.stream() } : { source: blob() };
  }

  /** Let go of what the runner has. */
  acknowledge(after: number, freed: string[]) {
    this.log.ack(after);
    for (const id of freed) this.blobs.delete(id);
    const dropped = this.log.takeDropped();
    if (dropped) {
      const event: EngineEvent = { type: 'notice', message: `Remote runner fell behind, ${dropped} events dropped` };
      for (const id of this.sessions.keys()) this.append({ kind: 'event', id, event }, 'soon');
    }
  }

  /** Everything the runner has not acknowledged. */
  batch() {
    const { from, body } = this.log.read();
    const head: Batch = { at: Date.now(), from, ...(this.log.closed && { gone: true }) };
    return JSON.stringify(head) + '\n' + body;
  }

  /** Hold a poll until there is something to say. */
  poll(ms: number, gone: AbortSignal) {
    return this.log.wait(ms, gone);
  }

  /** Hold a request until its call has answered, so that its reply can carry the answer. */
  async hold(id: string, answered: Promise<void>, ms: number, gone: AbortSignal) {
    this.held.set(id, (this.held.get(id) ?? 0) + 1);
    let stop: () => void;
    const over = new Promise<void>((resolve) => (stop = resolve));
    const timer = setTimeout(stop!, ms);
    gone.addEventListener('abort', stop!, { once: true });
    this.lifetime.signal.addEventListener('abort', stop!, { once: true });
    if (gone.aborted || this.lifetime.signal.aborted) stop!();
    try {
      await Promise.race([answered, over]);
    } finally {
      clearTimeout(timer);
      gone.removeEventListener('abort', stop!);
      this.lifetime.signal.removeEventListener('abort', stop!);
      const count = this.held.get(id)! - 1;
      if (count) this.held.set(id, count);
      else this.held.delete(id);
    }
  }

  private append(frame: Frame, urgency: Urgency) {
    let line: string;
    try {
      line = this.envelope(frame);
    } catch (error) {
      if (frame.kind !== 'event') throw error;
      const event: EngineEvent = { type: 'notice', message: 'Remote event encoding failed' };
      line = this.envelope({ kind: 'event', id: frame.id, event });
    }
    if (!this.log.push(line, urgency, frame.kind === 'event' || frame.kind === 'timing')) this.overflow();
  }

  /** Put a call's answer in the log, and wake the request that holds for it. */
  private answer(id: string, frame: Frame) {
    this.append(frame, this.held.has(id) ? 'carried' : 'now');
    this.answers.get(id)?.();
    this.answers.delete(id);
  }

  /** Start a call once however often it arrives. Resolves when its answer is in the log. */
  submit(path: string, command: Command): Promise<void> {
    const { id, message } = command;
    const key = message?.id ?? id;
    if (this.arrived.has(id)) {
      if (!this.answers.has(key)) return Promise.resolve();
      const first = this.answers.get(key)!;
      return new Promise((resolve) => {
        this.answers.set(key, () => {
          first();
          resolve();
        });
      });
    }
    if (path === '/channel') {
      const peer = command.session ? required(this.sessions.get(command.session)).peer : this.callbacks;
      const received = required(message);
      remember(this.arrived, id);
      const answered =
        received.kind === 'request'
          ? new Promise<void>((resolve) => this.answers.set(key, resolve))
          : Promise.resolve();
      operationScope.run(received.id, () => peer.receive(received));
      return answered;
    }
    remember(this.arrived, id);
    const answered = new Promise<void>((resolve) => this.answers.set(key, resolve));
    void this.request(path, command).then((outcome) => {
      try {
        this.answer(id, { kind: 'done', id, ...outcome });
      } catch (error) {
        this.answer(id, { kind: 'done', id, error: failure(error) });
      }
    });
    return answered;
  }

  /** Route extension calls and run-level reservation queries independently. */
  private channel(session: string) {
    return new Peer(async (message) => {
      const frame: Frame = { kind: 'channel', session, message };
      if (message.kind === 'reply') this.answer(message.id, frame);
      else this.append(frame, 'now');
    });
  }

  /** Count `bytes` more on disk against the run's cap, or fewer. Throws past the cap, with the bytes counted. */
  private charge(bytes: number): void {
    if (this.owner) return this.owner.charge(bytes);
    this.received += bytes;
    if (bytes > 0 && this.received > receiveBytes) {
      throw new EngineError('ENGINE_FAILURE', 'Remote run exceeds the 8 GiB a host accepts in uploaded builds and files', {
        retryable: false,
      });
    }
  }

  /** Count what arrives against the run's cap. `counted` is the total so far, which a failed transfer gives back. */
  private async *metered(source: AsyncIterable<Buffer>, counted: { bytes: number }) {
    for await (const chunk of source) {
      counted.bytes += chunk.length;
      this.charge(chunk.length);
      yield chunk;
    }
  }

  /** Keep one part of a body that is too large for one request. */
  async part(id: string, index: number, bytes: Buffer) {
    this.lifetime.signal.throwIfAborted();
    await this.parts.write(id, index, bytes);
  }

  /** Let go of the parts of a body the runner gave up on. */
  async forget(id: string) {
    await this.parts.drop(id);
  }

  /**
   * The command of a request whose body came in parts. The parts stay until
   * the command is `consumed`, as this copy of the request may never run it.
   */
  async command(sent: string, parse: (bytes: Buffer<ArrayBuffer>) => Command): Promise<Command> {
    try {
      const body = await this.parts.open(sent);
      if (body.bytes > requestBytes) {
        await this.parts.drop(body.id);
        throw new Error('Remote request exceeds 16 MiB');
      }
      const chunks: Buffer[] = [];
      for await (const chunk of body.read()) chunks.push(chunk);
      return parse(Buffer.concat(chunks));
    } catch (error) {
      // Another copy of the request ran it first and removed the parts.
      const copy = this.consumed.get(sent);
      if (copy) return copy;
      throw error;
    }
  }

  /** The command that came in parts was submitted: remove them, and know a later copy by its ids. */
  async consume(sent: string, { id, message }: Command) {
    // Only the ids of a call that arrived are read, so the copy carries no payload.
    const copy: Command = { id, ...(message && { message: { kind: 'abort', id: message.id, reason: new Error('Sent before') } }) };
    this.consumed.set(sent, copy);
    if (this.consumed.size > 1024) this.consumed.delete(required(this.consumed.keys().next().value));
    await this.parts.drop(sent.split(':')[0]!);
  }

  /**
   * Take a streamed body: the request's own, counted as it arrives, or one
   * sent ahead in parts, which were counted then. A body that fails is given
   * back to the run's cap, after `consume` removed what it had written.
   */
  private async incoming<T>(
    source: IncomingMessage,
    sent: string | undefined,
    signal: AbortSignal,
    consume: (chunks: AsyncIterable<Buffer>) => Promise<T>,
  ): Promise<T> {
    if (sent === undefined) {
      const interrupt = () => source.destroy();
      signal.addEventListener('abort', interrupt, { once: true });
      const counted = { bytes: 0 };
      try {
        return await consume(this.metered(source.iterator({ destroyOnReturn: false }), counted));
      } catch (error) {
        this.charge(-counted.bytes);
        throw error;
      } finally {
        signal.removeEventListener('abort', interrupt);
      }
    }
    source.resume();
    const body = await this.parts.open(sent);
    try {
      const value = await consume(body.read());
      // What was extracted takes the place of the parts on disk, and in the count.
      await this.parts.drop(body.id, false);
      return value;
    } catch (error) {
      await this.parts.drop(body.id);
      throw error;
    }
  }

  /** Run `commit` once for a body sent in parts, whose request may arrive more than once. */
  private once<T>(sent: string | undefined, commit: () => Promise<T>): Promise<T> {
    if (sent === undefined) return commit();
    const known = this.commits.get(sent) as Promise<T> | undefined;
    if (known) return known;
    const first = commit();
    first.catch(() => {});
    this.commits.set(sent, first);
    if (this.commits.size > 1024) this.commits.delete(required(this.commits.keys().next().value));
    return first;
  }

  /** The cached copy of a file the runner would send to a live session, held for this run. Undefined when it has to be sent. */
  haveFile(session: string, digest: string) {
    required(this.sessions.get(session)).peer.closed.throwIfAborted();
    return this.cache.acquire(digest, this);
  }

  /**
   * Receive data only for a live session, independently of build uploads.
   * `sent` names a body that came in parts. It lands in the host's cache, and
   * only under the `digest` its bytes hash to.
   */
  receiveFile(session: string, source: IncomingMessage, sent: string | undefined, digest: string) {
    return this.once(sent, async () => {
      const signal = required(this.sessions.get(session)).peer.closed;
      signal.throwIfAborted();
      // The cache removes a partial copy.
      const task = this.incoming(source, sent, signal, (chunks) => this.cache.store(digest, this, chunks, signal));
      this.work.add(task);
      try {
        return await task;
      } finally {
        this.work.delete(task);
      }
    });
  }

  /** Refuse a build this run may not send: a worker's, a second one, or any when the host allows none. */
  private admit() {
    this.lifetime.signal.throwIfAborted();
    if (this.owner || !this.uploads || this.extraction || this.build) {
      throw new Error('Upload refused. Check allowUploads');
    }
  }

  /** Make `path` the run's build. An archive is named by the last component of the name the runner declares. */
  private publish(name: string, digest: string, path: string) {
    if (basename(path) !== name.split('/').at(-1)) throw new Error('Mismatched app upload');
    this.build = { name, digest, path };
    return path;
  }

  /**
   * Take the cached copy of the build the runner would send, under every
   * check an upload passes. Undefined when it has to be sent.
   */
  haveBuild(digest: string, name: string) {
    // The same question again, as its answer was lost.
    if (this.build?.digest === digest && this.build.name === name) return this.build.path;
    this.admit();
    const path = this.cache.acquire(digest, this);
    return path === undefined ? undefined : this.publish(name, digest, path);
  }

  /** Accept a single archive, streamed or sent in parts, and publish its path only after extraction. */
  upload(source: IncomingMessage, sent: string | undefined, digest: string, name: string) {
    return this.once(sent, async () => {
      this.admit();
      const { signal } = this.lifetime;
      const task = this.incoming(source, sent, signal, (chunks) => this.cache.store(digest, this, chunks, signal));
      this.extraction = task;
      this.work.add(task);
      try {
        this.publish(name, digest, await task);
      } finally {
        this.extraction = undefined;
        this.work.delete(task);
      }
    });
  }

  /** Tell the caller whether the call it gives up on can have run. One that comes later is refused. */
  abort({ id, reason }: Command) {
    this.active.get(id)?.abort(reason);
    const arrived = this.active.has(id) || this.arrived.has(id);
    if (!arrived) remember(this.left, id);
    return { result: arrived };
  }

  /** Keep cancellation independent of operations waiting on the engine. */
  private async request(path: string, command: Command): Promise<{ result?: unknown; error?: Error }> {
    const { id } = command;
    if (this.left.delete(id)) return { error: new EngineError('CANCELLED', 'Remote caller left', { retryable: false }) };
    const controller = new AbortController();
    this.active.set(id, controller);
    if (command.reuse) {
      const reuse = new AbortController();
      this.active.set(id + '/reuse', reuse);
      if (this.left.delete(id + '/reuse')) reuse.abort();
    }
    const signal = AbortSignal.any([controller.signal, this.lifetime.signal]);
    const remaining = command.deadline === undefined ? undefined : command.deadline - Date.now();
    const timer =
      remaining === undefined
        ? undefined
        : setTimeout(
            () =>
              controller.abort(
                new EngineError('OPERATION_TIMEOUT', 'Remote operation timed out', { retryable: false }),
              ),
            Math.min(2147483647, Math.max(0, remaining)),
          ).unref();
    const task = operationScope.run(id, () => this.execute(path, command, signal));
    this.work.add(task);
    try {
      return { result: await task };
    } catch (error) {
      return { error: failure(error) };
    } finally {
      clearTimeout(timer);
      this.active.delete(id);
      this.active.delete(id + '/reuse');
      this.work.delete(task);
    }
  }

  /** Only the provision that issued the ticket can resolve its opaque resource. */
  private resourceAt(index: unknown) {
    if (!this.owner) return {};
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= this.owner.capacity) {
      throw new Error('Invalid remote resource ticket');
    }
    const resources = required(this.owner.provisioned).resources;
    return resources ? { resource: resources[index] } : {};
  }

  /** Map HTTP routes to the hosted engine's lifecycle and bound operations. */
  private async execute(path: string, command: Command, signal: AbortSignal) {
    const { id, options, runtime, session } = command;
    if (command.deadline !== undefined && command.deadline <= Date.now()) {
      throw new EngineError('OPERATION_TIMEOUT', 'Remote operation timed out', { retryable: false });
    }
    signal.throwIfAborted();
    if (command.deadline !== undefined) {
      const remaining = command.deadline - Date.now();
      if (remaining <= 0) {
        throw new EngineError('OPERATION_TIMEOUT', 'Remote operation timed out', { retryable: false });
      }
      if (options && 'timeoutMs' in options && typeof options.timeoutMs === 'number') {
        Object.assign(options, { timeoutMs: Math.min(options.timeoutMs, remaining) });
      }
    }
    if (options && 'overrides' in options && options.overrides !== undefined) {
      Object.assign(options, { overrides: unpackOptions(options.overrides, 'overrides') });
    }
    const onEvent = (event: EngineEvent) => {
      const operation = operationScope.getStore();
      this.append({ kind: 'event', id, event, ...(operation && { operation }) }, 'soon');
    };
    const reuseSignal = this.active.get(id + '/reuse')?.signal;
    const disposal = {
      ...options,
      signal,
      ...(reuseSignal && { reuseSignal: AbortSignal.any([reuseSignal, this.lifetime.signal]) }),
    };
    if (path === '/provision' || path === '/start') {
      const input = options as EngineProvisionOptions | EngineStartOptions<unknown>;
      // A build the runner sent is in the host's cache. Any other path names an app on this machine.
      const sent = (this.owner ?? this).build;
      if (sent !== undefined && sent.name !== buildPath(input.app)) throw new Error('Mismatched app upload');
      const app = sent ? { ...input.app, declared: { ...input.app.declared, appPath: sent.path } } : input.app;
      const common = { app, projectRoot: this.projectRoot, signal, onEvent };
      signal.throwIfAborted();
      if (path === '/provision') {
        if (this.owner || this.provisioned) throw new Error('Already provisioned');
        const result = (await this.engine.provision?.({ ...(input as EngineProvisionOptions), ...common })) ?? {};
        if (this.lifetime.signal.aborted) {
          await result.dispose?.({ signal: AbortSignal.timeout(5000) });
          signal.throwIfAborted();
        }
        this.provisioned = result;
        const { dispose: _dispose, resources, ...rest } = result;
        const { demand } = input as EngineProvisionOptions;
        this.capacity = resources?.length ?? Math.min(demand, result.limit ?? demand);
        return { ...rest, ...(resources && { resources: resources.map((_, index) => index) }) };
      }
      const { resource, ...start } = input as EngineStartOptions<unknown>;
      const getReservedResources = async (requestSignal: AbortSignal) =>
        (await this.callbacks.request(id, null, { signal: requestSignal })) as string[];
      const instance = (await this.engine.start?.({
        ...start,
        ...common,
        ...this.resourceAt(resource),
        ...(command.reservations && { getReservedResources }),
      })) ?? {
        async launch() {
          return { async dispose() {} };
        },
        async dispose() {},
      };
      if (this.lifetime.signal.aborted) {
        await instance.dispose({ signal: AbortSignal.timeout(5000) });
        signal.throwIfAborted();
      }
      const key = randomUUID();
      this.runtimes.set(key, instance);
      return key;
    }
    if (path === '/session') {
      const key = required(runtime);
      const onTiming = (phase: string, duration: number) => {
        this.append({ kind: 'timing', id, phase, duration }, 'carried');
      };
      const handle = await required(this.runtimes.get(key)).launch({
        ...(options as EngineLaunchOptions),
        signal,
        onEvent,
        ...(command.timing && { onTiming }),
      });
      const peer = this.channel(id);
      try {
        signal.throwIfAborted();
        const { manifest, calls } = expose(handle);
        this.sessions.set(id, { handle, peer, calls });
        const files = sessionFiles(peer.closed, async (source, transferSignal) => {
          const reference = randomUUID();
          this.blobs.set(reference, source);
          try {
            const destination = await peer.request('files.receive', reference, { signal: transferSignal });
            if (typeof destination !== 'string') throw new Error('Missing staged path');
            return destination;
          } finally {
            this.blobs.delete(reference);
          }
        });
        const extension = await exportExtension({ engine: this.engine, handle, channel: peer, files, signal });
        return {
          manifest,
          ...(extension !== undefined && { extension }),
          ahead: await readAhead(calls, peer.closed, command.deadline),
        };
      } catch (error) {
        this.sessions.delete(id);
        peer.close();
        await handle.dispose({ signal: AbortSignal.timeout(5000) });
        throw error;
      }
    }
    if (path === '/runtime/' + runtime) {
      const key = required(runtime);
      const instance = required(this.runtimes.get(key));
      this.runtimes.delete(key);
      await instance.dispose(disposal);
      return;
    }
    const key = required(session);
    const current = required(this.sessions.get(key));
    if (path === '/session/' + key) {
      this.sessions.delete(key);
      current.peer.close();
      await current.handle.dispose(disposal);
      return;
    }
    const prefix = '/session/' + key + '/e2e/';
    if (!path.startsWith(prefix)) throw new Error('Invalid remote operation');
    const method = path.slice(prefix.length);
    return startInOrder(current.peer, command.seq, signal, async () => {
      const result = await required(current.calls.get(method))(...required(command.args), { ...options, signal });
      if (method !== 'flush') return result;
      return { ahead: await readAhead(current.calls, current.peer.closed, command.deadline) };
    });
  }

  /**
   * Disconnect and explicit release share the same idempotent cleanup.
   * `timeoutMs` is what the caller allows each disposer.
   */
  close(timeoutMs = disposeMs) {
    return (this.closing ??= this.release(timeoutMs));
  }

  /** Attempt every release even when an earlier disposer failed. */
  private async release(timeoutMs: number) {
    this.log.close();
    this.lifetime.abort();
    this.callbacks.close();
    for (const { peer } of this.sessions.values()) peer.close();
    const errors: unknown[] = [];
    // The budgets below are unreferenced timers, and an engine's disposer may hold nothing open
    // either. Without this the process could exit halfway, leaving the engine's resources behind.
    const alive = setInterval(() => {}, 60_000);
    try {
      // The calls were aborted above. One that ignores that must not use up what the disposers get.
      const settled = AbortSignal.timeout(Math.min(settleMs, timeoutMs));
      try {
        await raceAbort(Promise.allSettled(this.work), settled, 'waiting for remote calls');
      } catch (error) {
        errors.push(error);
      }
      // Sessions, then the runtimes under them, then the provision. Each level has a budget of its own.
      for (const level of [
        Array.from(this.sessions.values(), (s) => s.handle),
        [...this.runtimes.values()],
        [this.provisioned],
      ]) {
        const signal = AbortSignal.timeout(timeoutMs);
        const outcomes = await Promise.allSettled(
          level.map(async (item) => {
            if (item?.dispose) await raceAbort(item.dispose({ signal, timeoutMs }), signal, 'releasing remote resources');
          }),
        );
        for (const outcome of outcomes) if (outcome.status === 'rejected') errors.push(outcome.reason);
      }
      await this.extraction?.catch(() => {});
      await this.parts.clear();
      await this.cache.release(this);
      if (!this.owner) await rm(await this.root, { recursive: true, force: true });
    } finally {
      clearInterval(alive);
    }
    if (errors.length) throw errors[0];
  }
}
