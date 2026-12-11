import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { LIBRARY_CALL } from '../../src/page-lib.ts';
import { stripJsSource } from '../../src/strip-source.ts';

describe('stripJsSource', () => {
  it('removes line comments, block comments, indentation, and blank lines', () => {
    const input = `
      /** JSDoc comment */
      function add(a, b) {
        // inline comment
        const sum = a /* mid */ + b;

        return sum;
      }
    `;
    expect(stripJsSource(input)).toBe('function add(a, b) {\nconst sum = a + b;\nreturn sum;\n}');
  });

  it('preserves comment-like sequences inside strings, template literals, and nested expressions', () => {
    const input = [
      'const a = "http://example.com /* keep */";',
      "const b = 'a // b \\' /* c */';",
      'const c = `prefix // keep ${/* drop */ a + `inner /* keep */ ${1 /* drop */ + 2}`} // end`;',
    ].join('\n');
    const stripped = stripJsSource(input);
    expect(stripped).toContain('"http://example.com /* keep */"');
    expect(stripped).toContain("'a // b \\' /* c */'");
    expect(stripped).not.toContain('/* drop */');
    const result = vm.runInNewContext(`${stripped}; [a, b, c]`) as string[];
    expect(result).toEqual([
      'http://example.com /* keep */',
      "a // b ' /* c */",
      'prefix // keep http://example.com /* keep */inner /* keep */ 3 // end',
    ]);
  });

  it('distinguishes regular-expression literals from division across expression and condition contexts', () => {
    const input = `
      function check(x, s) {
        const half = x / 2; // divide after identifier
        const ratio = (x + 2) / 2; // divide after grouping paren
        if (x > 0) /a\\/b[/*]/.test(s); // regex after condition paren
        return /foo\\/\\/bar/.test(s) ? half + ratio : 0;
      }
    `;
    const stripped = stripJsSource(input);
    expect(stripped).not.toContain('divide after');
    expect(stripped).not.toContain('regex after');
    const fn = vm.runInNewContext(`(${stripped})`) as (x: number, s: string) => number;
    expect(fn(4, 'foo//bar')).toBe(5);
    expect(fn(4, 'nope')).toBe(0);
  });

  it('keeps adjacent tokens separated when removing an inline block comment', () => {
    const stripped = stripJsSource('return/*comment*/value;');
    expect(stripped).toBe('return value;');
  });

  it('substantially shrinks LIBRARY_CALL while keeping it valid JavaScript', () => {
    expect(LIBRARY_CALL.length).toBeLessThan(95_000);
    expect(() => new vm.Script(`(${LIBRARY_CALL})`)).not.toThrow();
  });
});
