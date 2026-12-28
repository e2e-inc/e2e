import { EngineError, type Engine } from '@e2e-dev/core/engine';
import { rawSession, type DeviceSession } from './device.ts';
import { runtimeOf } from './engine.ts';
import type { NativeMobileSurface } from './surface.ts';
import type { MobileRuntime } from './worker.ts';

function requireRuntime(engine: Engine): MobileRuntime {
  const runtime = runtimeOf(engine);
  if (runtime === undefined) {
    throw new EngineError('INVALID_STATE', 'unstable_deviceSession() of @e2e-dev/mobile-experimental needs the engines its own mobile() returns; import mobile() from @e2e-dev/mobile-experimental and unstable_deviceSession() from @e2e-dev/mobile-experimental/tools', {
      retryable: false,
    });
  }
  return runtime;
}

function runningSurface(runtimes: readonly MobileRuntime[]): NativeMobileSurface {
  const running = [...new Set(runtimes.flatMap((runtime) => [...runtime.open]))];
  const [surface] = running;
  if (surface === undefined || running.length > 1) {
    throw new EngineError(
      'INVALID_STATE',
      running.length === 0
        ? 'no mobile test is running; unstable_deviceSession() works inside a test only'
        : 'several mobile devices are open in one worker; unstable_deviceSession() cannot pick a device',
      { retryable: false },
    );
  }
  return surface;
}

/**
 * The open handle's raw driver session, for a custom tool that needs
 * capabilities e2e does not wrap yet: the object a test reads from `context.unstable_raw`,
 * with the open driver of its device. Pass every
 * device engine the config declares. With no handle open it throws
 * `INVALID_STATE`. Local only: it finds the device through the engine object
 * in this process, so an engine wrapped in `remote()` from `@e2e-dev/remote`
 * throws `INVALID_STATE`. Driver calls are not steps, and like `unstable_raw`
 * this can change in any release.
 */
export function unstable_deviceSession(...engines: readonly [Engine, ...Engine[]]): DeviceSession {
  return rawSession(runningSurface(engines.map(requireRuntime)));
}
