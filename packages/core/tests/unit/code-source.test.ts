import { describe, expect, it } from 'vitest';
import { codeContainsSecret, spellsAny } from '../../src/agent/code-source.ts';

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
    ['another case', "screen.getByText('PROJ-868ED294');", 'proj-868ed294'],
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

describe('codeContainsSecret', () => {
  const redact = (text: string): string => text.replaceAll("O'Brien!42", '<secret:pw>');

  it('catches secrets spelled out with string escapes', () => {
    expect(codeContainsSecret(String.raw`await field.fill('O\'Brien!42');`, redact)).toBe(true);
    expect(codeContainsSecret(String.raw`await field.fill('\u004f\'Brien!42');`, redact)).toBe(true);
    expect(codeContainsSecret(String.raw`if (ok) /'/.test(x); await field.fill('\u004f\'Brien!42');`, redact)).toBe(true);
    expect(codeContainsSecret("await field.fill(secrets['pw']);", redact)).toBe(false);
  });
});
