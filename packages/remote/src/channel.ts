/**
 * The seam between the transport and the extension proxy. The transport
 * (`serveEngine()` on the host, `remote()` on the runner) gives each open
 * session one `SessionChannel`; the extension proxy is written against it
 * alone and never touches HTTP.
 */

import type { JsonValue } from '@e2e-dev/core/engine';

/** How one channel request is sent. */
export interface ChannelRequestOptions {
  /** Aborting it rejects the request here and aborts the handler's `signal` on the other side. */
  readonly signal?: AbortSignal;
}

/** What a channel handler receives beside the payload. */
export interface ChannelRequestContext {
  /** Aborts when the sender aborts its request, and when the session closes. */
  readonly signal: AbortSignal;
}

/** Handles the requests the other side sends under one method. */
export type ChannelHandler = (payload: JsonValue, context: ChannelRequestContext) => Promise<JsonValue>;

/**
 * One session's duplex request channel. Both sides hold one, and either may
 * send: the runner calls a member the host owns, and the host calls back
 * into a function the runner passed (a route handler). Requests are
 * independent and may overlap; replies carry JSON only.
 */
export interface SessionChannel {
  /**
   * Sends one request and resolves with the other side's reply. It rejects
   * with what the handler threw: an `EngineError` keeps its code, message,
   * and retryability, and any other error keeps its name and message. A
   * method with no handler rejects with `UNSUPPORTED_CAPABILITY`, and a
   * closed session with `INVALID_STATE`.
   */
  request(method: string, payload: JsonValue, options?: ChannelRequestOptions): Promise<JsonValue>;
  /** Registers the handler for `method`. One handler per method; a second registration throws. */
  handle(method: string, handler: ChannelHandler): void;
  /** Aborts when the session closes, from either side. */
  readonly closed: AbortSignal;
}

/** How one file transfer is sent. */
export interface FileTransferOptions {
  /** Aborting it stops the transfer and rejects. */
  readonly signal?: AbortSignal;
}

/**
 * Copies files between the two machines of one session. Both sides hold
 * one: the runner sends what a test names (a file to upload, a script to
 * inject), and the host sends what the app produced (a download).
 */
export interface SessionFiles {
  /**
   * Copies the file or directory at the absolute `path` on this machine to
   * the other one and resolves to its absolute path there. The copy keeps
   * its base name and modification time, lives in a directory only this
   * session's run uses, and is deleted when the run ends. Bytes are
   * streamed, never held whole in memory. A path that does not exist
   * rejects with `INVALID_ARGUMENT`.
   */
  send(path: string, options?: FileTransferOptions): Promise<string>;
}

/** Methods under this prefix belong to the extension proxy; the transport never names one. */
export const EXTENSION_METHOD_PREFIX = 'extension.';
