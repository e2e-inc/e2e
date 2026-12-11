import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { readSemanticsFunction } from '@e2e-dev/dom';
import { nodeOp } from '../../src/in-page/node-ops.ts';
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

  it('treats keyword-named properties as property accesses rather than regex-preceding keywords', () => {
    const input = `
      function divideProperties(counts, obj) {
        const a = counts.of / 2;
        const b = obj?.in / 2;
        const c = obj.if(1) / 2;
        return "/   path";
      }
    `;
    const stripped = stripJsSource(input);
    expect(stripped).toContain('return "/   path";');
    const fn = vm.runInNewContext(`(${stripped})`) as (counts: { of: number }, obj: { in: number; if: (n: number) => number }) => string;
    expect(fn({ of: 8 }, { in: 6, if: (n) => n * 4 })).toBe('/   path');
  });

  it('handles Unicode line terminators U+2028 and U+2029 in comments and statements', () => {
    const input = 'const a = 1; // comment\u2028const b = 2; /* block\u2029comment */ return a + b;';
    const stripped = stripJsSource(input);
    expect(stripped).toBe('const a = 1;\nconst b = 2;\nreturn a + b;');
    expect(vm.runInNewContext(`(() => { ${stripped} })()`)).toBe(3);
  });

  it('keeps adjacent tokens separated when removing an inline block comment', () => {
    const stripped = stripJsSource('return/*comment*/value;');
    expect(stripped).toBe('return value;');
  });

  it('substantially shrinks LIBRARY_CALL relative to its unstripped source while keeping it valid JavaScript', () => {
    const unstripped = readSemanticsFunction.toString().length + nodeOp.toString().length;
    expect(LIBRARY_CALL.length).toBeLessThan(unstripped * 0.7);
    expect(() => new vm.Script(`(${LIBRARY_CALL})`)).not.toThrow();
  });
});
