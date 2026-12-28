import { isE2EError, TestError } from '../internal/errors.ts';
import { FIRST_SCREEN } from './contract.ts';

const CLOSED_FIRST_SCREEN_BRAND = Symbol.for('e2e.closedFirstScreen.v1');

/**
 * Creates the `ACTION_FAILED` error an engine throws before dispatch when
 * `screen` has closed while another screen remains open. When `screen` is
 * `FIRST_SCREEN`, marks the error so interactive `run_code` can safely fall
 * back to the active open screen.
 */
export function closedScreenError(screen: string): TestError {
  const error = new TestError(
    'ACTION_FAILED',
    `${screen === FIRST_SCREEN ? 'the first screen, the one `screen` stays on,' : 'the screen'} has closed; context.screens() lists the open ones`,
  );
  if (screen === FIRST_SCREEN) {
    Object.defineProperty(error, CLOSED_FIRST_SCREEN_BRAND, { value: true });
  }
  return error;
}

export function isClosedFirstScreenError(cause: unknown): boolean {
  return (
    typeof cause === 'object' &&
    cause !== null &&
    Reflect.get(cause, CLOSED_FIRST_SCREEN_BRAND) === true &&
    isE2EError(cause) &&
    cause.code === 'ACTION_FAILED'
  );
}
