interface Held {
  readonly inside: readonly unknown[];
  readonly changed: () => boolean;
  readonly restore?: () => void;
}

type Prototypes = ReadonlySet<object | null>;

export interface CarriedState {
  readonly changed: boolean;
  readonly restore: () => boolean;
}

const PLAIN: readonly (object | null)[] = [null, Object.prototype, Array.prototype];

export function holdState(values: readonly unknown[]): CarriedState {
  const plain: Prototypes = new Set([...PLAIN, ...values.flatMap((value) => (typeof value === 'function' ? [value.prototype as object] : []))]);
  const held = new Map<object, Held>();
  const waiting = [...values];
  for (let value = waiting.pop(); value !== undefined || waiting.length > 0; value = waiting.pop()) {
    if (typeof value !== 'object' || value === null || held.has(value)) continue;
    const each = hold(value, plain);
    held.set(value, each);
    for (const inside of each.inside) waiting.push(inside);
  }
  const changed = (): Held[] => [...held.values()].filter((each) => each.changed());
  return {
    get changed() { return changed().length > 0; },
    restore: () => {
      const found = changed();
      if (!found.every(({ restore }) => restore !== undefined)) return false;
      for (const { restore } of found) restore?.();
      return true;
    },
  };
}

function hold(value: object, plain: Prototypes): Held {
  if (value instanceof Map) {
    return holdItems(() => [...value].flat(), (items) => {
      value.clear();
      for (let index = 0; index < items.length; index += 2) value.set(items[index], items[index + 1]);
    });
  }
  if (value instanceof Set) {
    return holdItems(() => [...value], (items) => {
      value.clear();
      for (const item of items) value.add(item);
    });
  }
  if (value instanceof Date) return holdItems(() => [value.getTime()], ([time]) => void value.setTime(time as number));
  if (value instanceof URL) {
    return holdItems(() => [value.href], ([href]) => {
      value.href = href as string;
    });
  }
  if (ArrayBuffer.isView(value)) return holdBytes(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  return holdMembers(value, plain.has(Object.getPrototypeOf(value) as object | null) && Object.isExtensible(value));
}

function holdItems(read: () => unknown[], write: (items: readonly unknown[]) => void): Held {
  const inside = read();
  return { inside, changed: () => !sameItems(inside, read()), restore: () => write(inside) };
}

function holdBytes(bytes: Uint8Array): Held {
  const before = bytes.slice();
  return { inside: [], changed: () => !Buffer.from(before.buffer).equals(bytes), restore: () => bytes.set(before) };
}

function holdMembers(value: object, restorable: boolean): Held {
  const members = Object.getOwnPropertyDescriptors(value);
  const contents = (of: PropertyDescriptorMap): unknown[] =>
    Reflect.ownKeys(of).flatMap((key): unknown[] => [key, Reflect.get(of[key] ?? {}, 'get') ?? of[key]?.value]);
  const before = contents(members);
  const changed = (): boolean => !sameItems(before, contents(Object.getOwnPropertyDescriptors(value)));
  if (!restorable) return { inside: [], changed };
  return {
    inside: before,
    changed,
    restore: () => {
      if (Array.isArray(value)) value.length = 0;
      for (const key of Reflect.ownKeys(value)) Reflect.deleteProperty(value, key);
      Object.defineProperties(value, members);
    },
  };
}

function sameItems(one: readonly unknown[], other: readonly unknown[]): boolean {
  return one.length === other.length && one.every((item, index) => Object.is(item, other[index]));
}
