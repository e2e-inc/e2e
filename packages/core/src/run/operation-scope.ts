import { AsyncLocalStorage } from 'node:async_hooks';
import { operationOwner as slot, type OperationScope } from '../internal/operation-owner.ts';

/** The wait that owns this work can time out without cancelling the trigger's actions. */
export function screenTriggerTimeout(): AbortSignal | undefined {
  return slot.get(globalThis)?.getStore()?.triggerTimeout;
}

/** A cancelled step may still be releasing the driver when the command ends. */
export function trackTriggerAction<T>(work: Promise<T>): Promise<T> {
  const owner = slot.get(globalThis)?.getStore();
  if (owner?.triggerTimeout !== undefined) owner.scope?.trackTriggerAction?.(work);
  return work;
}

/** Keep the browser work behind a tab operation when the engine stops waiting for it. */
export function inScreenMutation<T>(run: () => T): T {
  const storage = slot.get(globalThis);
  const owner = storage?.getStore();
  if (storage === undefined || owner?.triggerTimeout === undefined || owner.scope?.trackTriggerAction === undefined) return run();
  return storage.run({ ...owner, trackDriver: owner.scope.trackTriggerAction.bind(owner.scope) }, run);
}

/** A trigger keeps its own deadlines until the phase ends. Nested triggers belong to both waits. */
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

/** Trigger actions end with the phase. Only a real poll read suppresses step prompts. */
export function operationSignal(): AbortSignal | undefined {
  const owner = slot.get(globalThis)?.getStore();
  return owner?.readSignal ?? (owner?.triggerTimeout === undefined ? undefined : owner.scope?.endSignal);
}

/** A nested read can end before the session that opened it. */
export function readSignal(): AbortSignal | undefined {
  return slot.get(globalThis)?.getStore()?.readSignal;
}

/** A late callback cannot use the budget of a new phase. */
export function leftRunning(): boolean {
  const owner = slot.get(globalThis)?.getStore();
  return owner?.scope?.over === true && !owner.outlives;
}
