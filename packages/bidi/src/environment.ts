/**
 * Facts about the browser and the user agent a handle's page reports, for
 * `EngineSessionHandle.info()`, as `@e2e-dev/web` reports them
 * (`packages/web/src/trace-feed.ts`). Best effort: nothing the test does
 * fails because a page could not answer in time.
 */

import { raceAbort } from '@e2e-dev/core/engine';
import { answerWithin } from './budget.ts';
import type { BidiConnection } from './protocol/connection.ts';

/** How long the page may take to report its user agent before the trace names the browser alone. */
const USER_AGENT_TIMEOUT_MS = 1_000;

/** The browser a handle runs on and, when a page is open, the user agent it reports within a second. Never throws. */
export async function environmentFacts(
  identity: { readonly name: string; readonly version: string } | undefined,
  connection: BidiConnection | undefined,
  context: string | undefined,
  signal: AbortSignal,
): Promise<Readonly<Record<string, string>>> {
  const facts: Record<string, string> = identity === undefined ? {} : { browser: `${identity.name} ${identity.version}` };
  if (connection === undefined || context === undefined || signal.aborted) return facts;
  const asked = connection
    .send('script.evaluate', { expression: 'navigator.userAgent', target: { context }, awaitPromise: false, resultOwnership: 'none' })
    .then((answer) => (answer.type === 'success' && answer.result.type === 'string' ? answer.result.value : undefined));
  const userAgent = await raceAbort(() => answerWithin(asked, USER_AGENT_TIMEOUT_MS), signal, 'user agent').catch(() => undefined);
  return userAgent !== undefined && userAgent !== '' ? { ...facts, 'user agent': userAgent } : facts;
}
