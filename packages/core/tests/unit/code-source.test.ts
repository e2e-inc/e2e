import { describe, expect, it } from 'vitest';
import { codeContainsSecret, constantResults, spellsAny } from '../../src/agent/code-source.ts';

describe('spellsAny', () => {
  it.each([
    ['a string', "await field.fill('Acme 42');"],
    ['a template around an expression', 'const text = `${prefix({ of: `x` })} Acme 42`;'],
    ['a string inside a template expression', "const text = `for ${label('Acme 42')}`;"],
    ['a regular expression that holds a quote', "getByText(/it's Acme 42/);"],
    ['a string after a regular expression that holds a quote', "getByText(/['`]/); fill('Acme 42');"],
    ['a string after a for await loop over a regular expression that holds a quote', "for await (const row of rows) /['`]/.test(row); fill('Acme 42');"],
    ['a string after a division', "const half = total / 2; fill('Acme 42'); const third = total / 3;"],
  ])('finds a value in %s', (_where, code) => {
    expect(spellsAny(code, ['Acme 42'])).toBe(true);
  });

  it.each([
    ['a method', "await field.fill(params.word);"],
    ['a name inside a template expression', 'const text = `${params.fill} now`;'],
    ['a comment', "// fill the field\nawait field.press('Enter');"],
    ['a name between two divisions', 'const ratio = total / fill / count;'],
  ])('ignores a value that only names %s', (_where, code) => {
    expect(spellsAny(code, ['fill'])).toBe(false);
  });

  it.each([
    ['a number', 'await field.fill(String(48213));', '48213'],
    ['an escaped quote', String.raw`await field.fill('O\'Brien');`, "O'Brien"],
    ['code point escapes', String.raw`await field.fill("\u{4a}os\u00e9 \x26 Co");`, 'José & Co'],
    ['a short word that is the whole string', "await field.fill('Pay');", 'Pay'],
    ['a short word that is a whole pattern', 'screen.getByText(/^Pay$/);', 'Pay'],
    ['an id inside an address', "await screen.navigate('/orders/a7f3');", 'a7f3'],
  ])('finds a value written as %s', (_how, code, value) => {
    expect(spellsAny(code, [value])).toBe(true);
  });

  it.each([
    ['a short word', "screen.getByRole('button', 'Pay now');", 'Pay'],
    ['a number', "screen.getByTestId('row-1234');", '123'],
  ])('ignores %s that is only part of longer text', (_what, code, value) => {
    expect(spellsAny(code, [value])).toBe(false);
  });

  it('catches short embedded values in substring save mode', () => {
    expect(spellsAny("await field.fill('alice@example.com');", ['alice'], 'substring')).toBe(true);
    expect(spellsAny("await expect(toast).toHaveText('Project Zofia created');", ['Zofia'], 'substring')).toBe(true);
  });
});

describe('constantResults', () => {
  it.each([
    ['a number', 'await screen.title(); return 1;', [1]],
    ['a negative number', 'await screen.title(); return -1;', [-1]],
    ['an empty array', 'await screen.title(); return [];', [[]]],
    ['an empty object', 'await screen.title(); return {};', [{}]],
    ['a boolean without a semicolon', 'await screen.title()\nreturn true', [true]],
    ['a field of an object', "const name = await heading.textContent();\nreturn { name, count: 2, tags: ['a', name] };", [2, 'a']],
    ['a field of every row', 'return rows.map((row) => ({ name: row, open: true }));', [true]],
    ['a return beside a helper that has its own', 'const cents = (text) => { return Number(text); };\nawait screen.title();\nreturn 7;', [7]],
  ])('finds %s', (_what, code, found) => {
    expect(constantResults(code)).toEqual(found);
  });

  it.each([
    ['a comparison', "return (await screen.getByRole('listitem').count()) > 0;"],
    ['a conversion', "return Number((await total.textContent()).split(' ')[1].slice(1));"],
    ['one of two returns', 'if (await banner.isVisible()) return true;\nreturn false;'],
    ['a ternary', "return { state: (await box.isVisible()) ? 1 : 2, on: text === 'on' ? true : false };"],
    ['a fallback', 'return { count: Number(await total.textContent()) || 0 };'],
    ['options of a call', "return { name: await screen.getByText('Total', { exact: true }).nth(1).textContent() };"],
    ['a count that starts at zero', 'let count = 0;\nfor (const row of rows) count += 1;\nreturn count;'],
  ])('leaves out %s', (_what, code) => {
    expect(constantResults(code)).toEqual([]);
  });
});

describe('codeContainsSecret', () => {
  const redact = (text: string): string => text.replaceAll("O'Brien!42", '<secret:pw>');

  it('catches secrets spelled out with string escapes', () => {
    expect(codeContainsSecret(String.raw`await field.fill('O\'Brien!42');`, redact)).toBe(true);
    expect(codeContainsSecret(String.raw`await field.fill('\u004f\'Brien!42');`, redact)).toBe(true);
    expect(codeContainsSecret(String.raw`if (ok) /'/.test(x); await field.fill('\u004f\'Brien!42');`, redact)).toBe(true);
    expect(codeContainsSecret("await field.fill(secrets['pw']);", redact)).toBe(false);
  });
});
