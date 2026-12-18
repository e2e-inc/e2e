import { types } from 'node:util';
import type { Tester } from '@vitest/expect';
import { vitestExpect } from './vitest-expect.ts';

/** Find a distinct expected entry for each actual entry, even when asymmetric matchers overlap. */
function matchEntries<T>(actual: T[], expected: T[], key: (entry: T) => unknown, equal: (left: T, right: T) => boolean): boolean {
  const owners = new Map<number, number>();
  const slots = new Map(expected.map((entry, index) => [key(entry), index]));
  const unmatched: number[] = [];
  for (const [index, entry] of actual.entries()) {
    const slot = slots.get(key(entry));
    if (slot !== undefined && equal(entry, expected[slot]!)) owners.set(slot, index);
    else unmatched.push(index);
  }
  for (const start of unmatched) {
    const queue = [start];
    const visited = new Set<number>();
    const parent = new Map<number, { left: number; slot: number }>();
    let matched = false;
    for (const left of queue) {
      for (const [right, candidate] of expected.entries()) {
        if (visited.has(right) || !equal(actual[left]!, candidate)) continue;
        visited.add(right);
        const owner = owners.get(right);
        if (owner !== undefined) {
          parent.set(owner, { left, slot: right });
          queue.push(owner);
          continue;
        }
        // Move earlier matches along this path to leave a free entry for start.
        let slot = right;
        let item = left;
        while (item !== start) {
          owners.set(slot, item);
          const previous = parent.get(item)!;
          slot = previous.slot;
          item = previous.left;
        }
        owners.set(slot, start);
        matched = true;
        break;
      }
      if (matched) break;
    }
    if (!matched) return false;
  }
  return true;
}

/** Only objects (including asymmetric matchers) can give two distinct keys a structural match. */
function isPrimitive(value: unknown): boolean {
  return value === null || (typeof value !== 'object' && typeof value !== 'function');
}

/** Compare native unordered collections with the same nested testers as the surrounding matcher. */
export function collectionEquality(actual: unknown, expected: unknown, testers: Tester[]): boolean | undefined {
  if (!types.isSet(actual) && !types.isMap(actual)) return undefined;
  const active = new Map<object, object>();
  function compare(left: unknown, right: unknown, nested: Tester[]): boolean | undefined {
    if (!(types.isSet(left) && types.isSet(right)) && !(types.isMap(left) && types.isMap(right))) return undefined;
    if (left.constructor !== right.constructor || left.size !== right.size) return false;
    if (active.has(left)) return active.get(left) === right;
    active.set(left, right);
    try {
      const { equals } = vitestExpect();
      const equal = (a: unknown, b: unknown) => Object.is(a, b) || equals(a, b, nested);
      if (types.isSet(left) && types.isSet(right)) {
        const entries = [...left];
        if (entries.every((entry) => right.has(entry))) return true;
        const candidates = [...right];
        if (entries.every(isPrimitive) && candidates.every(isPrimitive)) return false;
        return matchEntries(entries, candidates, (entry) => entry, equal);
      }
      if (types.isMap(left) && types.isMap(right)) {
        const entries = [...left];
        if (entries.every(([key, value]) => right.has(key) && equal(value, right.get(key)))) return true;
        const candidates = [...right];
        if (entries.every(([key]) => isPrimitive(key)) && candidates.every(([key]) => isPrimitive(key))) return false;
        return matchEntries(entries, candidates, ([key]) => key, ([k, v], [key, value]) => equal(k, key) && equal(v, value));
      }
    } finally {
      active.delete(left);
    }
    return undefined;
  }
  return compare(actual, expected, testers.map((tester) => tester === collectionEquality ? compare : tester));
}
