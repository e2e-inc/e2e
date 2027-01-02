import { describe, expect, it } from 'vitest';
import { compileStatements, type CodeScope } from '../../src/agent/code-source.ts';
import { actsFrom, outcomeChecks, statementsOf } from '../../src/agent/code-statements.ts';

const piecesOf = (code: string): string[] => statementsOf(code).map((statement) => statement.code.trim());

describe('statementsOf', () => {
  it('splits at the semicolon that ends each await, and at no other', () => {
    const pieces = ["await screen.getByLabel('Note').fill('a; b');", "await tools.seed({ sku: `x;${params.id}` });", "// then\nawait expect(\n  screen.getByRole('status'),\n).toHaveText('Saved;');"];
    expect(piecesOf(pieces.join('\n'))).toEqual(pieces);
  });

  it.each([
    ['a declaration', "const label = 'Pay';\nawait screen.getByText(label).tap();"],
    ['a loop', "await screen.see(1);\nfor (const n of [4, 5]) await screen.see(n);"],
    ['a line with no semicolon', 'await screen.see(1);\nscreen.see(2)'],
  ])('keeps code that holds %s whole', (_what, code) => {
    expect(piecesOf(code)).toEqual([code]);
  });

  it('runs the statements in order, and says how many passed', async () => {
    const seen: unknown[] = [];
    const scope = { screen: { see: async (value: unknown) => seen.push(value) } } as unknown as CodeScope;
    await compileStatements(statementsOf('await screen.see(1);\n// then\nawait screen.see(2);').map(({ code }) => code))(scope, (count) => seen.push(`passed ${String(count)}`));
    expect(seen).toEqual([1, 'passed 1', 2]);
  });
});

describe('outcomeChecks', () => {
  const held = "await expect(screen.getByRole('status')).toHaveText('Paid; thanks');";

  it.each([
    ['a check after an action', `await screen.getByText('Pay').tap();\n${held}`, [held]],
    ['code that could not be split', `${held}\nconst n = services.audit.note('x');\nawait screen.getByText('Pay').tap();`, []],
    ['a check that calls a tool', "await expect(tools.refund({})).resolves.toBe('refunded');", []],
    ['a check that awaits something else', "await expect(screen.getByRole('status')).toHaveText(await screen.title());", []],
  ])('finds only checks that do nothing but look in %s', (_what, code, checks) => {
    expect(outcomeChecks(statementsOf(code))).toEqual(checks);
  });
});

describe('actsFrom', () => {
  it.each<[string, readonly string[], boolean]>([
    ['an action', ["await screen.getByRole('button', 'Pay').tap();"], true],
    ['typing', ["await screen.keyboard.type('Mug');"], true],
    ['a hover', ["await screen.getByText('Menu').hover();"], true],
    ['a scroll', ["await screen.getByText('Terms').scrollIntoView();"], true],
    ['a search by scrolling', ["await screen.scrollUntilVisible(screen.getByText('Terms'));"], true],
    ['a call of a tool that changes something', ['await tools["refund"]({});'], true],
    ['a call of a tool that only reads', ['await tools.look({});'], false],
    ['a check after an action', ["await screen.getByText('Pay').tap();", "await expect(screen.getByText('tap')).toBeChecked();"], false],
  ])('looks for %s', (_what, codes, found) => {
    const statements = codes.map((code) => ({ code }));
    expect(actsFrom(statements, codes.length - 1, (tool) => tool === 'refund')).toBe(found);
  });
});
