import { EngineError, type JsonValue } from '@e2e-dev/core/engine';
import type { ChannelHandler, ChannelRequestOptions, SessionChannel } from '../../../src/channel.ts';

export interface ChannelPair {
  readonly host: SessionChannel;
  readonly runner: SessionChannel;
  close(): void;
}

function overTheWire(payload: JsonValue): JsonValue {
  return JSON.parse(JSON.stringify(payload)) as JsonValue;
}

function asRejection(cause: unknown): Error {
  if (cause instanceof EngineError) {
    return new EngineError(cause.code, cause.message, { retryable: cause.retryable });
  }
  const error = new Error(cause instanceof Error ? cause.message : String(cause));
  error.name = cause instanceof Error ? cause.name : 'Error';
  return error;
}

export function channelPair(): ChannelPair {
  const session = new AbortController();
  const handlers = { host: new Map<string, ChannelHandler>(), runner: new Map<string, ChannelHandler>() };
  const side = (own: Map<string, ChannelHandler>, other: Map<string, ChannelHandler>): SessionChannel => ({
    closed: session.signal,
    handle(method, handler) {
      if (own.has(method)) throw new Error(`a handler for ${method} is already registered`);
      own.set(method, handler);
    },
    async request(method: string, payload: JsonValue, options: ChannelRequestOptions = {}) {
      const closed = (): EngineError => new EngineError('INVALID_STATE', 'the session is closed', { retryable: false });
      if (session.signal.aborted) throw closed();
      const handler = other.get(method);
      if (handler === undefined) throw new EngineError('UNSUPPORTED_CAPABILITY', `no handler for ${method}`, { retryable: false });
      const sent = overTheWire(payload);
      const remote = new AbortController();
      const abortRemote = (): void => remote.abort();
      session.signal.addEventListener('abort', abortRemote, { once: true });
      options.signal?.addEventListener('abort', abortRemote, { once: true });
      const reply = Promise.resolve().then(() => handler(sent, { signal: remote.signal })).then(overTheWire, (cause: unknown) => Promise.reject(asRejection(cause)));
      let stop!: () => void;
      const stopped = new Promise<never>((_resolve, reject) => {
        stop = (): void => reject(options.signal?.aborted ? new Error('request aborted') : closed());
        session.signal.addEventListener('abort', stop, { once: true });
        options.signal?.addEventListener('abort', stop, { once: true });
      });
      stopped.catch(() => undefined);
      try {
        return await Promise.race([reply, stopped]);
      } finally {
        for (const listener of [abortRemote, stop]) {
          session.signal.removeEventListener('abort', listener);
          options.signal?.removeEventListener('abort', listener);
        }
      }
    },
  });
  return { host: side(handlers.host, handlers.runner), runner: side(handlers.runner, handlers.host), close: () => session.abort() };
}
