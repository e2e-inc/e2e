/**
 * The desktop members on `context`: what a test asks of the desktop itself rather than of
 * a control on screen. Each call is recorded as a `context.<method>` step
 * bounded by the action timeout.
 */

import { ConfigurationError, type EngineStepFactory, type RevocableHandle } from '@e2e-dev/core/engine';
import type { DesktopSurface } from './surface.ts';

/**
 * What a desktop target adds to `context`, flat: the keyboard and quitting
 * the app. Its windows are screens: `context.screens()` and
 * `context.waitForScreen()`.
 */
export interface DesktopMembers {
  /** The keyboard, for whatever has focus in the active window. */
  readonly keyboard: {
    /**
     * Presses one key, or a combo such as `ControlOrMeta+2`: for an app with
     * no control that takes keyboard focus. Without `physicalInput` the active
     * window must be the app's key window.
     */
    press(key: string): Promise<void>;
    /** Types text into the focused field, key by key. */
    type(text: string): Promise<void>;
  };
  /**
   * Ends the app at once, with the processes it started, as the end of every test does: its quit handlers do not run.
   * An app that the app opened through LaunchServices (`NSWorkspace`, `open`) keeps running, and so does a process it
   * started as another user (`sudo`).
   * `app.open()` launches it again.
   */
  closeApp(): Promise<void>;
}

/** What `context.metadata` reads on a desktop target. */
export interface DesktopMetadata {
  /** The version of the package the native driver came from. */
  readonly driverVersion: string;
}

/**
 * What a desktop handle adds over a context: its flat members and its
 * metadata, each call recorded as a step through `step`. Each call reads
 * the handle's surface through `held`, so one made after the context
 * closed fails with `INVALID_STATE`.
 */
export function createDesktop(held: Pick<RevocableHandle<DesktopSurface>, 'value'>, step: EngineStepFactory): { readonly members: DesktopMembers; readonly metadata: DesktopMetadata } {
  const metadata: DesktopMetadata = {
    get driverVersion() {
      return held.value.driverVersion;
    },
  };
  const members: DesktopMembers = {
    keyboard: {
      press: step({ name: 'context.keyboard.press', label: (key: string) => key }, async (call, key: string) => {
        await held.value.pressKey(key, call);
      }),
      type: step({ name: 'context.keyboard.type', label: (text: string) => (typeof text === 'string' ? `${text.length} chars` : '') }, async (call, text: string) => {
        if (typeof text !== 'string') throw new ConfigurationError('INVALID_ARGUMENT', 'context.keyboard.type() takes the text to type');
        await held.value.typeText(text, { replace: false }, call);
      }),
    },
    closeApp: step({ name: 'context.closeApp' }, async (call) => {
      await held.value.closeApp(call.signal, call.timeoutMs);
    }),
  };
  return { members, metadata };
}
