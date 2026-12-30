import { describe, expect, it } from 'vitest';
import { TurnScope, type CodeScope } from '../../src/agent/code-source.ts';
import { actsFrom, statementsOf } from '../../src/agent/code-statements.ts';

const piecesOf = (code: string): string[] => statementsOf(code).map((statement) => statement.code.trim());

describe('statementsOf', () => {
  it.each<[string, readonly string[]]>([
    ['two on one line', ["const a = 1;", 'await screen.see(a);']],
    ['lines without semicolons', ['const a = 1', 'await screen.see(a)']],
    ['a block and what follows it', ['if (screen) { await screen.see(1); } else { await screen.see(2); }', 'await screen.see(3);']],
    ['a comment with the line under it', ['await screen.see(1);', '// then\nawait screen.see(2);']],
    ['a try, a loop, and a do loop', ['try { await screen.see(1); } catch { await screen.see(2); } finally { await screen.see(3); }', 'for (const n of [4, 5]) await screen.see(n);', 'do { await screen.see(6); } while (false);']],
  ])('splits %s', (_what, pieces) => {
    expect(piecesOf(pieces.join('\n'))).toEqual(pieces);
  });

  it.each([
    ['a chain over several lines', 'await screen\n  .see(1);'],
    ['a call that starts the next line', 'const a = () => screen.see\n(await screen.see(1));'],
    ['an operator that starts the next line', 'await screen.see(1\n) \n+ 2;'],
    ['a function used before its line', 'await twice(1);\nfunction twice(n) { return screen.see(n * 2); }'],
    ['a variable that a function above its line reads', 'const read = () => screen.see(late);\nconst late = 1;'],
    ['a var declared again', 'var v = 1;\nconst read = () => v;\nvar v = 2;'],
    ['an early return and all lines after it', "if (await screen.see(1)) return;\nawait screen.see(2);\nawait screen.see(3);"],
  ])('keeps %s together', (_what, code) => {
    expect(piecesOf(code)).toEqual([code]);
  });

  it('runs the same line by line as whole, and knows the line of each', async () => {
    const code = `const seen = [];
const add = (value) => { seen.push(value); return total(); };

const { a, b = 2 } = { a: 1 }; let n = a + b;
n += add(n);
function total() { return seen.length; }
await screen.see([seen, n]);`;
    const run = async (pieces: readonly string[]): Promise<unknown[]> => {
      const seen: unknown[] = [];
      const step = new TurnScope();
      for (const piece of pieces) {
        const turn = step.compile(piece, () => undefined);
        await turn.run({ screen: { see: async (value: unknown) => seen.push(value) } } as unknown as CodeScope);
        turn.keep();
      }
      return seen;
    };
    const statements = statementsOf(code);
    expect(statements.map(({ line }) => line)).toEqual([1, 1, 6]);
    expect(await run(statements.map((statement) => statement.code))).toEqual(await run([code]));
  });
});

describe('actsFrom', () => {
  it.each<[string, readonly string[], boolean]>([
    ['an action', ["await screen.getByRole('button', 'Pay').tap();"], true],
    ['typing', ["await screen.keyboard.type('Mug');"], true],
    ['a hover', ["await screen.getByText('Menu').hover();"], true],
    ['a scroll', ["await screen.getByText('Terms').scrollIntoView();"], true],
    ['a call of a function above that acts', ["const press = (name) => screen.getByText(name).tap();", "await press('Pay');"], true],
    ['a call of a tool that changes something', ['await tools["refund"]({});'], true],
    ['a call of a tool that only reads', ['await tools.look({});'], false],
    ['a check that reads what an action returned', ["const paid = await screen.getByText('Pay').tap();", "await expect(screen.getByText('tap')).toBeChecked(paid);"], false],
  ])('looks for %s', (_what, codes, found) => {
    const statements = codes.map((code) => ({ code, line: 1 }));
    expect(actsFrom(statements, codes.length - 1, (tool) => tool === 'refund')).toBe(found);
  });
});
