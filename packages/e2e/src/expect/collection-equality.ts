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

/** What a one-shot iterator has yielded so far, kept so a later comparison reads the same items. */
interface Replay {
  items: unknown[];
  done: boolean;
}

/** An iterator that returns itself from `Symbol.iterator`, so iterating it twice yields nothing the second time. */
function isOneShot(value: unknown): value is Iterator<unknown> & object {
  if (typeof value !== 'object' || value === null || typeof (value as Iterator<unknown>).next !== 'function') return false;
  const iterate = (value as Partial<Iterable<unknown>>)[Symbol.iterator];
  return typeof iterate === 'function' && iterate.call(value) === value;
}

/** Compare native unordered collections with the same nested testers as the surrounding matcher. */
export function collectionEquality(actual: unknown, expected: unknown, testers: Tester[]): boolean | undefined {
  if (!types.isSet(actual) && !types.isMap(actual)) return undefined;
  const active = new Map<object, object>();
  const replays = new WeakMap<object, Replay>();
  /** Reads `source` as far as `index`, and returns what it yielded when it has an item there. */
  function readTo(source: Iterator<unknown> & object, index: number): Replay | undefined {
    let replay = replays.get(source);
    if (replay === undefined) replays.set(source, (replay = { items: [], done: false }));
    while (!replay.done && replay.items.length <= index) {
      const next = source.next();
      if (next.done === true) replay.done = true;
      else replay.items.push(next.value);
    }
    return index < replay.items.length ? replay : undefined;
  }
  /**
   * Matching tries an entry against several candidates, and a plain comparison drains an iterator on the first try:
   * later tries would then see it empty, failing equal collections or passing unequal ones.
   */
  function replayIterators(left: unknown, right: unknown, nested: Tester[]): boolean | undefined {
    if (!isOneShot(left) || !isOneShot(right)) return undefined;
    if (left === right) return true;
    if (left.constructor !== right.constructor) return false;
    const { equals } = vitestExpect();
    for (let index = 0; ; index += 1) {
      const ours = readTo(left, index);
      const theirs = readTo(right, index);
      if (ours === undefined || theirs === undefined) return ours === theirs;
      if (!equals(ours.items[index], theirs.items[index], nested)) return false;
    }
  }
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
      const equal = (index: number, slot: number): boolean => {
        const [key, value] = entries[index]!;
        const [otherKey, otherValue] = candidates[slot]!;
        // The same reference is the same key, as `Map.get` and `Set.has` see it (`0` and `-0` included).
        return (exact(index) === slot || same(key, otherKey)) && same(value, otherValue);
      };
      if (entries.every((_, index) => { const slot = exact(index); return slot !== undefined && equal(index, slot); })) return true;
      if (entries.every(([key]) => isPrimitive(key)) && candidates.every(([key]) => isPrimitive(key))) return false;
      return matchEntries(size, exact, equal);
    } finally {
      active.delete(left);
    }
  }
  return compare(actual, expected, [replayIterators, ...testers.map((tester) => (tester === collectionEquality ? compare : tester))]);
}
