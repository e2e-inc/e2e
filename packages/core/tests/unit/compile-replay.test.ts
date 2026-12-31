import { describe, expect, it } from 'vitest';
import type { RecordableAction } from '../../src/agent/actions.ts';
import { compileAction, compileTool, spellWithParams } from '../../src/agent/compile-replay.ts';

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
  ])('refuses %o, which no line repeats', (action, why) => {
    expect(lineOf(action)).toMatch(/^not recorded: /u);
    expect(lineOf(action)).toContain(why);
  });
});

describe('compileTool', () => {
  it.each([
    ['sendOtp', {}, 'await tools.sendOtp();'],
    ['send-otp', { to: 'Acme 42', 'x-y': [1, null] }, "await tools['send-otp']({ to: params.order['item name'], ['x-y']: [1, null] });"],
    ['set', JSON.parse('{ "__proto__": 1 }') as unknown, "await tools.set({ ['__proto__']: 1 });"],
  ])('calls %s with the input the agent sent', (name, input, code) => {
    expect(compileTool(name, input, spell)).toBe(code);
  });
});
