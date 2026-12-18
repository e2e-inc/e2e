import type { AsyncLocalStorage } from 'node:async_hooks';
import { pollScopesBrand } from '../internal/brands.ts';
import { TestError } from '../internal/errors.ts';
import { realmSlot } from '../internal/realm-slot.ts';

/** Core observes cancellation. The caller owns the async scope and decides when it ends. */
export interface OperationScope {
  readonly scope: { readonly over: boolean } | undefined;
  readonly readSignal?: AbortSignal;
  readonly outlives?: true;
}

/** Share the caller's async context across package copies. */
export function operationSlot<T extends OperationScope>() {
  return realmSlot<AsyncLocalStorage<T>>(pollScopesBrand);
}

const slot = operationSlot<OperationScope>();

/** A nested read can end before the session that opened it. */
export function readSignal(): AbortSignal | undefined {
  return slot.get(globalThis)?.getStore()?.readSignal;
}

// A test module and its runner can load distinct copies of core.
const forbiddenRead = Symbol.for('e2e.forbiddenRead.v1');

/** A retry may repeat a side effect or turn its failure into a successful negation. */
export function requireOutsideRead(operation: string): void {
  if (readSignal() === undefined) return;
  const message = `${operation} cannot run inside toPass or expect.poll. Run it once after the retry.`;
  throw Object.assign(new TestError('INVALID_ARGUMENT', message), { [forbiddenRead]: true });
}

/** Keep a rejected operation out of the read's ordinary match and retry logic. */
export function isForbiddenRead(error: unknown): boolean {
  return error instanceof Error && forbiddenRead in error && error[forbiddenRead] === true;
}

/** A late callback cannot use the budget of a new phase. */
export function leftRunning(): boolean {
  const owner = slot.get(globalThis)?.getStore();
  return owner?.scope?.over === true && !owner.outlives;
}
