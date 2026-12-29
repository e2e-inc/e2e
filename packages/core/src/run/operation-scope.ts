import { AsyncLocalStorage } from 'node:async_hooks';
import { pollScopesBrand } from '../internal/brands.ts';
import { realmSlot } from '../internal/realm-slot.ts';

export interface OperationScope {
  readonly scope: { readonly over: boolean } | undefined;
  readonly readSignal?: AbortSignal;
  readonly handlingOverlay?: true;
  readonly outlives?: true;
}

export function operationSlot<T extends OperationScope>() {
  return realmSlot<AsyncLocalStorage<T>>(pollScopesBrand);
}

const slot = operationSlot<OperationScope>();

export function inOverlayHandler(): boolean {
  return slot.get(globalThis)?.getStore()?.handlingOverlay === true;
}

export function runOverlayHandler<T>(signal: AbortSignal, run: () => T): T {
  const storage = slot.getOrCreate(globalThis, () => new AsyncLocalStorage<OperationScope>());
  const owner = storage.getStore();
  return storage.run({ ...owner, scope: owner?.scope, readSignal: signal, handlingOverlay: true }, run);
}

export function readSignal(): AbortSignal | undefined {
  return slot.get(globalThis)?.getStore()?.readSignal;
}

export function leftRunning(): boolean {
  const owner = slot.get(globalThis)?.getStore();
  return owner?.scope?.over === true && !owner.outlives;
}
