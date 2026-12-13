/** What a screen shares of the app lifecycle, apart from the fixtures that build it. */

import { FIRST_SCREEN } from '../engine/contract.ts';
import type { LocatorEngine } from '../locator/engine.ts';
import type { AppScreenshotOptions, Screen, ScreenLifecycleMember } from '../types.ts';
import { ConfigurationError } from '../internal/errors.ts';
import type { AppLifecycle } from './app.ts';
import type { StepRecorder } from './steps.ts';

/** What a whole screen does over `lifecycle`: screenshots, recordings, and navigation, each a `screen.<member>` step. */
export function screenLifecycle(build: () => AppLifecycle): Pick<Screen, ScreenLifecycleMember> {
  // Built on the first call: a screen nothing captures or navigates on never reads the session's lifecycle inputs.
  const lifecycle = lazily(build);
  return {
    screenshot: (labelOrOptions?: string | AppScreenshotOptions, options?: AppScreenshotOptions) => lifecycle().screenshot('screen.screenshot', labelOrOptions, options),
    startRecording: (options) => lifecycle().startRecording('screen.startRecording', options),
    stopRecording: () => lifecycle().stopRecording('screen.stopRecording'),
    navigate: (url, options) => lifecycle().navigate(url, options),
    back: (options) => lifecycle().back('screen.back', options),
  };
}

/** The navigation members an engine may refuse to tests by setting them to `null` in its screen members. */
type RefusableMember = 'navigate' | 'back';

const refusedBrand = Symbol('refused screen member');

/**
 * `members` with each navigation member set to `null` replaced by a
 * `screen.<name>` step that fails with `UNSUPPORTED_CAPABILITY`: the engine
 * keeps the hook for the agent and refuses the call to tests.
 */
export function refuseNullMembers(members: object, steps: StepRecorder): object {
  const names = (['navigate', 'back'] as const).filter((name) => Object.getOwnPropertyDescriptor(members, name)?.value === null);
  if (names.length === 0) return members;
  // Replace descriptors before copying, since a frozen extension's members cannot be redefined.
  const descriptors = Object.getOwnPropertyDescriptors(members);
  for (const name of names) {
    const api = `screen.${name}`;
    const refusal = () =>
      steps.run('app', api, '', async () => {
        throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api}() is unavailable on this target`);
      });
    descriptors[name] = { value: Object.assign(refusal, { [refusedBrand]: true }), enumerable: true, configurable: true, writable: true };
  }
  return Object.create(Object.getPrototypeOf(members) as object | null, descriptors) as object;
}

/** Whether `screen`'s engine refuses `name` to tests, so a test line calling it would never pass. */
export function refusesMember(screen: object, name: RefusableMember): boolean {
  const member: unknown = Reflect.get(screen, name);
  return typeof member === 'function' && refusedBrand in member;
}

/** `engine` with every operation naming the first screen, where the engine addresses screens; else `engine` itself. */
export function pinnedEngine(engine: LocatorEngine): LocatorEngine {
  return engine.session.windows.addressable ? engine.onScreen(FIRST_SCREEN) : engine;
}

/** Builds a value on first read and keeps it. */
export function lazily<T>(build: () => T): () => T {
  let built: { value: T } | undefined;
  return () => (built ??= { value: build() }).value;
}
