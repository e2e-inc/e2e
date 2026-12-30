import path from 'node:path';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { insideProjectRoot } from '@e2e-dev/core/lib/internal/paths';
import { isSecret, isSecretReference } from '@e2e-dev/core/lib/secrets';
import type { Secret } from '@e2e-dev/core/lib/types';
import { describeValue } from '@e2e-dev/core/lib/config/validate';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import type { ServerOptions } from '../types/services.ts';

export const DEFAULT_STARTUP_TIMEOUT_MS = 60_000;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

type CommandEnv = Readonly<Record<string, string | Secret>>;

export type SpawnedCommand = Readonly<Pick<ServerOptions, 'executable' | 'cwd' | 'inheritEnv' | 'startupTimeout' | 'shutdownTimeout' | 'log' | 'reuseExisting'>> & {
  readonly args?: readonly string[] | undefined;
  readonly env?: CommandEnv | undefined;
};

function commandString(value: unknown, label: string, expected = 'a string'): string {
  if (typeof value === 'string') {
    if (value.includes('{port}')) {
      throw new ConfigurationError('INVALID_CONFIG', `${label} uses {port}, which is not a placeholder; build it with a function of { port }, like args: ({ port }) => ['dev', '--port', String(port)]`);
    }
    return value;
  }
  if (isSecret(value)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} must be a string. Pass secrets.get(name) directly in server() env and keep secrets out of command arguments`,
    );
  }
  throw new ConfigurationError('INVALID_CONFIG', `${label} must be ${expected}, got ${describeValue(value)}`);
}

export function commandArgs(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) throw new ConfigurationError('INVALID_CONFIG', `${label} must return an array of strings`);
  return Object.freeze(value.map((arg: unknown, index) => commandString(arg, `${label}[${index}]`)));
}

export function inheritPattern(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new ConfigurationError('INVALID_CONFIG', `${label} must be a string, got ${describeValue(value)}`);
  if (value === '*') {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} cannot be "*": it would pass every variable to the app, model keys included; list the names or prefixes it needs`,
    );
  }
  if (!/^[^*=\s]+\*?$/.test(value)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} must be a variable name or a prefix ending in * (such as "STRIPE_*"), got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

export function envVariables(env: Readonly<Record<string, unknown>>, label: string): CommandEnv {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(env)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]): [string, string | Secret] => {
          if (isSecret(entry)) {
            if (isSecretReference(entry)) return [key, entry];
            throw new ConfigurationError('INVALID_CONFIG', `${label}.${key} needs a secrets.get(name) reference, not a credential password`);
          }
          return [key, commandString(entry, `${label}.${key}`, 'a string or a secrets.get(name) reference')];
        }),
    ),
  );
}

export function checkLog(log: string | undefined, label: string, projectRoot: string): void {
  if (log !== undefined && !insideProjectRoot(projectRoot, path.resolve(projectRoot, log))) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.log must be a file inside the project root, got ${JSON.stringify(log)}`);
  }
}

export function returnedEnv(returned: unknown, label: string): CommandEnv {
  if (!isPlainObject(returned)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label} env must return an object of strings or secrets.get(name) references, like { PORT: '3000' }, got ${typeof returned === 'string' ? 'a string' : describeValue(returned)}`);
  }
  return envVariables(returned, `${label} env`);
}
