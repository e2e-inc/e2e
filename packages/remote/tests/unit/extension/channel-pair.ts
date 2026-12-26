/**
 * Two in-memory `SessionChannel`s wired to each other, held to the seam's
 * contract: payloads cross as JSON text, an `EngineError` keeps its code and
 * retryability and any other error only its name and message, a missing
 * method is `UNSUPPORTED_CAPABILITY`, and a closed session `INVALID_STATE`.
 */

import { EngineError, type JsonValue } from '@e2e-dev/core/engine';
import type { ChannelHandler, ChannelRequestOptions, SessionChannel } from '../../../src/channel.ts';

/** One side's channel, and what lets a test close the session. */
export interface ChannelPair {
  readonly host: SessionChannel;
  readonly runner: SessionChannel;
  /** Closes the session from either side. */
  close(): void;
}

/** What crossing the wire does to a payload: text, and back. */
function overTheWire(payload: JsonValue): JsonValue {
  return JSON.parse(JSON.stringify(payload)) as JsonValue;
}

/** What a handler's throw becomes on the other side. */
function asRejection(cause: unknown): Error {
  if (cause instanceof Error && cause.name === 'EngineError') {
    const { code, retryable } = cause as EngineError;
    return new EngineError(code, cause.message, { retryable });
  }
  const error = new Error(cause instanceof Error ? cause.message : String(cause));
  error.name = cause instanceof Error ? cause.name : 'Error';
  return error;
}

/** A connected pair of channels. */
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
      // The handler runs on a later turn, as it would after a network hop.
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
        // Every listener goes with the request: one left on the session's signal would keep the request's values alive.
        for (const listener of [abortRemote, stop]) {
          session.signal.removeEventListener('abort', listener);
          options.signal?.removeEventListener('abort', listener);
        }
      }
    },
  });
  return { host: side(handlers.host, handlers.runner), runner: side(handlers.runner, handlers.host), close: () => session.abort() };
}
