/**
 * Whether a curried registrar's second call continues the expression its
 * first call opened, from the positions a stack gives: V8 places the second
 * call at its `(`, JavaScriptCore (Bun) at the `)` that closes the first
 * call. A registrar kept and called later keeps its own position.
 */

import { describe, expect, it } from 'vitest';
import type { SourceLocation } from '@e2e-dev/core/lib/internal/source';
import { CallSites, declarationFrames } from '../../src/collect/call-site.ts';

const FILE = '/repo/tests/a.e2e.ts';

/** The 1-based position of the `nth` occurrence of `needle` in `text`, plus `shift` characters. */
function at(text: string, needle: string, { nth = 1, shift = 0, file = FILE } = {}): SourceLocation {
  let index = -1;
  for (let found = 0; found < nth; found += 1) {
    index = text.indexOf(needle, index + 1);
    if (index === -1) throw new Error(`no ${needle} #${nth} in the fixture`);
  }
  index += shift;
  const before = text.slice(0, index).split(/\r\n|[\n\r]/);
  return { file, line: before.length, column: before.at(-1)!.length + 1 };
}

function sites(text: string): CallSites {
  return new CallSites(() => text);
}

const TABLE = `import { test } from 'e2e';

test.each([
  ['a)'],
  [/b\\)/.source],
])('row %s', async () => {});
`;

describe('CallSites.continues', () => {
  it('matches the second call at its ( (V8) and at the ) that closes the first call (JavaScriptCore)', () => {
    const opening = at(TABLE, 'each');
    expect(sites(TABLE).continues(opening, at(TABLE, ')(', { shift: 1 }))).toBe(true);
    expect(sites(TABLE).continues(opening, at(TABLE, ')('))).toBe(true);
  });

  it('refuses a position inside the rows or the second call\'s arguments', () => {
    const opening = at(TABLE, 'each');
    expect(sites(TABLE).continues(opening, at(TABLE, "['a)']"))).toBe(false);
    expect(sites(TABLE).continues(opening, at(TABLE, "'row"))).toBe(false);
  });

  it('refuses an opening position outside the first call', () => {
    expect(sites(TABLE).continues(at(TABLE, 'import'), at(TABLE, ')(', { shift: 1 }))).toBe(false);
  });

  it('refuses a kept registrar, reached by name, a getter, a comma, or an index', () => {
    const text = `const kept = test.runIf(true);
kept('a', fn);
get()('b', fn);
(0, kept)('c', fn);
[kept][0]('d', fn);
`;
    const opening = at(text, 'runIf');
    for (const title of ["'a'", "'b'", "'c'", "'d'"]) {
      expect(sites(text).continues(opening, at(text, title, { shift: -1 }))).toBe(false);
    }
  });

  it('refuses a registrar passed through another call, which opens inside its arguments, with or without a method on the result', () => {
    for (const text of ["wrap(\n  test.runIf(true),\n)('wrapped', fn);\n", "wrap(\n  test.runIf(true),\n).bind(null)('wrapped', fn);\n"]) {
      expect(sites(text).continues(at(text, 'runIf'), at(text, ")('", { shift: 1 }))).toBe(false);
      expect(sites(text).continues(at(text, 'runIf'), at(text, ")('"))).toBe(false);
    }
  });

  it('matches a method called on the first call, as in test.runIf(x).bind(null), the line its statement opens on', () => {
    const text = "test.runIf(\n  true,\n).bind(null)('bound', fn);\n";
    expect(sites(text).continues(at(text, 'runIf'), at(text, ")('", { shift: 1 }))).toBe(true);
    expect(sites(text).continues(at(text, 'runIf'), at(text, ")('"))).toBe(true);
  });

  it('matches a curried call read from a call, as in test.extend(...).for(rows)', () => {
    const text = `test.extend({}).for([
  ['a'],
])('row %s', fn);
`;
    expect(sites(text).continues(at(text, 'for'), at(text, ")('", { shift: 1 }))).toBe(true);
    expect(sites(text).continues(at(text, 'for'), at(text, ")('"))).toBe(true);
  });

  it('matches a parenthesized first call, type arguments, a comment between the calls, and an optional call', () => {
    const text = `(test.each([
  ['a'],
]))('paren %s', fn);
test.each<[string]>([
  ['b'],
]) /* ) */ ('typed %s', fn);
test.each([
  ['c'],
])?.('optional %s', fn);
`;
    expect(sites(text).continues(at(text, 'each'), at(text, "'paren", { shift: -1 }))).toBe(true);
    expect(sites(text).continues(at(text, 'each', { nth: 2 }), at(text, "('typed"))).toBe(true);
    expect(sites(text).continues(at(text, 'each', { nth: 3 }), at(text, ')?.('))).toBe(true);
  });

  it('counts a carriage return alone as a line break, and no byte order mark', () => {
    const text = "\uFEFFtest.each([\r  ['a'],\r])('row %s', fn);\r";
    const plain = text.slice(1);
    expect(sites(text).continues(at(plain, 'each'), at(plain, ')(', { shift: 1 }))).toBe(true);
  });

  it('refuses a file that does not parse, cannot be read, or another file', () => {
    expect(sites('test.each([\n])(\n').continues({ file: FILE, line: 1, column: 6 }, { file: FILE, line: 2, column: 3 })).toBe(false);
    const unreadable = new CallSites(() => {
      throw new Error('ENOENT');
    });
    expect(unreadable.continues(at(TABLE, 'each'), at(TABLE, ')(', { shift: 1 }))).toBe(false);
    expect(sites(TABLE).continues(at(TABLE, 'each'), at(TABLE, ')(', { shift: 1, file: '/repo/tests/b.e2e.ts' }))).toBe(false);
  });

  it('reads each file once', () => {
    let reads = 0;
    const counted = new CallSites(() => {
      reads += 1;
      return TABLE;
    });
    counted.continues(at(TABLE, 'each'), at(TABLE, ')('));
    counted.continues(at(TABLE, 'each'), at(TABLE, ')('));
    expect(reads).toBe(1);
  });
});

describe('declarationFrames', () => {
  const caller: SourceLocation = { file: '/repo/tests/a.e2e.ts', line: 40, column: 1 };
  const opening = at(TABLE, 'each');
  const second = at(TABLE, ')(', { shift: 1 });

  it('takes the first call\'s frames when the second call continues it from the same callers', () => {
    expect(declarationFrames([opening, caller], [second, caller], sites(TABLE))).toEqual([opening, caller]);
  });

  it('keeps its own frames when the callers differ or nothing opened', () => {
    const frames = [second, { ...caller, line: 41 }];
    expect(declarationFrames([opening, caller], frames, sites(TABLE))).toBe(frames);
    expect(declarationFrames([], frames, sites(TABLE))).toBe(frames);
    expect(declarationFrames([opening, caller], frames, undefined)).toBe(frames);
  });

  it('keeps its own frames, without reading the file, when both calls are on one line', () => {
    const text = "test.each([1])('one line %s', fn);\n";
    let reads = 0;
    const counted = new CallSites(() => {
      reads += 1;
      return text;
    });
    const frames = [at(text, ")('", { shift: 1 }), caller];
    expect(declarationFrames([at(text, 'each'), caller], frames, counted)).toBe(frames);
    expect(reads).toBe(0);
  });
});
