import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { discoverConfig } from '../config/discover.ts';
import { sessionHints, type SessionGateway } from '../session-tools/surface.ts';

export function refuseEngineWithConfig(cwd: string, configPath: string | undefined, gateway: SessionGateway = 'mcp'): void {
  const found = discoverConfig(cwd, configPath).configPath;
  if (found === undefined) return;
  const hints = sessionHints(gateway);
  throw new ConfigurationError('INVALID_ARGUMENT', `${hints.openName}: ${hints.engineWithConfig(found)}`);
}
