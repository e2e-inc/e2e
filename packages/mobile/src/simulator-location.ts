import { EngineError } from '@e2e-dev/core/engine';
import { defaultStateCommandRunner, type StateCommandRunner } from './state/runner.ts';

export async function clearSimulatedLocation(udid: string, set: string | undefined, signal: AbortSignal, runner: StateCommandRunner = defaultStateCommandRunner): Promise<void> {
  const args = ['simctl', ...(set === undefined ? [] : ['--set', set]), 'location', udid, 'clear'];
  const { exitCode, stderr } = await runner.execText('xcrun', args, { env: process.env, signal });
  if (exitCode === 0) return;
  const detail = stderr.trim();
  throw new EngineError('ENGINE_FAILURE', `context.clearLocation could not stop the simulated location on simulator ${udid}${detail === '' ? '' : `: ${detail}`}`, { retryable: false });
}
