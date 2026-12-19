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
  readonly driverArgs?: readonly unknown[];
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
  const owner = operationOwner.get(globalThis)?.getStore();
  if (owner?.driverArgs !== undefined) owner.scope?.trackTriggerAction?.(work);
}

/** Keep a trigger's driver work until it settles, even if the engine stops waiting on abort. */
export function inDriverAction<T>(run: () => T, extensionArgs?: readonly unknown[]): T {
  const storage = operationOwner.get(globalThis);
  const owner = storage?.getStore();
  if (storage === undefined || owner?.triggerTimeout === undefined || owner.scope?.trackTriggerAction === undefined) return run();
  return storage.run({ ...owner, driverArgs: extensionArgs ?? [] }, run);
}
