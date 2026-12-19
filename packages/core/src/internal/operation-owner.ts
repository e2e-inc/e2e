import type { AsyncLocalStorage } from 'node:async_hooks';
import { driverOwnersBrand, pollScopesBrand } from './brands.ts';
import { realmSlot } from './realm-slot.ts';

/** The caller controls the phase. A nested screen trigger can have its own timeout. */
export interface OperationScope {
  readonly scope: {
    readonly over: boolean;
    readonly endSignal?: AbortSignal;
    trackTriggerAction?(work: Promise<unknown>): void;
  } | undefined;
  readonly triggerTimeout?: AbortSignal;
  readonly driverAction?: true;
  /** A call can still receive a listener after its public step is cancelled. */
  readonly driverActions?: DriverScope;
  readonly readSignal?: AbortSignal;
  readonly outlives?: true;
}

/** Share the caller's async context across package copies. */
export function operationSlot<T extends OperationScope>() {
  return realmSlot<AsyncLocalStorage<T>>(pollScopesBrand);
}

/** The current operation, including any driver action that can outlive cancellation. */
export const operationOwner = operationSlot<OperationScope>();

type DriverScope = Pick<NonNullable<OperationScope['scope']>, 'trackTriggerAction'>;
const driverOwners = realmSlot<WeakMap<object, DriverScope>>(driverOwnersBrand);

/** A connection can dispatch an engine call outside the async context where it started. */
function driverScope(key: object): DriverScope | undefined {
  const registered = driverOwners.get(globalThis)?.get(key);
  if (registered !== undefined) return registered;
  const owner = operationOwner.get(globalThis)?.getStore();
  return owner?.driverAction ? owner.driverActions ?? owner.scope : undefined;
}

/** Keep a call's command for as long as the engine holds its signal or budget. */
function rememberDriver(key: object, scope: DriverScope): void {
  let owners = driverOwners.get(globalThis);
  if (owners === undefined) {
    owners = new WeakMap();
    driverOwners.set(globalThis, owners);
  }
  owners.set(key, scope);
}

/** A budget can use a derived signal, or be created on the connection with the original signal. */
export function bindDriverBudget(budget: object, signal: AbortSignal): void {
  const scope = driverScope(signal);
  if (scope !== undefined) rememberDriver(budget, scope);
}

/** A driver can keep changing the app after its caller stops waiting for it. */
export function trackDriver(work: Promise<unknown>, key: object): boolean {
  const scope = driverScope(key);
  if (!scope?.trackTriggerAction) return false;
  scope.trackTriggerAction(work);
  return true;
}

/** Keep a trigger's driver work until it settles, even if the engine stops waiting on abort. */
export function inDriverAction<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  const storage = operationOwner.get(globalThis);
  const owner = storage?.getStore();
  if (storage === undefined || owner?.triggerTimeout === undefined || owner.scope?.trackTriggerAction === undefined) return run();
  rememberDriver(signal, owner.driverActions ?? owner.scope);
  // The step's own abort race can finish before the engine returns, even without a nested budget.
  const work = Promise.resolve(storage.run({ ...owner, driverAction: true }, run));
  trackDriver(work, signal);
  return work;
}
