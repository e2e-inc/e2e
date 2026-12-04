/** The fixtures a `desktop()` target contributes, as types only. */

import type { WindowContext, WindowScreen } from '@e2e-dev/core';
import type { Desktop } from './desktop.ts';

/** A desktop test's `context`: the app, with every window it has open as a screen. */
export type DesktopContext = WindowContext;

/**
 * What a session on a `desktop()` target holds: the `desktop` fixture, and
 * `context` and `screen` typed with the window members.
 */
export interface DesktopFixtures {
  readonly desktop: Desktop;
  readonly context: DesktopContext;
  /** The app's first window, for the whole test. */
  readonly screen: WindowScreen;
}
