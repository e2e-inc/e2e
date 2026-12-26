/**
 * The extension proxy: the hosted engine's real `extend()` runs on the host,
 * and the runner gets members that forward to it over the session channel.
 */

import type { Engine, EngineSessionHandle, JsonValue } from '@e2e-dev/core/engine';
import type { SessionChannel, SessionFiles } from '../channel.ts';
import { HostExtension } from './host.ts';
import { isSeq, numberingOf, orderOf } from './order.ts';
import { RunnerExtension } from './runner.ts';

/** What the host hands over once a handle has launched. */
export interface ExportExtensionInput {
  readonly engine: Engine;
  readonly handle: EngineSessionHandle;
  readonly channel: SessionChannel;
  /** Sends a host file to the runner. */
  readonly files: SessionFiles;
  /** Aborts when the session's launch does. */
  readonly signal: AbortSignal;
}

/** What the runner hands over once the session is open. */
export interface ImportExtensionInput {
  /** The engine `remote()` was given, the same package and version the host serves. */
  readonly engine: Engine;
  readonly channel: SessionChannel;
  /** What `exportExtension` resolved to on the host. */
  readonly opened: JsonValue | undefined;
  /** Sends a runner file to the host. */
  readonly files: SessionFiles;
  /** The runner's project root, which a relative path a test names resolves against. */
  readonly projectRoot: string;
}

/**
 * Host side. Called once per launched handle, before the session is
 * reported open: registers the channel handlers that serve the handle's
 * extension and runs its `extend()`. Resolves to what the runner's
 * `importExtension` takes as `opened`, which crosses with the report that
 * the session opened, so opening the extension costs no request of its own.
 * A handle without `extend` registers nothing and resolves to `undefined`.
 */
export async function exportExtension(input: ExportExtensionInput): Promise<JsonValue | undefined> {
  // Handle operations keep their order on a handle without an extension too.
  orderOf(input.channel);
  if (input.handle.extend === undefined) return undefined;
  const extension = new HostExtension(input.engine, input.handle, input.channel, input.files);
  extension.listen(input.channel);
  return extension.open(input.signal);
}

/**
 * Runner side. Called once per open session: resolves to the `extend`
 * member of the remote handle, or `undefined` when the hosted handle has no
 * extension.
 */
export async function importExtension(input: ImportExtensionInput): Promise<EngineSessionHandle['extend']> {
  return new RunnerExtension(input.engine, input.channel, input.files, input.projectRoot).open(input.opened);
}

/**
 * Runner side: sends one handle operation in its place in line among
 * everything the test starts on the session. Call it when the operation is
 * invoked: it takes the next place synchronously and calls `send` at once
 * with it, `undefined` for an operation made inside a call the host made back
 * (a route handler), which takes no place. The request carries a defined
 * `seq` to the host, which passes it to `startInOrder`. When `send` rejects,
 * the place is given up, so a request that never reached the host stalls
 * nothing.
 */
export function sendInOrder<T>(channel: SessionChannel, send: (seq: number | undefined) => Promise<T>): Promise<T> {
  const ticket = numberingOf(channel).ticket();
  let sending: Promise<T>;
  try {
    ticket?.send();
    sending = send(ticket?.seq);
  } catch (cause) {
    ticket?.close();
    return Promise.reject(cause as Error);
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

/**
 * Host side: starts one handle operation in the place `seq` holds, `seq`
 * being what the runner's request carried, unchecked. Waits until every call
 * the runner numbered before it started or was given up, then calls `start`
 * and lets the calls behind it go. An operation aborted while it waits, or
 * whose session closes, gives its place up and rejects with the reason.
 */
export function startInOrder<T>(channel: SessionChannel, seq: unknown, signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  return orderOf(channel).run(isSeq(seq) ? seq : undefined, AbortSignal.any([signal, channel.closed]), (started) => {
    const running = start();
    started(false);
    return running;
  });
}
