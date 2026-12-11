/**
 * Chromium's DevTools protocol through the chromium-bidi mapper's
 * passthrough (`goog:cdp.getSession`, `goog:cdp.sendCommand`), for the few
 * things WebDriver BiDi has no command for (such as `Browser.getVersion` when
 * attaching over CDP). Firefox has no passthrough: a call there answers
 * `unknown command`, which is `UNSUPPORTED_CAPABILITY` with the caller's
 * reason.
 */

import { unsupported } from './errors.ts';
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
 * Sends one DevTools command to the browser (when `context` is undefined) or
 * to the page of a browsing context and resolves with its result. `why` is
 * the `UNSUPPORTED_CAPABILITY` message where the browser has no DevTools
 * passthrough (Firefox).
 */
export async function cdpSend(
  connection: BidiConnection,
  context: string | undefined,
  method: string,
  params: object,
  why: string,
): Promise<unknown> {
  const session = context === undefined ? undefined : await sessionOf(connection, context, why);
  try {
    const answer = await connection.sendExtension('goog:cdp.sendCommand', { method, params, ...(session === undefined ? {} : { session }) });
    return typeof answer === 'object' && answer !== null && 'result' in answer ? answer.result : undefined;
  } catch (cause) {
    if (noPassthrough(cause)) throw unsupported(why);
    throw cause;
  }
}
