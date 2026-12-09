/** The screen's lock state, read through agent-device's `lock-screen status`. */

import { normalizeAgentDeviceError } from 'agent-device';
import { EngineError } from '@e2e-dev/core/engine';
import type { AgentDeviceClient } from './options.ts';
import type { DeviceSelection } from './bindings.ts';
import { message } from './errors.ts';

/** The first agent-device whose daemon answers `lock-screen status`. */
const STATUS_SINCE = '0.21.47';

/**
 * Whether the selected device shows its lock screen, as it reports it: the
 * keyguard in `dumpsys window` on Android, SpringBoard's lock state on an
 * iOS simulator. These are the states `lock-screen lock` and `unlock` wait
 * for, and the read changes nothing.
 *
 * A daemon older than agent-device 0.21.47 (one a device provider pinned)
 * takes only `lock` and `unlock`, and refuses `status` with `INVALID_ARGS`.
 * The engine always sends a valid action, so that refusal means the backend
 * cannot read the state: `UNSUPPORTED_CAPABILITY`, not a test error. A state
 * other than the two agent-device names is never read as unlocked.
 */
export async function readLocked(client: AgentDeviceClient, selection: DeviceSelection): Promise<boolean> {
  let state: unknown;
  try {
    ({ state } = await client.command.lockScreen({ ...selection, action: 'status' }));
  } catch (cause) {
    if (normalizeAgentDeviceError(cause).code !== 'INVALID_ARGS') throw cause;
    throw new EngineError(
      'UNSUPPORTED_CAPABILITY',
      `device.isLocked failed: the agent-device daemon cannot read the lock state; lock-screen status needs agent-device ${STATUS_SINCE} or newer: ${message(cause)}`,
      { retryable: false, cause },
    );
  }
  if (state === 'locked') return true;
  if (state === 'unlocked') return false;
  throw new EngineError('ENGINE_FAILURE', `device.isLocked failed: agent-device reported the lock state as ${JSON.stringify(state)}, not locked or unlocked`, { retryable: false });
}
