import { AsyncLocalStorage } from 'node:async_hooks';
import { markAbandonedRejection } from '../internal/abandoned.ts';
import { pollScopesBrand } from '../internal/brands.ts';
import { classifyError } from '../internal/errors.ts';
import { realmSlot } from '../internal/realm-slot.ts';

export interface OperationScope {
  readonly scope: { readonly over: boolean } | undefined;
  readonly readSignal?: AbortSignal;
  readonly outlives?: true;
  readonly fixture?: { readonly session: AbortSignal | undefined; wait?: Promise<void>; signal: AbortSignal | undefined };
}

export function operationSlot<T extends OperationScope>() {
  return realmSlot<AsyncLocalStorage<T>>(pollScopesBrand);
}

const slot = operationSlot<OperationScope>();

export function withReadSignal<T>(run: () => T, signal: AbortSignal): T {
  const active = slot.getOrCreate(globalThis, () => new AsyncLocalStorage<OperationScope>());
  const owner = active.getStore();
  return active.run({ ...owner, scope: owner?.scope, readSignal: signal }, run);
}

export function interruptedDuringSetup(fixture: OperationScope['fixture'], startedWith: AbortSignal | undefined): boolean {
  return fixture !== undefined && startedWith?.aborted !== true && (fixture.wait !== undefined || fixture.signal !== startedWith);
}

export function readAfterHandover<T>(read: () => Promise<T>): Promise<T> {
  const fixture = currentOperationScope()?.fixture;
  if (fixture === undefined) return read();
  if (fixture.wait !== undefined) return fixture.wait.then(read);
  const startedWith = fixture.signal;
  return read().catch((cause: unknown) => {
    if (!interruptedDuringSetup(fixture, startedWith)) throw cause;
    const error = classifyError(cause);
    if (error.code !== 'CANCELLED') throw cause;
    markAbandonedRejection(error);
    throw error;
  });
}

export function readSignal(): AbortSignal | undefined {
  return currentOperationScope()?.readSignal;
}

export function currentOperationScope(): OperationScope | undefined {
  return slot.get(globalThis)?.getStore();
}

export function leftRunning(): boolean {
  const owner = currentOperationScope();
  return owner?.scope?.over === true && !owner.outlives;
}
