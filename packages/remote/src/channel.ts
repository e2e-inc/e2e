
import type { JsonValue } from '@e2e-dev/core/engine';

export interface ChannelRequestOptions {
  readonly signal?: AbortSignal;
}

export interface ChannelRequestContext {
  readonly signal: AbortSignal;
}

export type ChannelHandler = (payload: JsonValue, context: ChannelRequestContext) => Promise<JsonValue>;

export interface SessionChannel {
  request(method: string, payload: JsonValue, options?: ChannelRequestOptions): Promise<JsonValue>;
  handle(method: string, handler: ChannelHandler): void;
  readonly closed: AbortSignal;
  readonly deadline?: ((timeoutMs: number) => number) | undefined;
}

export interface FileTransferOptions {
  readonly signal?: AbortSignal;
}

export interface SessionFiles {
  send(path: string, options?: FileTransferOptions): Promise<string>;
}

export const EXTENSION_METHOD_PREFIX = 'extension.';
