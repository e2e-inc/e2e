import type { AsyncLocalStorage } from 'node:async_hooks';
import { pollScopesBrand } from '../internal/brands.ts';
import { TestError } from '../internal/errors.ts';
import { realmSlot } from '../internal/realm-slot.ts';

export interface OperationScope {
  readonly scope: { readonly over: boolean } | undefined;
  readonly readSignal?: AbortSignal;
  readonly outlives?: true;
}

export function operationSlot<T extends OperationScope>() {
  return realmSlot<AsyncLocalStorage<T>>(pollScopesBrand);
}

const slot = operationSlot<OperationScope>();

export function readSignal(): AbortSignal | undefined {
  return slot.get(globalThis)?.getStore()?.readSignal;
}

const forbiddenRead = Symbol.for('e2e.forbiddenRead.v1');

export function requireOutsideRead(operation: string): void {
  if (readSignal() === undefined) return;
  const message = `${operation} cannot run inside toPass or expect.poll. Run it once after the retry.`;
  throw Object.assign(new TestError('INVALID_ARGUMENT', message), { [forbiddenRead]: true });
}

export function isForbiddenRead(error: unknown): boolean {
  return error instanceof Error && forbiddenRead in error && error[forbiddenRead] === true;
}

export function leftRunning(): boolean {
  const owner = slot.get(globalThis)?.getStore();
  return owner?.scope?.over === true && !owner.outlives;
}
