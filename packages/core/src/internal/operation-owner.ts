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
  readonly readSignal?: AbortSignal;
  readonly outlives?: true;
}

/** Share the caller's async context across package copies. */
export function operationSlot<T extends OperationScope>() {
  return realmSlot<AsyncLocalStorage<T>>(pollScopesBrand);
}

/** The current operation, including any screen mutation that can outlive cancellation. */
export const operationOwner = operationSlot<OperationScope>();
