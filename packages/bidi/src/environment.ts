/**
 * The user agent an attempt's page reports, for the trace's environment line
 * (`EngineAttemptContext.environment`), as the web engine tells it after the
 * attempt's first navigation. Best effort: nothing the test does waits on it
 * or fails because of it.
 */

import type { EngineAttemptContext } from '@e2e-dev/core/engine';
import { answerWithin } from './budget.ts';
import type { BidiConnection } from './protocol/connection.ts';

/** How long the page may take to report its user agent before the trace names the browser alone. */
const USER_AGENT_TIMEOUT_MS = 1_000;

/** Asks the page in `context` for `navigator.userAgent` and hands it to the attempt's environment sink, within a second. */
export function tellUserAgent(connection: BidiConnection, context: string, sink: EngineAttemptContext['environment']): void {
  const asked = connection
    .send('script.evaluate', { expression: 'navigator.userAgent', target: { context }, awaitPromise: false, resultOwnership: 'none' })
    .then((answer) => (answer.type === 'success' && answer.result.type === 'string' ? answer.result.value : undefined));
  void answerWithin(asked, USER_AGENT_TIMEOUT_MS).then((userAgent) => {
    if (userAgent === undefined || userAgent === '') return;
    try {
      sink({ 'user agent': userAgent });
    } catch {
      // The harness's sink never fails the attempt.
    }
  });
}
