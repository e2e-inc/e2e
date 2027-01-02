import { AsyncLocalStorage } from 'node:async_hooks';
import { pollScopesBrand } from '../internal/brands.ts';
import { realmSlot } from '../internal/realm-slot.ts';

export interface OperationScope {
  readonly scope: { readonly over: boolean } | undefined;
  readonly readSignal?: AbortSignal;
  readonly overlayInput?: Set<Promise<unknown>>;
  readonly outlives?: true;
}

export function operationSlot<T extends OperationScope>() {
  return realmSlot<AsyncLocalStorage<T>>(pollScopesBrand);
}

const slot = operationSlot<OperationScope>();

export function inOverlayHandler(): boolean {
  return slot.get(globalThis)?.getStore()?.overlayInput !== undefined;
}

export function runOverlayHandler<T>(signal: AbortSignal, overlayInput: Set<Promise<unknown>>, run: () => T): T {
  const storage = slot.getOrCreate(globalThis, () => new AsyncLocalStorage<OperationScope>());
  const owner = storage.getStore();
  return storage.run({ ...owner, scope: owner?.scope, readSignal: signal, overlayInput }, run);
}

export function trackOverlayInput<T>(work: Promise<T>): Promise<T> {
  const running = slot.get(globalThis)?.getStore()?.overlayInput;
  if (running === undefined) return work;
  running.add(work);
  const ended = (): void => void running.delete(work);
  work.then(ended, ended);
  return work;
}

export function readSignal(): AbortSignal | undefined {
  return slot.get(globalThis)?.getStore()?.readSignal;
}

export function leftRunning(): boolean {
  const owner = slot.get(globalThis)?.getStore();
  return owner?.scope?.over === true && !owner.outlives;
}
