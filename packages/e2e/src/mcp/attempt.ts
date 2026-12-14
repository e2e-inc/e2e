/**
 * The runner's standalone worker for `e2e mcp`: a one-shot live session with
 * artifacts under `results/mcp/`, which may run one collected test
 * (`open_session {test}`).
 */

import { createAgentCacheContext } from '@e2e-dev/core/lib/cache/context';
import { storedRecordingsFor } from '@e2e-dev/core/lib/cache/rekeyed';
import type { SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { WrittenScreenshots } from '@e2e-dev/core/lib/run/screenshots';
import { targetIdentity } from '@e2e-dev/core/lib/run/sessions';
import { openOwnedSession, type OwnedSession, type StandaloneHostOptions } from '@e2e-dev/core/lib/run/standalone';
import type { ResolvedConfig, ResolvedTarget } from '../config/project.ts';
import { createFixtures, testScreenshots } from '../run/fixtures.ts';
import type { AutomationSession, StandaloneSessionOptions } from '@e2e-dev/core/lib/run/automation-session';
import { holdSecretRegistry } from '@e2e-dev/core/lib/secrets';
import { createStandaloneTestRun, type StandaloneTest, type StandaloneTestRun } from '../run/standalone-test.ts';

export interface StandaloneAttemptOptions extends StandaloneHostOptions, StandaloneSessionOptions {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  /**
   * The collected test the attempt runs (`open_session {test}`): the attempt
   * takes its identity, agent context, and replay cache, and exposes the run
   * as `test`.
   */
  readonly test?: StandaloneTest | undefined;
}

/** MCP's attempt, with the test it runs when its options named one. */
export interface OneShotAttempt extends AutomationSession {
  readonly test: StandaloneTestRun | undefined;
}

/**
 * MCP's one attempt on a worker of its own, closed together. The teardown of a
 * test the attempt ran drives the app, so it runs before the worker's close
 * cancels the attempt's operations.
 */
export async function openStandaloneAttempt(options: StandaloneAttemptOptions): Promise<OneShotAttempt> {
  const { config, target, test } = options;
  const releaseRegistry = holdSecretRegistry(config);
  let single: OwnedSession;
  try {
    single = await openOwnedSession(options, options, {
      identity: (attemptId) => ({
        testId: test?.pair.test.id ?? `session:${target.name}`,
        segments: ['mcp', `${target.name}-${attemptId}`],
      }),
    });
  } catch (cause) {
    releaseRegistry();
    throw cause;
  }
  try {
    const { attempt } = single;
    let testRun: StandaloneTestRun | undefined;
    if (test !== undefined) {
      // The test's fixtures have a budget of their own, so a body its timeout
      // cut short cannot drive the session the agent uses afterwards. Its
      // agent steps replay and record as on a run's first attempt, and its
      // screenshots count as written by a run of their own: a baseline one
      // session wrote is compared against in the next, as the next run would.
      // Its agent steps read the test's title, as they do in a run.
      const testBudget = new AttemptBudget(attempt.signal, new Deadline(test.pair.options.timeout));
      const cache = createAgentCacheContext({
        cache: config.cache, projectRoot: config.projectRoot, projectId: config.projectId, testId: test.pair.test.id,
        target: targetIdentity(target), attemptIndex: 0, recordings: storedRecordingsFor(config.cache),
      });
      const { fixtures } = createFixtures({
        ...attempt.environment,
        contextOwner: { kind: 'none' },
        attempt: { ...attempt.environment.attempt, titlePath: test.pair.test.titlePath },
        budget: testBudget,
        agentContext: test.pair.options.agentContext,
        ...(cache === undefined ? {} : { cache }),
        screenshots: testScreenshots(config, test.pair, new WrittenScreenshots(attempt.artifactsDir), attempt.artifacts.sink),
      });
      testRun = createStandaloneTestRun({
        config, target, settle: attempt.settle, services: attempt.client.services, runId: attempt.runId, attemptId: attempt.attemptId,
        session: attempt.session, steps: attempt.steps, budget: testBudget, fixtures,
        artifacts: attempt.artifacts.sink, cache, signal: attempt.signal, redact: attempt.redact,
      }, test);
    }
    let closing: Promise<readonly SerializedError[]> | undefined;
    const close = (): Promise<readonly SerializedError[]> => {
      closing ??= (async () => {
        try {
          const torn = (await testRun?.teardown()) ?? [];
          return [...torn, ...await single.close()];
        } finally {
          releaseRegistry();
        }
      })();
      return closing;
    };
    return { ...attempt, test: testRun, close };
  } catch (cause) {
    try {
      await single.close();
    } finally {
      releaseRegistry();
    }
    throw cause;
  }
}
