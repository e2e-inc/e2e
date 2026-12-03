import { describe, expect, it } from 'vitest';
import { readState } from '../../src/state.ts';

const valid = {
  cookies: [{ name: 'sid', value: { type: 'string', value: 'secret-session' }, domain: 'localhost', path: '/', httpOnly: true, secure: false, sameSite: 'lax' }],
  origins: [{ origin: 'http://localhost:3000', localStorage: [['token', 'abc']] }],
};

describe('readState', () => {
  it('reads a snapshot this engine wrote', () => {
    expect(readState({ format: 'e2e-bidi-storage', version: 1, data: valid })).toEqual(valid);
  });

  it('refuses another format or version', () => {
    expect(() => readState({ format: 'e2e-web-storage', version: 1, data: valid })).toThrow(/unsupported state format e2e-web-storage@1/);
    expect(() => readState({ format: 'e2e-bidi-storage', version: 2, data: valid })).toThrow(/INVALID_STATE|unsupported/);
  });

  it.each([
    ['no cookies list', { origins: [] }],
    ['a cookie with no value', { cookies: [{ name: 'a', domain: 'x' }], origins: [] }],
    ['an opaque origin', { cookies: [], origins: [{ origin: 'file:///etc', localStorage: [] }] }],
    ['a storage entry that is not a pair of strings', { cookies: [], origins: [{ origin: 'http://a', localStorage: [['k', 1]] }] }],
  ])('refuses %s without echoing the snapshot', (_name, data) => {
    const error = (() => {
      try {
        readState({ format: 'e2e-bidi-storage', version: 1, data: { ...data, marker: 'secret-session' } as never });
      } catch (caught) {
        return caught as Error;
      }
      throw new Error('readState accepted it');
    })();
    expect(error.message).not.toContain('secret-session');
    expect(error).toMatchObject({ code: 'INVALID_STATE' });
  });
});
