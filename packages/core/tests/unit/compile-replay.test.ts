import { describe, expect, it } from 'vitest';
import type { RecordableAction } from '../../src/agent/actions.ts';
import { compileCheck } from '../../src/agent/compile-checks.ts';
import { compileAction, compileTool, spellWithParams } from '../../src/agent/compile-replay.ts';
import { findLocator, seenProber, seenTarget, type LineQuery, type SeenTarget } from '../../src/agent/locator-code.ts';
import type { RedactedNode } from '../../src/agent/observation.ts';
import type { ReplayCheck } from '../../src/cache/checks.ts';

const spell = spellWithParams([
  { pointer: '/order/item name', value: 'Acme 42' },
  { pointer: '/rows/0', value: 'zofia-9f3a1c' },
  { pointer: '/codes/9007199254740993', value: 'proj-868ed294' },
]);
const viewport = { width: 400, height: 800 };
const field = { code: "screen.getByLabel('Note')" };

function lineOf(action: unknown): string {
  const compiled = compileAction(action as RecordableAction, spell);
  return 'code' in compiled ? compiled.code : `not recorded: ${compiled.why}`;
}

describe('compileAction', () => {
  it.each([
    [{ name: 'tapAt', point: { x: 100, y: 200 }, viewport }, "await screen.tapAt({ x: '25%', y: '25%' });"],
    [{ name: 'swipeAt', from: { point: { x: 200, y: 600 } }, to: { point: { x: 200, y: 100 } }, viewport }, "await screen.swipe({ from: { x: '50%', y: '75%' }, to: { x: '50%', y: '12.5%' } });"],
    [{ name: 'switchTab', tab: 1 }, 'await screen.switchTab(2);'],
    [{ name: 'typeSecret', locator: field, secret: 'admin.password' }, "await screen.getByLabel('Note').fill(secrets['admin.password']);"],
    [{ name: 'type', locator: field, source: { kind: 'param', pointer: '/order/item name' } }, "await screen.getByLabel('Note').fill(params.order['item name']);"],
    [{ name: 'type', locator: field, source: { kind: 'literal', value: 'Hi zofia-9f3a1c, `${x}`' } }, "await screen.getByLabel('Note').fill(`Hi ${params.rows[0]}, \\`\\${x}\\``);"],
    [{ name: 'type', locator: field, source: { kind: 'literal', value: 'zofia-9f3a1c / proj-868ed294' } }, "await screen.getByLabel('Note').fill(`${params.rows[0]} / ${params.codes['9007199254740993']}`);"],
    [{ name: 'upload', locator: field, paths: ['a.png', 'b.png'] }, "await screen.getByLabel('Note').setInputFiles(['a.png', 'b.png']);"],
    [{ name: 'scrollUntil', text: 'Row 512', direction: 'down', screens: 40, durationMs: 4_000, found: { code: "screen.getByTestId('row-512')" } }, "await screen.scrollUntilVisible(screen.getByTestId('row-512'), { timeout: 120000 });"],
    [{ name: 'scrollUntil', text: 'Row 512', direction: 'down', screens: 40, durationMs: 75_000, found: { code: "screen.getByTestId('row-512')" } }, "await screen.scrollUntilVisible(screen.getByTestId('row-512'), { timeout: 150000 });"],
  ])('writes %o as a line of test code', (action, code) => {
    expect(lineOf(action)).toBe(code);
  });

  it.each([
    [{ name: 'upload', locator: field, paths: ['sample:photo.png'] }, 'sample file'],
    [{ name: 'typeText', replace: true, source: { kind: 'literal', value: 'x' } }, 'replaced the value'],
    [{ name: 'hoverAt', point: { x: 1, y: 1 }, viewport }, 'bare point'],
    [{ name: 'tap', locator: { reason: 'two controls match' } }, 'two controls match'],
    [{ name: 'drag', locator: field, destination: {} }, 'not in the accessibility tree'],
    [{ name: 'scrollUntil', text: 'Row 512', direction: 'down', screens: 4, node: {}, locator: { reason: 'two lists match' }, found: field }, 'two lists match'],
  ])('refuses %o, which no line repeats', (action, why) => {
    expect(lineOf(action)).toMatch(/^not recorded: /u);
    expect(lineOf(action)).toContain(why);
  });
});

describe('compileTool', () => {
  it.each([
    ['sendOtp', {}, 'await tools.sendOtp();'],
    ['send-otp', { to: 'Acme 42', 'x-y': [1, null] }, "await tools['send-otp']({ to: params.order['item name'], ['x-y']: [1, null] });"],
    ['send', { to: 'zofia-9f3a1c2@shop.test', cc: 'zofia-9f3a1c@shop.test', say: 'zofia-9f3a1cさん' }, "await tools.send({ to: 'zofia-9f3a1c2@shop.test', cc: `${params.rows[0]}@shop.test`, say: `${params.rows[0]}さん` });"],
    ['set', JSON.parse('{ "__proto__": 1 }') as unknown, "await tools.set({ ['__proto__']: 1 });"],
  ])('calls %s with the input the agent sent', (name, input, code) => {
    expect(compileTool(name, input, spell)).toBe(code);
  });
});

