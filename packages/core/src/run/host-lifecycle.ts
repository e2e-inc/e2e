/** Shared output and cleanup for standalone sessions. */

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { classifyError, E2EError, serializeError, type SerializedError } from '../internal/errors.ts';
import { processSecrets } from './secrecy.ts';
import type { StandaloneHost } from './standalone.ts';
import type { AutomationSession } from './automation-session.ts';

/** One failure closing found, as an `AggregateError` of them is thrown from. */
export type ClosingFailure = Pick<SerializedError, 'category' | 'code' | 'message'>;

/** A host's output directory, and what removes it when the host made it. */
export interface HostOutput {
  readonly dir: string;
  /** Removes the directory when it is a temporary one; never rejects. */
  remove(): Promise<void>;
}

export function cleanupFailure(cause: unknown): ClosingFailure {
  return serializeError(classifyError(cause), { phase: 'cleanup', redact: processSecrets.redact });
}

/**
 * Runs `open` with the host's output directory: `given`, else a fresh
 * temporary one named after `prefix`, which is removed when `open` fails.
 */
export async function openWithOutput<Opened>(given: string | undefined, prefix: string, open: (output: HostOutput) => Promise<Opened>): Promise<{ readonly opened: Opened; readonly output: HostOutput }> {
  const dir = given ?? await mkdtemp(path.join(os.tmpdir(), prefix));
  const output: HostOutput = {
    dir,
    remove: () => (given === undefined ? rm(dir, { recursive: true, force: true }).catch(() => undefined) : Promise.resolve()),
  };
  try {
    return { opened: await open(output), output };
  } catch (cause) {
    // The opening's failure is what the caller meets, not a cleanup's after it.
    await output.remove();
    throw cause;
  }
}

/** Ends a `launch()` context's session: `closers` in order, then its attempt. Returns what it found. */
export async function closeSession(attempt: Pick<AutomationSession, 'close'>, closers: readonly (() => Promise<void>)[]): Promise<ClosingFailure[]> {
  const errors: ClosingFailure[] = [];
  for (const closer of closers) {
    try { await closer(); } catch (cause) { errors.push(cleanupFailure(cause)); }
  }
  errors.push(...await attempt.close());
  return errors;
}

/** Ends a host: its open session first, then the engine, then its output directory. Returns what it found, in that order. */
export async function closeHost(parts: {
  /** Closes the open session, when there is one, and returns what that found. */
  session(): Promise<readonly ClosingFailure[]>;
  readonly host: Pick<StandaloneHost, 'close'>;
  readonly output: HostOutput;
}): Promise<ClosingFailure[]> {
  const errors = [...await parts.session()];
  errors.push(...await parts.host.close());
  await parts.output.remove();
  return errors;
}

/**
 * Throws what closing found as one `AggregateError`, `what` naming the
 * close and `prefix` going before each failure; nothing when it found nothing.
 */
export function throwClosingErrors(errors: readonly ClosingFailure[], what: string, prefix = ''): void {
  if (errors.length === 0) return;
  const thrown = errors.map((error) => new E2EError(error.category, error.code, `${prefix}${error.message}`));
  throw new AggregateError(thrown, `${what} failed: ${thrown.map((error) => error.message).join('; ')}`);
}
