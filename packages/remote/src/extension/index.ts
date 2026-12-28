
import type { Engine, EngineSessionHandle, JsonValue } from '@e2e-dev/core/engine';
import type { SessionChannel, SessionFiles } from '../channel.ts';
import { HostExtension } from './host.ts';
import { isSeq, numberingOf, orderOf } from './order.ts';
import { RunnerExtension } from './runner.ts';

export interface ExportExtensionInput {
  readonly engine: Engine;
  readonly handle: EngineSessionHandle;
  readonly channel: SessionChannel;
  readonly files: SessionFiles;
  readonly signal: AbortSignal;
  readonly clean?: ((text: string) => string) | undefined;
}

export interface ImportExtensionInput {
  readonly engine: Engine;
  readonly channel: SessionChannel;
  readonly opened: JsonValue | undefined;
  readonly files: SessionFiles;
  readonly projectRoot: string;
  readonly clean?: ((text: string) => string) | undefined;
}

export async function exportExtension(input: ExportExtensionInput): Promise<JsonValue | undefined> {
  orderOf(input.channel);
  if (input.handle.extend === undefined) return undefined;
  const extension = new HostExtension(input.engine, input.handle, input.channel, input.files, input.clean);
  extension.listen(input.channel);
  hosted.set(input.channel, extension);
  return extension.open(input.signal);
}

const hosted = new WeakMap<SessionChannel, HostExtension>();

export async function importExtension(input: ImportExtensionInput): Promise<EngineSessionHandle['extend']> {
  return new RunnerExtension(input.engine, input.channel, input.files, input.projectRoot, input.clean).open(input.opened);
}

export function sendInOrder<T>(channel: SessionChannel, send: (seq: number | undefined) => Promise<T>): Promise<T> {
  const ticket = numberingOf(channel).ticket();
  let sending: Promise<T>;
  try {
    ticket?.send();
    sending = send(ticket?.seq);
  } catch (cause) {
    ticket?.close();
    return Promise.reject(cause);
  }
  return sending.then(
    (value) => {
      ticket?.answered();
      ticket?.close();
      return value;
    },
    (cause: unknown) => {
      ticket?.close();
      throw cause;
    },
  );
}

export function startInOrder<T>(channel: SessionChannel, seq: unknown, signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  const live = AbortSignal.any([signal, channel.closed]);
  return orderOf(channel).run(isSeq(seq) ? seq : undefined, live, async (started) => {
    const running = start();
    started();
    try {
      return await running;
    } finally {
      await hosted.get(channel)?.flush(live);
    }
  });
}
