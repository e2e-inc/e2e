import { realmSlot } from './realm-slot.ts';

const slot = realmSlot<true>('e2e.unsent.v1');

export function unsent<T extends Error>(error: T): T {
  slot.set(error, true);
  return error;
}

export function isMarkedUnsent(cause: unknown): boolean {
  return slot.get(cause) === true;
}
