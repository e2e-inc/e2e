import { types } from 'node:util';
import type { Tester } from '@vitest/expect';
import { vitestExpect } from './vitest-expect.ts';

/**
 * Find a distinct expected entry for each actual entry, even when asymmetric matchers overlap.
 * `exact` names the expected entry holding the same reference, and `equal` compares a pair by index.
 */
function matchEntries(size: number, exact: (index: number) => number | undefined, equal: (left: number, right: number) => boolean): boolean {
  const owners = new Map<number, number>();
  const unmatched: number[] = [];
  for (let index = 0; index < size; index += 1) {
    const slot = exact(index);
    if (slot !== undefined && equal(index, slot)) owners.set(slot, index);
    else unmatched.push(index);
  }
  for (const start of unmatched) {
    const queue = [start];
    const visited = new Set<number>();
    const parent = new Map<number, { left: number; slot: number }>();
    let matched = false;
    for (const left of queue) {
      for (let right = 0; right < size; right += 1) {
        if (visited.has(right) || !equal(left, right)) continue;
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
      const same = (a: unknown, b: unknown) => Object.is(a, b) || equals(a, b, nested);
      const entries: [key: unknown, value?: unknown][] = types.isMap(left) ? [...left] : Array.from(left, (entry) => [entry]);
      const candidates: [key: unknown, value?: unknown][] = types.isMap(right) ? [...right] : Array.from(right, (entry) => [entry]);
      const size = entries.length;
      const slots = new Map(candidates.map(([key], slot) => [key, slot]));
      const exact = (index: number) => slots.get(entries[index]![0]);
      // Comparing an iterator drains it, so a pair asked about twice would compare two empty iterators as equal.
      const results = new Map<number, boolean>();
      const equal = (index: number, slot: number): boolean => {
        const pair = index * size + slot;
        let result = results.get(pair);
        if (result === undefined) {
          const [key, value] = entries[index]!;
          const [otherKey, otherValue] = candidates[slot]!;
          // The same reference is the same key, as `Map.get` and `Set.has` see it (`0` and `-0` included).
          result = (exact(index) === slot || same(key, otherKey)) && same(value, otherValue);
          results.set(pair, result);
        }
        return result;
      };
      if (entries.every((_, index) => { const slot = exact(index); return slot !== undefined && equal(index, slot); })) return true;
      if (entries.every(([key]) => isPrimitive(key)) && candidates.every(([key]) => isPrimitive(key))) return false;
      return matchEntries(size, exact, equal);
    } finally {
      active.delete(left);
    }
  }
  return compare(actual, expected, testers.map((tester) => tester === collectionEquality ? compare : tester));
}
