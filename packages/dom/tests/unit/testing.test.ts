import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { createClassMatcher, createUrlMatcher } from '../../src/testing.ts';

describe('createUrlMatcher', () => {
  const base = 'http://localhost:3000/';

  it('resolves relative URLs against appBase and matches serialized URLs exactly', () => {
    const matcher = createUrlMatcher('expect.toHaveURL', '/billing?filter={"a":1}', { appBase: base, navigable: true });
    expect(matcher.expected).toBe('URL http://localhost:3000/billing?filter={%22a%22:1}');
    expect(matcher.evaluate('http://localhost:3000/billing?filter={"a":1}')).toEqual({
      matches: true,
      observed: 'URL http://localhost:3000/billing?filter={"a":1}',
    });
    expect(matcher.evaluate('http://localhost:3000/billing')).toEqual({
      matches: false,
      observed: 'URL http://localhost:3000/billing',
    });
  });

  it('reads glob characters literally rather than expanding globs', () => {
    const matcher = createUrlMatcher('expect.toHaveURL', '**/classes?tab=a', { appBase: base, navigable: true });
    expect(matcher.evaluate('http://localhost:3000/classes?tab=a').matches).toBe(false);
  });

  it('applies ignoreCase to string comparisons and RegExp flags', () => {
    const str = createUrlMatcher('expect.toHaveURL', '/Dashboard', { appBase: base, navigable: true, ignoreCase: true });
    expect(str.expected).toBe('URL http://localhost:3000/Dashboard (ignoring case)');
    expect(str.evaluate('http://localhost:3000/dashboard').matches).toBe(true);

    const addFlag = createUrlMatcher('expect.toHaveURL', /DASHBOARD$/, { appBase: base, navigable: true, ignoreCase: true });
    expect(addFlag.expected).toBe('URL /DASHBOARD$/ (ignoring case)');
    expect(addFlag.evaluate('http://localhost:3000/dashboard').matches).toBe(true);

    const stripFlag = createUrlMatcher('expect.toHaveURL', /dashboard$/i, { appBase: base, navigable: true, ignoreCase: false });
    expect(stripFlag.expected).toBe('URL /dashboard$/i');
    expect(stripFlag.evaluate('http://localhost:3000/Dashboard').matches).toBe(false);
  });

  it('resets lastIndex on global and sticky RegExps and accepts cross-realm RegExps', () => {
    const globalRe = createUrlMatcher('expect.toHaveURL', /board/g, { appBase: base, navigable: true });
    expect(globalRe.evaluate('http://localhost:3000/board').matches).toBe(true);
    expect(globalRe.evaluate('http://localhost:3000/board').matches).toBe(true);

    const foreign = runInNewContext('/index\\.html$/') as RegExp;
    const crossRealm = createUrlMatcher('expect.toHaveURL', foreign, { navigable: false });
    expect(crossRealm.evaluate('file:///app/index.html').matches).toBe(true);
  });

  it('distinguishes navigable APP_URL_REQUIRED from non-navigable INVALID_ARGUMENT without appBase', () => {
    expect(() => createUrlMatcher('expect.toHaveURL', '/path', { navigable: true })).toThrow(
      expect.objectContaining({ code: 'APP_URL_REQUIRED' }),
    );
    expect(() => createUrlMatcher('expect.toHaveURL', '/path', { navigable: false })).toThrow(
      expect.objectContaining({
        code: 'INVALID_ARGUMENT',
        message: 'expect.toHaveURL takes an absolute URL or a RegExp, not "/path"',
      }),
    );
  });

  it('rejects non-boolean ignoreCase and invalid expected values', () => {
    expect(() =>
      createUrlMatcher('expect.toHaveURL', '/ok', { appBase: base, navigable: true, ignoreCase: 'yes' }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', message: 'expect.toHaveURL option ignoreCase must be a boolean' }));

    expect(() =>
      createUrlMatcher('expect.toHaveURL', (() => true) as unknown as string, { appBase: base, navigable: true }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });
});

describe('createClassMatcher', () => {
  it('collapses whitespace for whole-list string matching and tests RegExps against the normalized list', () => {
    const whole = createClassMatcher('card active');
    expect(whole.expected).toBe('class "card active"');
    expect(whole.evaluate('  card   active  ')).toEqual({ matches: true, observed: 'class "  card   active  "' });
    expect(whole.evaluate('card')).toEqual({ matches: false, observed: 'class "card"' });

    const partial = createClassMatcher(/active/);
    expect(partial.expected).toBe('class /active/');
    expect(partial.evaluate('  card   active  ').matches).toBe(true);
    expect(partial.evaluate('card idle').matches).toBe(false);
  });

  it('distinguishes an absent class attribute from an empty class attribute', () => {
    const empty = createClassMatcher('');
    expect(empty.evaluate(null)).toEqual({ matches: false, observed: 'no class attribute' });
    expect(empty.evaluate('')).toEqual({ matches: true, observed: 'class ""' });
    expect(empty.evaluate('   ')).toEqual({ matches: true, observed: 'class "   "' });
  });

  it('rejects non-string non-RegExp patterns', () => {
    expect(() => createClassMatcher(42 as unknown as string)).toThrow(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
    );
  });
});
