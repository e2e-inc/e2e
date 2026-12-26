import { AsyncLocalStorage } from 'node:async_hooks';
import { pollScopesBrand } from '../internal/brands.ts';
import { realmSlot } from '../internal/realm-slot.ts';
import { NEVER_ABORTS, type Deadline } from '../internal/time.ts';

export interface TriggerWait {
  deadline: Deadline | undefined;
  readonly running: Map<Promise<unknown>, string>;
  readonly stopped: AbortSignal;
  readonly reading: AbortSignal | undefined;
  readonly outer: TriggerWait | undefined;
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

export function runWithin<T>(within: Pick<OperationScope, 'readSignal' | 'trigger'>, run: () => T): T {
  let storage = slot.get(globalThis);
  if (storage === undefined) {
    storage = new AsyncLocalStorage<OperationScope>();
    slot.set(globalThis, storage);
  }
  const owner = storage.getStore();
  return storage.run({ ...owner, scope: owner?.scope, ...within }, run);
}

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

export function heldByTrigger<T>(name: string, work: Promise<T>): Promise<T> {
  for (let trigger = currentTrigger(); trigger !== undefined; trigger = trigger.outer) {
    const { running } = trigger;
    running.set(work, name);
    const ended = (): void => void running.delete(work);
    work.then(ended, ended);
  }
  return work;
}

export function letGo(work: Promise<unknown>, from: TriggerWait | undefined): void {
  for (let trigger = from; trigger !== undefined; trigger = trigger.outer) trigger.running.delete(work);
}

function outermostStopped(from: TriggerWait): TriggerWait | undefined {
  let stopped: TriggerWait | undefined;
  for (let trigger: TriggerWait | undefined = from; trigger !== undefined; trigger = trigger.outer) {
    if (trigger.stopped.aborted) stopped = trigger;
  }
  return stopped;
}

export function runCleanup<T>(run: () => T): T {
  const trigger = currentTrigger();
  if (trigger === undefined) return run();
  const stopped = outermostStopped(trigger);
  if (stopped === undefined && readSignal()?.aborted === true) return run();
  return runWithin({ readSignal: (stopped ?? trigger).reading ?? NEVER_ABORTS, trigger: { ...trigger, deadline: undefined } }, run);
}

export function outlivedTest(): boolean {
  const owner = slot.get(globalThis)?.getStore();
  return owner?.scope?.over === true && !owner.outlives;
}

export function leftRunning(): boolean {
  return outlivedTest() || readSignal()?.aborted === true;
}
