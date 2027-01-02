import { ConfigurationError } from '@e2e-dev/core/engine';
import type { BrowserName } from './browser-connection.ts';

type Env = Readonly<Record<string, string | undefined>>;

export function usesE2eChromium(name: BrowserName, env: Env): boolean {
  if (name !== 'chromium') return false;
  const configured = env['E2E_CHROMIUM'];
  if (!configured) return false;
  if (configured !== 'e2e') throw new ConfigurationError('INVALID_CONFIG', `E2E_CHROMIUM must be "e2e" or unset, got ${JSON.stringify(configured)}`);
  return true;
}

interface InstallCommandOptions {
  readonly runner?: string;
  readonly withDeps?: boolean;
}

export function quotedInstallCommand(names: readonly BrowserName[], env: Env, { runner = 'npx @e2e-dev/web', withDeps = false }: InstallCommandOptions = {}): string {
  const command = `${runner} install ${names.join(' ')}${withDeps ? ' --with-deps' : ''}`;
  if (!names.some((name) => usesE2eChromium(name, env))) return `"${command}"`;
  return process.platform === 'win32' ? `"${command}" with E2E_CHROMIUM=e2e set` : `"E2E_CHROMIUM=e2e ${command}"`;
}
