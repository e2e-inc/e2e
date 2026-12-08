/**
 * The WebSocket the engine reaches a browser over: Firefox's BiDi endpoint,
 * and Chromium's CDP endpoint from the mapper's process. It is `ws` with
 * compression off, not Node's own client: Node 22's client offers
 * compression, which Chrome takes and then drops the connection on a message
 * that inflates past 4 MB (a screenshot), and it masks every frame after a
 * process's 4096th with zeros, which Firefox refuses.
 */

import { WebSocket, type RawData } from 'ws';
import type { BidiTransport } from './connection.ts';

/** The largest message taken from a browser: a full-page screenshot comes whole in one message. */
const MAX_MESSAGE = 256 * 1024 * 1024;

/**
 * Opens a WebSocket to the browser at `url`, offering no compression, with
 * `headers` on the handshake (a hosted browser's API key). Resolves once it
 * is open.
 */
export function openSocket(url: string, signal: AbortSignal, headers?: Readonly<Record<string, string>>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const cancelled = (): Error => (signal.reason instanceof Error ? signal.reason : new Error('the connection was cancelled'));
    if (signal.aborted) {
      reject(cancelled());
      return;
    }
    const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: MAX_MESSAGE, ...(headers === undefined ? {} : { headers: { ...headers } }) });
    // Listening before anything can terminate the socket: `ws` emits an error for a handshake cut short, which would otherwise go unhandled.
    socket.once('error', (cause) => {
      signal.removeEventListener('abort', aborted);
      reject(new Error(`the browser's WebSocket at ${redactUrl(url)} failed to open: ${cause.message}`));
    });
    const aborted = (): void => {
      reject(cancelled());
      socket.terminate();
    };
    signal.addEventListener('abort', aborted, { once: true });
    socket.once('open', () => {
      signal.removeEventListener('abort', aborted);
      socket.removeAllListeners('error');
      // Errors after the open surface as a close.
      socket.on('error', () => undefined);
      resolve(socket);
    });
  });
}

/**
 * `url` without what can carry a hosted session's token: its query, its
 * fragment, and any user info. A local endpoint has none of them.
 */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search === '' ? '' : '?…'}`;
  } catch {
    return 'the endpoint';
  }
}

/** A message as text; `ws` hands a text message over as its bytes. */
export function textOf(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  return (Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)).toString('utf8');
}

/** BiDi over an open WebSocket. */
export function socketTransport(socket: WebSocket): BidiTransport {
  return {
    send: (message) => socket.send(message),
    onMessage: (handler) => socket.on('message', (data) => handler(textOf(data))),
    onClose: (handler) => socket.once('close', (code, reason) => handler(reason.length > 0 ? reason.toString() : `code ${code}`)),
    close: () => socket.close(),
  };
}
