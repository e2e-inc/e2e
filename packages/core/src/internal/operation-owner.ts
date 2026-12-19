import type { AsyncLocalStorage } from 'node:async_hooks';
import { pollScopesBrand } from './brands.ts';
import { realmSlot } from './realm-slot.ts';

/** The caller controls the phase. A nested screen trigger can have its own timeout. */
export interface OperationScope {
  readonly scope: {
    readonly over: boolean;
    readonly endSignal?: AbortSignal;
    trackTriggerAction?(work: Promise<unknown>): void;
  } | undefined;
  readonly triggerTimeout?: AbortSignal;
  readonly trackDriver?: (work: Promise<unknown>) => void;
  readonly driverCallbacks?: { readonly args: readonly unknown[]; pending: number };
  readonly readSignal?: AbortSignal;
  readonly outlives?: true;
}

/** Share the caller's async context across package copies. */
export function operationSlot<T extends OperationScope>() {
  return realmSlot<AsyncLocalStorage<T>>(pollScopesBrand);
}

/** The current operation, including any driver action that can outlive cancellation. */
export const operationOwner = operationSlot<OperationScope>();

/** A driver can keep changing the app after its caller stops waiting for it. */
export function trackDriver(work: Promise<unknown>): void {
  operationOwner.get(globalThis)?.getStore()?.trackDriver?.(work);
}

/** Keep a trigger's driver work until it settles, even if the engine stops waiting on abort. */
export function inDriverAction<T>(run: () => T, extensionArgs?: readonly unknown[]): T {
  const storage = operationOwner.get(globalThis);
  const owner = storage?.getStore();
  if (storage === undefined || owner?.triggerTimeout === undefined || owner.scope?.trackTriggerAction === undefined) return run();
  const track = owner.scope.trackTriggerAction.bind(owner.scope);
  // A page script is also a function. Only an unfinished local callback can leave the driver waiting on test code.
  const driverCallbacks = { args: extensionArgs ?? [], pending: 0 };
  return storage.run({
    ...owner,
    driverCallbacks,
    trackDriver: (work) => { if (driverCallbacks.pending === 0) track(work); },
  }, run);
}
