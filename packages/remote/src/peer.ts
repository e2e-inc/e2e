import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { EngineError, type JsonValue } from '@e2e-dev/core/engine';
import type { ChannelHandler, ChannelRequestOptions, SessionChannel } from './channel.ts';
import { failure } from './wire.ts';

export type Message =
  | { kind: 'request'; id: string; method: string; payload: JsonValue }
  | { kind: 'reply'; id: string; value?: JsonValue; error?: Error }
  | { kind: 'abort'; id: string; reason: Error };

/** A session owns both outstanding callbacks and inbound handler lifetimes. */
export class Peer implements SessionChannel {
  private readonly lifetime = new AbortController();
  readonly closed: AbortSignal = this.lifetime.signal;
  private readonly handlers = new Map<string, ChannelHandler>();
  private readonly pending = new Map<
    string,
    {
      context: ReturnType<typeof AsyncLocalStorage.snapshot>;
      resolve(value: JsonValue): void;
      reject(error: unknown): void;
    }
  >();
  private readonly active = new Map<string, AbortController>();

  /** Aborts that overtook their request. Bounded like the transport's own. */
  private readonly early = new Set<string>();

  /** `signal` ends the delivery of a request its caller gave up on. */
  constructor(private readonly send: (message: Message, signal?: AbortSignal) => Promise<void>) {}

  /** Whether no request is waiting for its reply, in either direction. */
  get idle() {
    return this.pending.size === 0 && this.active.size === 0;
  }

  /** Stop both directions before releasing the handle. `reason` is what requests fail with when the session did not just close. */
  close(reason: Error = new EngineError('INVALID_STATE', 'Remote session closed', { retryable: false })) {
    if (this.closed.aborted) return;
    this.lifetime.abort(reason);
    for (const pending of this.pending.values()) pending.reject(this.closed.reason);
    this.pending.clear();
  }

  /** Bind each method once. */
  handle(method: string, handler: ChannelHandler) {
    this.closed.throwIfAborted();
    if (this.handlers.has(method)) throw new Error('Channel method already registered');
    this.handlers.set(method, handler);
  }

  /** An abort may overtake its request; the other peer then refuses the request when it arrives. */
  async request(method: string, payload: JsonValue, { signal }: ChannelRequestOptions = {}) {
    this.closed.throwIfAborted();
    signal?.throwIfAborted();
    const id = randomUUID();
    let abort: () => void;
    try {
      return await new Promise<JsonValue>((resolve, reject) => {
        this.pending.set(id, { context: AsyncLocalStorage.snapshot(), resolve, reject });
        const sent = this.send({ kind: 'request', method, payload, id }, signal);
        void sent.catch(reject);
        abort = () => {
          reject(signal?.reason);
          void this.send({ kind: 'abort', id, reason: failure(signal?.reason) }).catch(() => {});
        };
        signal?.addEventListener('abort', abort, { once: true });
      });
    } finally {
      this.pending.delete(id);
      signal?.removeEventListener('abort', abort!);
    }
  }

  /** Recover the step that initiated an extension operation. */
  context(id: string) {
    return this.pending.get(id)?.context;
  }

  /** Dispatch without blocking the stream that carries nested calls and aborts. */
  receive(message: Message) {
    if (this.closed.aborted) return;
    if (message.kind === 'abort') {
      const active = this.active.get(message.id);
      active?.abort(message.reason);
      if (!active) this.early.add(message.id);
      if (this.early.size > 1024) this.early.delete(this.early.values().next().value!);
    } else if (message.kind === 'reply') {
      const pending = this.pending.get(message.id);
      if (message.error) pending?.reject(message.error);
      else pending?.resolve(message.value ?? null);
    } else {
      void this.invoke(message).catch(() => {});
    }
  }

  /** Deliver exactly one reply while the session is live. */
  private async invoke({ id, method, payload }: Extract<Message, { kind: 'request' }>) {
    const controller = new AbortController();
    this.active.set(id, controller);
    let reply: Message;
    try {
      if (this.early.delete(id)) throw new EngineError('CANCELLED', 'Remote caller left', { retryable: false });
      const handler = this.handlers.get(method);
      if (!handler) throw new EngineError('UNSUPPORTED_CAPABILITY', 'Unknown channel method', { retryable: false });
      const value = await handler(payload, { signal: AbortSignal.any([controller.signal, this.closed]) });
      reply = { kind: 'reply', id, value };
    } catch (error) {
      reply = { kind: 'reply', id, error: failure(error) };
    } finally {
      this.active.delete(id);
    }
    if (!this.closed.aborted) {
      try {
        await this.send(reply);
      } catch (error) {
        await this.send({ kind: 'reply', id, error: failure(error) });
      }
    }
  }
}
