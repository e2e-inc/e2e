import { describe, expect, it } from 'vitest';
import { addMembers, compose, CORE_CONTEXT_MEMBERS } from '../../src/run/context.ts';

describe('addMembers', () => {
  it('preserves non-enumerable symbol bindings across addMembers and compose', () => {
    const binding = Symbol('engine.surface');
    const handle = { id: 'handle-1' };
    const members = { cookies: () => [] };
    Object.defineProperty(members, binding, { value: handle });

    const base = addMembers({ platform: 'web' }, members, 'context', [...CORE_CONTEXT_MEMBERS, Symbol.asyncDispose]);
    const launched = Object.freeze(compose(base, { close: async () => undefined, [Symbol.asyncDispose]: async () => undefined }));
    const testView = compose(launched, { name: 'default', target: 'web' });

    expect(Object.keys(launched)).not.toContain(binding);
    expect(Object.hasOwn(launched, binding)).toBe(true);
    expect((launched as Record<symbol, unknown>)[binding]).toBe(handle);
    expect(Object.hasOwn(testView, binding)).toBe(true);
    expect((testView as Record<symbol, unknown>)[binding]).toBe(handle);
    expect(Object.hasOwn({ ...launched }, binding)).toBe(false);
  });

  it.each([
    [Symbol.asyncDispose, /would replace the core one/],
    ['then', /cannot define "then"/],
  ] as const)('rejects reserved context member %s', (key, reason) => {
    const members = { [key]: async () => undefined };
    expect(() => addMembers({}, members, 'context', [...CORE_CONTEXT_MEMBERS, Symbol.asyncDispose])).toThrow(reason);
  });
});
