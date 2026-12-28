import type { AsyncLocalStorage } from 'node:async_hooks';
import { pollScopesBrand } from '../internal/brands.ts';
import { realmSlot } from '../internal/realm-slot.ts';

export interface OperationScope {
  readonly scope: { readonly over: boolean } | undefined;
  readonly readSignal?: AbortSignal;
  readonly outlives?: true;
  readonly fixture?: { readonly session: AbortSignal | undefined; wait?: Promise<void>; signal: AbortSignal | undefined };
}

export function operationSlot<T extends OperationScope>() {
  return realmSlot<AsyncLocalStorage<T>>(pollScopesBrand);
}

const slot = operationSlot<OperationScope>();

export function readSignal(): AbortSignal | undefined {
  return currentOperationScope()?.readSignal;
}

export function currentOperationScope(): OperationScope | undefined {
  return slot.get(globalThis)?.getStore();
}

export function leftRunning(): boolean {
  const owner = currentOperationScope();
  return owner?.scope?.over === true && !owner.outlives;
}
