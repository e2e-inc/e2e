import { timerMs } from '@e2e-dev/core/lib/config/validate';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';

export function durationMs(value: string): number {
  const match = /^(\d+)(ms|s|m|h)$/.exec(value);
  if (!match) throw new ConfigurationError('INVALID_CONFIG', `Expected a duration like 500ms, 5s or 10m, got ${JSON.stringify(value)}`);
  const scale = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[match[2]!]!;
  return timerMs(Number(match[1]) * scale, 'fuzz duration')!;
}