const nodeOf = (id: string, fields: object, children: readonly RedactedNode[] = []): RedactedNode => ({ ref: { id, revision: 'r1' }, ...fields, children }) as unknown as RedactedNode;

function screenOf(root: RedactedNode) {
  const nodes = new Map<string, RedactedNode>();
  const parents = new Map<string, string>();
  const visit = (node: RedactedNode): void => {
    nodes.set(node.ref.id, node);
    for (const child of node.children ?? []) {
      parents.set(child.ref.id, node.ref.id);
      visit(child);
    }
  };
  visit(root);
  return { nodes, parents };
}

describe('findLocator for the only control of its kind', () => {
  it.each([
    ['names the row it is in', { title: 'Acme' }, "screen.getByRole('listitem').filter({ has: screen.getByText('Acme') }).getByRole('button', 'Pay')"],
    ['leaves out a title made for this run', { title: 'Order 48213' }, "screen.getByRole('button', 'Pay')"],
    ['leaves out a title the control says itself', { title: 'Acme', name: 'Pay Acme', testId: 'row-a' }, "screen.getByRole('button', 'Pay Acme')"],
    ['names the test id of a row whose title was made for this run', { title: 'Invoice 12345', testId: 'invoice-A' }, "screen.getByTestId('invoice-A').getByRole('button', 'Pay')"],
    ['leaves out a test id made for this run', { title: 'Invoice 12345', testId: 'invoice-12345' }, "screen.getByRole('button', 'Pay')"],
  ])('%s', async (_what, { title, name = 'Pay', testId }: { title: string; name?: string; testId?: string }, code) => {
    const screen = screenOf(nodeOf('root', { role: 'document' }, [nodeOf('row', { role: 'listitem', testId }, [nodeOf('title', { text: title }), nodeOf('pay', { role: 'button', name })])]));
    expect(await findLocator(seenTarget('pay', screen)!, { spell, redact: (text) => text, probe: seenProber(false), ownRow: 'require' })).toMatchObject({ code });
  });
});

describe('compileCheck', () => {
  it.each<[ReplayCheck, string]>([
    [{ text: 'Paid', check: 'visible' }, "getByText('Paid')).toBeVisible();"],
    [{ role: 'button', name: 'Paid', check: 'count', expected: '1' }, "getByRole('button', 'Paid')).toHaveCount(1);"],
    [{ role: 'status', name: 'Paid', check: 'count', expected: '1' }, "getByRole('status')).toHaveText('Paid');"],
    [{ role: 'status', name: 'Error', check: 'hidden' }, "getByRole('status').filter({ hasText: 'Error' })).toBeHidden();"],
    [{ text: 'Error', check: 'hidden' }, "getByText('Error', { exact: false })).toBeHidden();"],
    [{ text: 'Pa', check: 'hidden' }, "getByText('Pa')).toBeHidden();"],
  ])('keeps the check %o inside the container it names', async (check, code) => {
    const screen = screenOf(nodeOf('root', { role: 'document' }, [
      nodeOf('a', { role: 'group', testId: 'invoice-A' }, [nodeOf('paid', { role: 'status', name: 'Paid', text: 'Paid' }), nodeOf('button', { role: 'button', name: 'Paid' })]),
      nodeOf('log', { text: 'Error log' }),
    ]));
    const locate = (target: SeenTarget, queries: readonly LineQuery[]) => findLocator(target, { queries, spell, redact: (text: string) => text, probe: seenProber(false) });
    expect(await compileCheck({ withinTestId: 'invoice-A', ...check }, screen, locate, spell, true)).toEqual({ code: `await expect(screen.getByTestId('invoice-A').${code}` });
  });

  it('refuses an exact text check on a textless node instead of downgrading to testId visibility', async () => {
    const save = { ref: { id: 'n1', revision: 'r1' }, role: 'button', name: 'Saved', testId: 'save-btn' } as unknown as RedactedNode;
    const twin = { ref: { id: 'n2', revision: 'r1' }, role: 'button', name: 'Saved' } as unknown as RedactedNode;
    const root = { ref: { id: 'r0', revision: 'r1' }, role: 'document', children: [save, twin] } as unknown as RedactedNode;
    const nodes = new Map<string, RedactedNode>([['r0', root], ['n1', save], ['n2', twin]]);
    const parents = new Map<string, string>([['n1', 'r0'], ['n2', 'r0']]);
    const screen = { nodes, parents };
    const compiled = await compileCheck(
      { node: '#n1', check: 'exact', expected: 'Saved' },
      screen,
      (target, queries, onlyQueries) => findLocator(target, { queries, onlyQueries, spell, redact: (text) => text, avoid: () => false, probe: seenProber(false) }),
      spell,
      true,
    );
    expect('why' in compiled).toBe(true);
  });
});
