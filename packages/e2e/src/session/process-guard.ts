import { setTimeout as delay } from 'node:timers/promises';
import { isAbandonedRejection } from '@e2e-dev/core/lib/internal/abandoned';
import { errorMessage } from '@e2e-dev/core/lib/internal/errors';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { onConfigLoaded } from '../config/loaded-listeners.ts';
import { onBun } from '../internal/runtime.ts';
import { killManagedProcessGroups } from '../run/managed-process.ts';
import { warnOfNodeDebug } from '../run/node-debug.ts';
import { claimStrayRejection } from '../run/standalone-strays.ts';
import { claimRunCodeStray } from '../session-tools/code-strays.ts';
import type { Telemetry } from '../telemetry/telemetry.ts';
import type { SessionOutput } from './output.ts';

const EXIT_CONFIG_READ_MS = 2_000;

export interface SessionProcessGuard {
  readonly crashed: () => boolean;
  readonly loadedConfigs: ReadonlySet<string>;
  readonly dispose: () => void;
}

export function guardSessionProcess(options: {
  readonly output: Pick<SessionOutput, 'log' | 'report'>;
  readonly prefix: string;
  readonly maxSessions?: number | undefined;
  readonly onStop: (reason: string) => void;
}): SessionProcessGuard {
  const { output, prefix, onStop } = options;
  warnOfNodeDebug();

  let signalled = false;
  let didCrash = false;
  const warn = (message: string): void => output.log(`${prefix}: [warning] ${processSecrets.redact(message)}`);
  const onSignal = (signal: NodeJS.Signals): void => {
    if (!signalled) {
      signalled = true;
      onStop('signal received');
      return;
    }
    if (signal === 'SIGHUP') return;
    killManagedProcessGroups();
    process.exit(130);
  };
  const onUncaught = (cause: unknown): void => {
    if (claimRunCodeStray(cause, warn)) return;
    didCrash = true;
    const text = cause instanceof Error ? (cause.stack ?? errorMessage(cause)) : errorMessage(cause);
    output.report(`${prefix}: [error] uncaught: ${text}`);
    onStop('uncaught error');
  };
  const onRejection = (cause: unknown): void => {
    if (isAbandonedRejection(cause)) return;
    if (claimRunCodeStray(cause, warn)) return;
    if (claimStrayRejection(cause, warn)) return;
    onUncaught(cause);
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);
  process.on('unhandledRejection', onRejection);
  process.on('uncaughtException', onUncaught);

  const loadedConfigs = new Set<string>();
  const stopRecordingConfigs = onConfigLoaded((_config, configPath) => void loadedConfigs.add(configPath));

  if (onBun && (options.maxSessions ?? 1) > 1) {
    output.log(`${prefix}: --max-sessions ${options.maxSessions} ignored: on Bun, one session is open at a time`);
  }

  return {
    crashed: () => didCrash,
    loadedConfigs,
    dispose: () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      process.off('SIGHUP', onSignal);
      process.off('unhandledRejection', onRejection);
      process.off('uncaughtException', onUncaught);
      stopRecordingConfigs();
    },
  };
}

export async function readProjectTelemetry(
  project: { readonly cwd: string; readonly config: string | undefined; readonly loaded: ReadonlySet<string> },
  telemetry: Telemetry,
): Promise<boolean> {
  if (!telemetry.enabled) return false;
  const read = (async () => {
    const [{ discoverConfig }, { loadProjectConfig }] = await Promise.all([
      import('../config/load.ts'),
      import('./config.ts'),
    ]);
    const { configPath } = discoverConfig(project.cwd, project.config);
    if (configPath === undefined || project.loaded.has(configPath)) return;
    const config = await loadProjectConfig(configPath, process.env, 'session-exit');
    telemetry.applyConfig(config);
  })();
  return Promise.race([read.then(() => telemetry.enabled, () => false), delay(EXIT_CONFIG_READ_MS, false, { ref: false })]);
}
