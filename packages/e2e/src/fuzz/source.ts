import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { discoverFiles } from '@e2e-dev/core/lib/internal/globs';
import { realmSlot } from '@e2e-dev/core/lib/internal/realm-slot';
import { staticSecretLedger } from '@e2e-dev/core/lib/run/secrecy';
import { deriveTestIds } from '../collect/collect.ts';
import { collectFile } from '../collect/collect-file.ts';
import { currentAttempt } from '../expect/attempt.ts';
import type { FuzzFixtures, FuzzOptions } from './types.ts';

export interface FuzzSource {
  readonly file: string;
  readonly testId: string;
}

export const registeredOptions = realmSlot<FuzzOptions>('e2e.fuzz.options.v1');

export function execution() {
  const attempt = currentAttempt();
  if (!attempt?.execution || attempt.execution.runtime.target.platform !== 'web') {
    throw new ConfigurationError('UNSUPPORTED_CAPABILITY', 'Fuzz tests need a web target in e2e run or e2e fuzz');
  }
  return { ...attempt.execution, attemptBudget: attempt.budget };
}

export async function originalOptions({ file, testId }: FuzzSource): Promise<FuzzOptions> {
  const { config, runtime } = execution();
  const target = config.targets.find(({ name }) => name === runtime.target.name);
  if (!target || !discoverFiles(config.projectRoot, target.tests).includes(file)) {
    throw new ConfigurationError('REPLAY_STALE', `The web target no longer includes ${file}`);
  }
  const registration = await collectFile(
    path.join(config.projectRoot, file), randomUUID(), staticSecretLedger(config.allSecrets), undefined, config, runtime.engine.signal,
  );
  const index = deriveTestIds(file, registration.tests).indexOf(testId);
  const options = registeredOptions.get(registration.tests[index]?.fn);
  if (!options) throw new ConfigurationError('REPLAY_STALE', `Cannot find the original test.fuzz declaration ${testId}`);
  return options;
}

/** Load the original setup and assertion for a generated regression test without exploring again. */
export async function fuzzHooks(source: FuzzSource) {
  const options = await originalOptions(source);
  return {
    async start(fixtures: FuzzFixtures) {
      if (!options.start) throw new ConfigurationError('REPLAY_STALE', 'The original fuzz setup is missing');
      await options.start(fixtures);
    },
    async custom(fixtures: FuzzFixtures) {
      if (!options.invariants?.custom) throw new ConfigurationError('REPLAY_STALE', 'The original custom invariant is missing');
      await options.invariants.custom(fixtures);
    },
  };
}
