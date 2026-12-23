import { AsyncLocalStorage } from 'node:async_hooks';
import { pollScopesBrand } from '../internal/brands.ts';
import { realmSlot } from '../internal/realm-slot.ts';
import type { Deadline } from '../internal/time.ts';

/** What a wait that runs a trigger tells the calls inside it. */
export interface TriggerWait {
  /** When the calls give up, so their own error arrives before the wait's; gone once the trigger ended. */
  deadline: Deadline | undefined;
  /** The step calls still running, by what a message calls them. */
  readonly running: Map<Promise<unknown>, string>;
}

export interface OperationScope {
  readonly scope: { readonly over: boolean } | undefined;
  readonly readSignal?: AbortSignal;
  readonly trigger?: TriggerWait;
  readonly outlives?: true;
}

export function operationSlot<T extends OperationScope>() {
  return realmSlot<AsyncLocalStorage<T>>(pollScopesBrand);
}

const slot = operationSlot<OperationScope>();

/** Runs `run` with calls that `within` limits, on top of the limits already around it. */
export function runWithin<T>(within: Pick<OperationScope, 'readSignal' | 'trigger'>, run: () => T): T {
  let storage = slot.get(globalThis);
  if (storage === undefined) {
    storage = new AsyncLocalStorage<OperationScope>();
    slot.set(globalThis, storage);
  }
  const owner = storage.getStore();
  return storage.run({ ...owner, scope: owner?.scope, ...within }, run);
}

/** Binds what the calls of the current code are limited by, for code that runs in another async context. */
export function carryLimits(): <T>(run: () => T) => T {
  const owner = slot.get(globalThis)?.getStore();
  const { readSignal: signal, trigger } = owner ?? {};
  if (signal === undefined) return (run) => run();
  return (run) => runWithin({ readSignal: signal, ...(trigger === undefined ? {} : { trigger }) }, run);
}

export function readSignal(): AbortSignal | undefined {
  return slot.get(globalThis)?.getStore()?.readSignal;
}

export function currentTrigger(): TriggerWait | undefined {
  return slot.get(globalThis)?.getStore()?.trigger;
}

/** Whether the test or hook that ran this code ended. */
export function outlivedTest(): boolean {
  const owner = slot.get(globalThis)?.getStore();
  return owner?.scope?.over === true && !owner.outlives;
}

/** Whether nothing waits for this code any more: its test ended, or the wait or retry around it gave up. */
export function leftRunning(): boolean {
  return outlivedTest() || readSignal()?.aborted === true;
}
