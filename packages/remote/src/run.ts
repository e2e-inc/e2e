import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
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
import { buildPath, copyTree, scratch, sessionFiles } from './uploads.ts';
import type { Cache } from './cache.ts';
import { Parts } from './parts.ts';
import { Log, type Urgency } from './log.ts';
import { blobBytes, failure, encode, requestBytes, type Batch, type Command, type Frame } from './wire.ts';

const operationScope = new AsyncLocalStorage<string>();
const receiveBytes = 8 * 1024 ** 3;
const settleMs = 5000;
const disposeMs = 10_000;

interface Session {
  handle: EngineSessionHandle;
  peer: Peer;
  calls: ReturnType<typeof expose>['calls'];
}

function required<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new EngineError('INVALID_STATE', 'Unknown or closed remote resource', { retryable: false });
  }
  return value;
}

function remember(ids: Set<string>, id: string) {
  ids.add(id);
  if (ids.size > 65536) ids.delete(required(ids.values().next().value));
}

export class Quota {
  private received = 0;

  charge(bytes: number) {
    this.received += bytes;
    if (bytes > 0 && this.received > receiveBytes) {
      throw new EngineError('ENGINE_FAILURE', 'Remote run exceeds the 8 GiB a host accepts in uploaded builds and files', {
        retryable: false,
      });
    }
  }

  reset() {
    this.received = 0;
  }
}

export class Run {
  private readonly left = new Set<string>();
  private readonly arrived = new Set<string>();
  gone = false;
  releasing = false;
  private readonly log = new Log();
  private readonly answers = new Map<string, () => void>();
  private readonly held = new Map<string, number>();
  private readonly blobs = new Map<string, Blob | (() => AsyncIterable<string | Buffer>)>();
  private readonly root: Promise<string>;
  private readonly lifetime = new AbortController();
  private readonly active = new Map<string, AbortController>();
  private readonly runtimes = new Map<string, EngineRuntime>();
  private readonly sessions = new Map<string, Session>();
  private readonly work = new Set<Promise<unknown>>();
  private readonly broken: unknown[] = [];
  private readonly callbacks: Peer;
  capacity = 0;
  private provisioned?: EngineProvisionResult<unknown>;
  private build?: { name: string; digest: string; path: string };
  private extraction: Promise<string | undefined> | undefined;
  private closing?: Promise<void>;
  private readonly parts: Parts;
  private readonly consumed = new Map<string, Command>();
  private readonly commits = new Map<string, Promise<unknown>>();
  private readonly holders = new Map<number, Run>();
  private readonly unclean = new Map<number, unknown>();

  constructor(
    readonly id: string,
    public engine: Engine,
    readonly owner: Run | undefined,
    private readonly token: string,
    private readonly projectRoot: string,
    private readonly overflow: () => void,
    private readonly cache: Cache,
    private readonly quota: Quota,
    private readonly appPath: string | undefined,
    private readonly withBuild: (path: string) => Engine,
    private readonly evict: (run: Run) => Promise<void>,
  ) {
    this.root = owner?.root ?? scratch();
    this.parts = new Parts(this.root, (bytes) => this.charge(bytes));
    this.callbacks = this.channel('');
  }

  envelope(value: unknown) {
    return encode(value, this.token, (blob) => {
      const id = randomUUID();
      this.blobs.set(id, blob);
      return id;
    });
  }

  take(id: string) {
    const blob = required(this.blobs.get(id));
    return blob instanceof Blob ? { size: blob.size, source: blob.stream() } : { source: blob() };
  }

  acknowledge(after: number, freed: string[]) {
    this.log.ack(after);
    for (const id of freed) this.blobs.delete(id);
    const dropped = this.log.takeDropped();
    if (dropped) {
      const event: EngineEvent = { type: 'notice', message: `Remote runner fell behind, ${dropped} events dropped` };
      for (const id of this.sessions.keys()) this.append({ kind: 'event', id, event }, 'soon');
    }
  }

  batch() {
    const { from, body } = this.log.read();
    const head: Batch = { at: Date.now(), from, ...(this.log.closed && { gone: true }) };
    return JSON.stringify(head) + '\n' + body;
  }

