import { AsyncLocalStorage } from 'node:async_hooks';
import { operationOwner as slot, type OperationScope } from '../internal/operation-owner.ts';

export function screenTriggerTimeout(): AbortSignal | undefined {
  return slot.get(globalThis)?.getStore()?.triggerTimeout;
}

export function trackTriggerAction<T>(work: Promise<T>): Promise<T> {
  const owner = slot.get(globalThis)?.getStore();
  if (owner?.triggerTimeout !== undefined) owner.scope?.trackTriggerAction?.(work);
  return work;
}

export function inScreenTrigger<T>(timeout: AbortSignal, run: () => T): T {
  let storage = slot.get(globalThis);
  if (storage === undefined) {
    storage = new AsyncLocalStorage<OperationScope>();
    slot.set(globalThis, storage);
  }
  const owner = storage.getStore();
  const triggerTimeout = owner?.triggerTimeout === undefined ? timeout : AbortSignal.any([owner.triggerTimeout, timeout]);
  const end = owner?.scope?.endSignal;
  const reading = owner?.readSignal;
  const signal = reading && end ? AbortSignal.any([reading, end]) : reading;
  return storage.run({ ...owner, scope: owner?.scope, triggerTimeout, ...(signal === undefined ? {} : { readSignal: signal }) }, run);
}

export function operationSignal(): AbortSignal | undefined {
  const owner = slot.get(globalThis)?.getStore();
  return owner?.readSignal ?? (owner?.triggerTimeout === undefined ? undefined : owner.scope?.endSignal);
}

export function readSignal(): AbortSignal | undefined {
  return slot.get(globalThis)?.getStore()?.readSignal;
}

export function leftRunning(): boolean {
  const owner = slot.get(globalThis)?.getStore();
  return owner?.scope?.over === true && !owner.outlives;
}
