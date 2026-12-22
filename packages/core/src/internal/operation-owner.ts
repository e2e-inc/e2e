import type { AsyncLocalStorage } from 'node:async_hooks';
import { driverOwnersBrand, pollScopesBrand } from './brands.ts';
import { realmSlot } from './realm-slot.ts';

export interface OperationScope {
  readonly scope: {
    readonly over: boolean;
    readonly endSignal?: AbortSignal;
    trackTriggerAction?(work: Promise<unknown>): void;
  } | undefined;
  readonly triggerTimeout?: AbortSignal;
  readonly driverAction?: true;
  readonly driverActions?: DriverScope;
  readonly readSignal?: AbortSignal;
  readonly outlives?: true;
}

export function operationSlot<T extends OperationScope>() {
  return realmSlot<AsyncLocalStorage<T>>(pollScopesBrand);
}

export const operationOwner = operationSlot<OperationScope>();

type DriverScope = Pick<NonNullable<OperationScope['scope']>, 'trackTriggerAction'>;
const driverOwners = realmSlot<WeakMap<object, DriverScope>>(driverOwnersBrand);

function driverScope(key: object): DriverScope | undefined {
  const registered = driverOwners.get(globalThis)?.get(key);
  if (registered !== undefined) return registered;
  const owner = operationOwner.get(globalThis)?.getStore();
  return owner?.driverAction ? owner.driverActions ?? owner.scope : undefined;
}

function rememberDriver(key: object, scope: DriverScope): void {
  let owners = driverOwners.get(globalThis);
  if (owners === undefined) {
    owners = new WeakMap();
    driverOwners.set(globalThis, owners);
  }
  owners.set(key, scope);
}

export function bindDriverBudget(budget: object, signal: AbortSignal): void {
  const scope = driverScope(signal);
  if (scope !== undefined) rememberDriver(budget, scope);
}

export function trackDriver(work: Promise<unknown>, key: object): boolean {
  const scope = driverScope(key);
  if (!scope?.trackTriggerAction) return false;
  scope.trackTriggerAction(work);
  return true;
}

export function inDriverAction<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  const storage = operationOwner.get(globalThis);
  const owner = storage?.getStore();
  if (storage === undefined || owner?.triggerTimeout === undefined || owner.scope?.trackTriggerAction === undefined) return run();
  rememberDriver(signal, owner.driverActions ?? owner.scope);
  const work = Promise.resolve(storage.run({ ...owner, driverAction: true }, run));
  trackDriver(work, signal);
  return work;
}
