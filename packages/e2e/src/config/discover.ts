import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { shellArgument } from '../internal/shell.ts';
import { CONFIG_NAMES, JS_CONFIG_NAMES, TS_CONFIG_NAMES } from './names.ts';

export interface DiscoveredConfig {
  readonly configPath: string | undefined;
  readonly projectRoot: string;
}

export function discoverConfig(cwd: string, explicitPath?: string): DiscoveredConfig {
  if (explicitPath !== undefined) {
    const absolute = path.resolve(cwd, explicitPath);
    if (!existsSync(absolute)) throw explicitConfigNotFound(cwd, explicitPath, absolute);
    if (statSync(absolute).isDirectory()) throw explicitConfigIsDirectory(explicitPath, absolute);
    return { configPath: absolute, projectRoot: path.dirname(absolute) };
  }
  let dir = path.resolve(cwd);
  for (;;) {
    const typescript = TS_CONFIG_NAMES.filter((name) => existsSync(path.join(dir, name)));
    const present = typescript.length > 0 ? typescript : JS_CONFIG_NAMES.filter((name) => existsSync(path.join(dir, name)));
    if (present.length > 1) {
      throw new ConfigurationError(
        'CONFIG_AMBIGUOUS',
        `found both ${present.join(' and ')} in ${dir}`,
      );
    }
    const name = present[0];
    if (name !== undefined) {
      return { configPath: path.join(dir, name), projectRoot: dir };
    }
    const isRepoRoot = existsSync(path.join(dir, '.git'));
    const parent = path.dirname(dir);
    if (isRepoRoot || parent === dir) break;
    dir = parent;
  }
  return { configPath: undefined, projectRoot: path.resolve(cwd) };
}

function explicitConfigNotFound(cwd: string, explicitPath: string, absolute: string): ConfigurationError {
  if (path.isAbsolute(explicitPath)) return new ConfigurationError('CONFIG_NOT_FOUND', `config file not found: ${absolute}`);
  const base = path.resolve(cwd);
  return new ConfigurationError(
    'CONFIG_NOT_FOUND',
    `config file not found: ${absolute} (${explicitPath} resolved against the working directory ${base}); pass an absolute path, or a path relative to that directory`,
  );
}

function explicitConfigIsDirectory(explicitPath: string, absolute: string): ConfigurationError {
  const inside = CONFIG_NAMES.find((name) => statSync(path.join(absolute, name), { throwIfNoEntry: false })?.isFile() === true);
  const remedy =
    inside === undefined
      ? `it holds no ${CONFIG_NAMES.slice(0, -1).join(', ')}, or ${CONFIG_NAMES.at(-1)}; pass the config file's path`
      : `pass the config file: --config ${shellArgument(path.join(explicitPath, inside))}`;
  return new ConfigurationError('CONFIG_NOT_FOUND', `config path is a directory, not a config file: ${absolute}; ${remedy}`);
}
