import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { navigationLabel } from '@e2e-dev/core/lib/internal/urls';
import { staticSecretLedger } from '@e2e-dev/core/lib/run/secrecy';
import { collectModule, test } from '../collect/registry.ts';
import { selectTargets } from '../collect/select.ts';
import { discoverConfig, loadConfigModule, missingConfigError } from '../config/load.ts';
import { resolveConfig } from '../config/resolve-run.ts';
import { preloadBuiltinReportersIfNeeded } from '../report/builtin.ts';
import type { RunnerOutput } from '../run/process-output.ts';
import { run, type RunOutcome } from '../run/runner.ts';
import { allowedUrl } from './explorer.ts';
import { readReplay } from './replay.ts';
import { createFuzzTest } from './run.ts';
import type { FuzzOptions } from './types.ts';

type FuzzInput =
  | { url: string; target: string | undefined; options: Omit<FuzzOptions, 'avoid'> & { avoid?: string[] } }
  | { replay: string };

function avoidance(names: readonly string[] = []) {
  return names.map(value => ({ name: new RegExp(value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'iu') }));
}

async function prepare(input: FuzzInput) {
  if ('replay' in input) {
    const replay = await readReplay(input.replay);
    return { title: replay.title, target: replay.target, ...createFuzzTest(replay.title, { avoid: avoidance(replay.avoid) }, { replay }) };
  }
  const { url, target, options } = input;
  const parsed = URL.parse(url);
  if (parsed === null || !allowedUrl(parsed.href, parsed.origin, undefined)) {
    throw new ConfigurationError('INVALID_APP_URL', 'e2e fuzz needs an HTTP or HTTPS URL without credentials');
  }
  const title = `Fuzz ${navigationLabel(url)}`;
  return { title, target, ...createFuzzTest(title, { ...options, avoid: avoidance(options.avoid) }, { url, avoid: options.avoid }) };
}

export async function runFuzz(input: FuzzInput, runtime: {
  configPath: string | undefined;
  processOutput: RunnerOutput;
  interruptSignal: AbortSignal;
  forceSignal: AbortSignal;
}): Promise<RunOutcome> {
  const { title, target, body, timeout } = await prepare(input);
  const cwd = process.cwd();
  const { configPath, projectRoot } = discoverConfig(cwd, runtime.configPath);
  if (configPath === undefined) throw missingConfigError(cwd);
  runtime.processOutput.leaveStdout();
  const { raw, config } = await runtime.processOutput.whileLoadingConfig(async () => {
    const [loaded] = await Promise.all([loadConfigModule(configPath), preloadBuiltinReportersIfNeeded()]);
    return { raw: loaded, config: resolveConfig(loaded, { projectRoot, configPath }) };
  });
  const selected = selectTargets(config.targets, target === undefined ? undefined : [target]);
  const web = selected.find((candidate) => candidate.platform === 'web');
  if (web === undefined) {
    throw new ConfigurationError('INVALID_CONFIG', target === undefined
      ? 'e2e fuzz needs a configured web target'
      : `e2e fuzz needs a web target, but "${target}" uses platform "${selected[0]!.platform}"`);
  }
  const { tests, ...registration } = await collectModule(
    async () => test(title, { platforms: ['web'], retries: 0, failOnAppError: false, timeout }, body),
    undefined,
    staticSecretLedger(config.allSecrets),
  );
  const { maxDuration: _maxDuration, ...rawConfig } = raw;
  return run({
    ...runtime,
    cwd: projectRoot,
    configPath,
    rawConfig,
    targetIds: [web.name],
    tests: {
      file: 'fuzz',
      registration: { ...registration, tests: tests.map((entry) => ({ ...entry, source: undefined })) },
    },
    catchUncaught: true,
  });
}
