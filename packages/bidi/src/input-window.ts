/**
 * Whether an input may still go out: the window `Budget.send` opens around
 * one input, which closes once that input's operation ends. A page library
 * call that first waits for the library's install checks it before it sends
 * the call itself, so an action whose step timed out during the install
 * never reaches the page after its caller stopped waiting.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

const windows = new AsyncLocalStorage<() => boolean>();

/** Runs `work` with every input it sends held to `open`. */
export function withInputWindow<T>(open: () => boolean, work: () => T): T {
  return windows.run(open, work);
}

/** True when the current async context sends for an input whose operation has ended; false outside any input. */
export function inputWindowClosed(): boolean {
  const open = windows.getStore();
  return open !== undefined && !open();
}
