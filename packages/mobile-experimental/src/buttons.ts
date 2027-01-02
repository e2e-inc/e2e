import { TestError } from '@e2e-dev/core/engine';
import type { HardwareButton } from './wire.ts';

const HARDWARE_BUTTONS = Object.keys({
  'volume-up': true,
  'volume-down': true,
  power: true,
} satisfies Record<HardwareButton, true>);

export function requireHardwareButton(button: unknown): asserts button is HardwareButton {
  if (typeof button === 'string' && HARDWARE_BUTTONS.includes(button)) return;
  const shown = typeof button === 'string' ? JSON.stringify(button) : typeof button;
  throw new TestError('INVALID_ARGUMENT', `context.pressButton(${shown}): not a hardware button; press one of ${HARDWARE_BUTTONS.join(', ')}`);
}
