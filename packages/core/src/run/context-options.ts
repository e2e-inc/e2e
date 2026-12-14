import { TestError } from '../internal/errors.ts';

const CONTEXT_NAME_PATTERN = /^(?!\.+$)[A-Za-z0-9_.-]{1,64}$/;

/** Names identify contexts in recordings and artifact paths. */
export function checkContextName(name: unknown, api: string): asserts name is string {
  if (typeof name !== 'string' || !CONTEXT_NAME_PATTERN.test(name)) {
    throw new TestError('INVALID_ARGUMENT', `${api} needs a name of 1 through 64 ASCII letters, numbers, "_", "-", or ".", got ${JSON.stringify(name)}`);
  }
}

/** Validates cancellation before reserving a context or starting an engine. */
export function checkSignal(api: string, signal: unknown): asserts signal is AbortSignal | undefined {
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TestError('INVALID_ARGUMENT', `${api} signal must be an AbortSignal`);
}

/** Accepts only storage Blobs at the public API boundary. */
export function checkStorage(api: string, storage: unknown): Blob | undefined {
  if (storage === undefined || storage instanceof Blob) return storage;
  throw new TestError('INVALID_ARGUMENT', `${api} storage must be the Blob context.storage.get() returned`);
}
