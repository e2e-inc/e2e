import { expect, it } from 'vitest';
import { scopeLines } from '../../src/agent/code-rules.ts';
import type { ExecutorCode } from '../../src/agent/executor.ts';
import { memberOf } from '../../src/agent/step-params.ts';

it('offers locator.waitFor in place of expect when no expect is registered', () => {
  const code: Pick<ExecutorCode, 'members'> = { members: { screen: ['getByRole'], app: [], context: [], services: [], tools: [] } };
  expect(scopeLines(code, new Set()).join('\n')).toContain('call await locator.waitFor()');
});

it('lists screen.keyboard.dismiss() when the target has dismissKeyboard', () => {
  const code: Pick<ExecutorCode, 'members'> = { members: { screen: ['keyboard'], app: [], context: [], services: [], tools: [] } };
  expect(scopeLines(code, new Set(['dismissKeyboard'])).join('\n')).toContain('screen.keyboard.dismiss()');
  expect(scopeLines(code, new Set()).join('\n')).not.toContain('keyboard.dismiss()');
});

it('quotes leading-zero numeric keys so strict-mode code stays valid', () => {
  expect(memberOf('0')).toBe('[0]');
  expect(memberOf('12')).toBe('[12]');
  expect(memberOf('01')).toBe('["01"]');
  expect(memberOf('send-otp')).toBe('["send-otp"]');
});
