/**
 * Chromium's DevTools protocol through the chromium-bidi mapper's
 * passthrough (`goog:cdp.getSession`, `goog:cdp.sendCommand`), for the few
 * things WebDriver BiDi has no command for: a key with no WebDriver key code,
 * and a key that runs a macOS editing command (`html-drag.ts` holds one
 * session for a whole drag and does not come through here). Firefox
 * has no passthrough: a call there answers `unknown command`, which is
 * `UNSUPPORTED_CAPABILITY` with the caller's reason.
 */

import { unsupported } from './errors.ts';
import { checkInputWindow, holdInput } from './input-window.ts';
import { BidiError, type BidiConnection } from './protocol/connection.ts';

/** Whether a failure says the remote end has no such command: Firefox, which has no DevTools passthrough. */
function noPassthrough(cause: unknown): boolean {
  return cause instanceof BidiError && cause.error === 'unknown command';
}

/**
 * The DevTools session of a browsing context's page, asked each time: a page
 * that navigates to another site can move to another session.
 * `UNSUPPORTED_CAPABILITY` with `why` where the browser has none.
 */
async function sessionOf(connection: BidiConnection, context: string, why: string): Promise<string | undefined> {
  try {
    const answer = await connection.sendExtension('goog:cdp.getSession', { context });
    return typeof answer === 'object' && answer !== null && 'session' in answer && typeof answer.session === 'string' ? answer.session : undefined;
  } catch (cause) {
    if (noPassthrough(cause)) throw unsupported(why);
    throw cause;
  }
}

/**
 * Sends one DevTools command to the page of a browsing context and resolves
 * with its result. `why` is the `UNSUPPORTED_CAPABILITY` message where the
 * browser has no DevTools passthrough (Firefox). With `guard` (the default),
 * rechecks the active input window after `getSession` so a timed-out or
 * cancelled call never dispatches late input, and holds the input as not yet
 * sent while `getSession` is pending; pass `false` for release cleanup of
 * input that already went down.
 */
export async function cdpSend(
  connection: BidiConnection,
  context: string,
  method: string,
  params: object,
  why: string,
  guard = true,
): Promise<unknown> {
  const sending = guard ? holdInput() : () => undefined;
  if (guard) checkInputWindow();
  const session = await sessionOf(connection, context, why);
  if (guard) checkInputWindow();
  sending();
  try {
    const answer = await connection.sendExtension('goog:cdp.sendCommand', { method, params, ...(session === undefined ? {} : { session }) });
    return typeof answer === 'object' && answer !== null && 'result' in answer ? answer.result : undefined;
  } catch (cause) {
    if (noPassthrough(cause)) throw unsupported(why);
    throw cause;
  }
}