  poll(ms: number, gone: AbortSignal) {
    return this.log.wait(ms, gone);
  }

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
    const droppable =
      frame.kind === 'timing' || (frame.kind === 'event' && frame.event.type !== 'error' && frame.event.type !== 'pageError');
    if (!this.log.push(line, urgency, droppable)) this.overflow();
  }

  private answer(id: string, frame: Frame) {
    this.append(frame, this.held.has(id) ? 'carried' : 'now');
    this.answers.get(id)?.();
    this.answers.delete(id);
  }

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

  private channel(session: string) {
    return new Peer(async (message) => {
      const frame: Frame = { kind: 'channel', session, message };
      if (message.kind === 'reply') this.answer(message.id, frame);
      else this.append(frame, 'now');
    });
  }

  private charge(bytes: number): void {
    this.quota.charge(bytes);
  }

  private async *metered(source: AsyncIterable<Buffer>, counted: { bytes: number }) {
    for await (const chunk of source) {
      counted.bytes += chunk.length;
      this.charge(chunk.length);
      yield chunk;
    }
  }

  async part(id: string, index: number, bytes: Buffer, memory = false) {
    this.lifetime.signal.throwIfAborted();
    await this.parts.write(id, index, bytes, memory);
  }

  async forget(id: string) {
    await this.parts.drop(id);
  }

  async command(sent: string, parse: (bytes: Buffer<ArrayBuffer>) => Command): Promise<Command> {
    try {
      const body = await this.parts.open(sent, true);
      if (body.bytes > requestBytes + blobBytes) {
        await this.parts.drop(body.id);
        throw new Error('Remote request exceeds 16 MiB');
      }
      const chunks: Buffer[] = [];
      for await (const chunk of body.read()) chunks.push(chunk);
      return parse(Buffer.concat(chunks));
    } catch (error) {
      const copy = this.consumed.get(sent);
      if (copy) return copy;
      throw error;
    }
  }

  async consume(sent: string, { id, message }: Command) {
    const copy: Command = { id, ...(message && { message: { kind: 'abort', id: message.id, reason: new Error('Sent before') } }) };
    this.consumed.set(sent, copy);
    if (this.consumed.size > 1024) this.consumed.delete(required(this.consumed.keys().next().value));
    await this.parts.drop(sent.split(':')[0]!);
  }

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
      await this.parts.drop(body.id, false);
      return value;
    } catch (error) {
      await this.parts.drop(body.id);
      throw error;
    }
  }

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

  haveFile(session: string, digest: string) {
    required(this.sessions.get(session)).peer.closed.throwIfAborted();
    return this.cache.acquire(digest, this);
  }

  receiveFile(session: string, source: IncomingMessage, sent: string | undefined, digest: string) {
    return this.once(sent, async () => {
      const signal = required(this.sessions.get(session)).peer.closed;
      signal.throwIfAborted();
      const task = this.incoming(source, sent, signal, (chunks) => this.cache.store(digest, this, chunks, signal));
      this.work.add(task);
      try {
        return await task;
      } finally {
        this.work.delete(task);
      }
    });
  }

  private admit() {
    this.lifetime.signal.throwIfAborted();
    if (this.owner || this.extraction || this.build) {
      throw new Error('Upload refused');
    }
  }

  private publish(name: string, digest: string, find: (signal: AbortSignal) => Promise<string | undefined>) {
    this.admit();
    const { signal } = this.lifetime;
    const task = (async () => {
      const kept = await find(signal);
      if (kept === undefined) return undefined;
      const leaf = basename(kept);
      if (name !== buildPath(this.appPath) || leaf !== name.split('/').at(-1)) throw new Error('Mismatched app upload');
      const path = join(await mkdtemp(join(await this.root, 'build-')), leaf);
      await copyTree(kept, path, signal);
      this.engine = this.withBuild(path);
      this.build = { name, digest, path };
      return path;
    })().finally(() => {
      this.extraction = undefined;
      this.work.delete(task);
    });
    this.extraction = task;
    this.work.add(task);
    return task;
  }

  async haveBuild(digest: string, name: string) {
    while (this.extraction) await this.extraction.catch(() => {});
    if (this.build?.digest === digest && this.build.name === name) return this.build.path;
    return this.publish(name, digest, () => this.cache.acquire(digest, this));
  }

  upload(source: IncomingMessage, sent: string | undefined, digest: string, name: string) {
    return this.once(sent, async () => {
      while (this.extraction) await this.extraction.catch(() => {});
      if (this.build?.digest === digest && this.build.name === name) {
        source.resume();
        return;
      }
      await this.publish(name, digest, (signal) =>
        this.incoming(source, sent, signal, (chunks) => this.cache.store(digest, this, chunks, signal)),
      );
    });
  }

  abort({ id, reason }: Command) {
    this.active.get(id)?.abort(reason);
    const arrived = this.active.has(id) || this.arrived.has(id);
    if (!arrived) remember(this.left, id);
    return { result: arrived };
  }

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

  private async resourceAt(index: unknown) {
    const { owner } = this;
    if (!owner) return {};
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= owner.capacity) {
      throw new Error('Invalid remote resource ticket');
    }
    for (let holder = owner.holders.get(index); holder && holder !== this; ) {
      await this.evict(holder).catch(() => {});
      const next = owner.holders.get(index);
      if (next === holder) break;
      holder = next;
    }
    if (owner.unclean.has(index)) {
      throw new EngineError('ENGINE_FAILURE', 'Remote host could not release the resource its last worker held, so it does not start another on it', {
        retryable: false,
        cause: owner.unclean.get(index),
      });
    }
    owner.holders.set(index, this);
    const resources = required(owner.provisioned).resources;
    return resources ? { resource: resources[index] } : {};
  }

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
    if (options && 'services' in options && options.services !== undefined) {
      Object.assign(options, { services: unpackOptions(options.services, 'services') });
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
      const common = { projectRoot: this.projectRoot, signal, onEvent };
      signal.throwIfAborted();
      if (path === '/provision') {
        if (this.owner || this.provisioned) throw new Error('Already provisioned');
        const result = (await this.engine.provision?.({ ...(input as EngineProvisionOptions), ...common })) ?? {};
        if (this.lifetime.signal.aborted) {
          await this.tearDown(async () => result.dispose?.({ signal: AbortSignal.timeout(5000) }));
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
      const held = await this.resourceAt(resource);
      signal.throwIfAborted();
      const instance = (await this.engine.start?.({
        ...start,
        ...common,
        ...held,
        ...(command.reservations && { getReservedResources }),
      })) ?? {
        async launch() {
          return { async dispose() {} };
        },
        async dispose() {},
      };
      if (this.lifetime.signal.aborted) {
        await this.tearDown(async () => instance.dispose({ signal: AbortSignal.timeout(5000) }));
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
        const extension = await exportExtension({
          engine: this.engine,
          handle,
          channel: peer,
          files,
          signal,
          clean: (text) => text.replaceAll(this.token, '[redacted]'),
        });
        return {
          manifest,
          ...(extension !== undefined && { extension }),
          ahead: await readAhead(calls, peer.closed, command.deadline),
        };
      } catch (error) {
        this.sessions.delete(id);
        peer.close();
        await handle.dispose({ signal: AbortSignal.timeout(5000) }).catch(() => {});
        throw error;
      }
    }
    if (path === '/runtime/' + runtime) {
      const key = required(runtime);
      const instance = required(this.runtimes.get(key));
      this.runtimes.delete(key);
      await this.tearDown(async () => instance.dispose(disposal));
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

  private async tearDown(dispose: () => Promise<void>) {
    try {
      await dispose();
    } catch (error) {
      this.broken.push(error);
      throw error;
    }
  }

  close(timeoutMs = disposeMs) {
    return (this.closing ??= this.release(timeoutMs));
  }

  private async release(timeoutMs: number) {
    this.log.close();
    this.lifetime.abort();
    this.callbacks.close();
    for (const { peer } of this.sessions.values()) peer.close();
    const errors: unknown[] = [];
    const alive = setInterval(() => {}, 60_000);
    try {
      const settled = AbortSignal.timeout(Math.min(settleMs, timeoutMs));
      try {
        await raceAbort(Promise.allSettled(this.work), settled, 'waiting for remote calls');
      } catch (error) {
        errors.push(error);
      }
      errors.unshift(...this.broken);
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
      for (const [index, holder] of this.owner?.holders ?? []) {
        if (holder !== this) continue;
        this.owner?.holders.delete(index);
        if (errors.length) this.owner?.unclean.set(index, errors[0]);
      }
      await this.parts.clear();
      await this.cache.release(this);
      if (!this.owner) await rm(await this.root, { recursive: true, force: true });
    } finally {
      clearInterval(alive);
    }
    if (errors.length) throw errors[0];
  }
}
