/**
 * Which tab is in front of the browser's window while input goes to one.
 * The engine names a tab by its browsing context, and Chromium sends input
 * to that tab wherever it is (measured on the headless shell and on a headed
 * Chrome). Firefox sends a pointer action to the tab in front, whichever
 * context the command names: a tap on a tab behind another one lands in the
 * other one. So on Firefox a tab that is hidden comes to the front before
 * its gesture, and the shown tab takes the front back when the gesture
 * ends: a document left hidden paints no frame and runs no animation frame,
 * so a wait for it to settle, and every call that names no screen, would
 * read a page that stands still.
 */

import { Deadline, EngineError, withTimeout } from '@e2e-dev/core/engine';
import { answerWithin, type Budget } from './budget.ts';
import type { Tab } from './tab.ts';

/** The sandbox the visibility read runs in, where the page cannot have replaced `document.visibilityState`. */
const SANDBOX = 'e2e-foreground';
/** How long the shown tab may take to come back to the front once a gesture on another one ended: the step that made the gesture has its outcome by then, so the time is not its own. */
const RESTORE_MS = 1_000;

export class Foreground {
  private turn: Promise<unknown> = Promise.resolve();

  /**
   * Runs `work` once everything that took a turn before it has ended,
   * however it ended. A gesture that moves the front and a call that shows
   * another tab each take one, so neither moves the front under the other.
   * What runs in a turn is bounded: every later turn waits for it.
   */
  inTurn<T>(work: () => Promise<T>): Promise<T> {
    const run = this.turn.then(work, work);
    this.turn = run.catch(() => undefined);
    return run;
  }

  /**
   * Runs a gesture on `tab`. Where another tab can take its input (`shared`:
   * Firefox, with more than one tab open) the gesture takes its turn after
   * the gestures on every other tab, with its tab in front; else it runs as
   * it is. A tab the gesture took the front for gives it back, in the same
   * turn, to the tab `shown` answers once the gesture ended.
   */
  hold<T>(tab: Tab, shared: boolean, budget: Budget, shown: () => Tab | undefined, gesture: () => Promise<T>): Promise<T> {
    if (!shared) return gesture();
    return this.inTurn(async () => {
      // A gesture whose step ended while it waited its turn takes the front from no one.
      budget.check();
      const sendable = (): boolean => !budget.deadline.expired() && !budget.operation.signal.aborted;
      let moved = false;
      const forward = async (): Promise<void> => {
        if (!(await hidden(tab)) || !sendable()) return;
        moved = true;
        await toFront(tab, sendable);
      };
      try {
        await withTimeout(forward(), Math.max(1, budget.deadline.remaining()), () => new EngineError('OPERATION_TIMEOUT', `${budget.label} timed out before its tab came to the front`, { retryable: false }));
        budget.check();
        return await gesture();
      } finally {
        const back = shown();
        if (moved && back !== undefined && back !== tab && !back.closed) {
          const until = new Deadline(RESTORE_MS);
          // The gesture's outcome stands whether or not the browser gives the front back: the next gesture on that tab asks again.
          await answerWithin(toFront(back, () => !until.expired()), until.remaining());
        }
      }
    });
  }
}

/**
 * Puts a tab in front, with its pointer where `Mouse` says it is: the
 * window's pointer was last moved in another tab. The pointer is placed
 * while `sendable` only: once the caller stopped waiting, another tab may
 * be in front, and Firefox would move the pointer there.
 */
async function toFront(tab: Tab, sendable: () => boolean): Promise<void> {
  await tab.connection.send('browsingContext.activate', { context: tab.context });
  if (!sendable()) return;
  const { x, y } = tab.mouse.position;
  await tab.mouse.move(x, y);
}

/** Whether a tab's document is hidden. One that cannot say (a navigation is replacing it) counts as hidden: bringing a tab forward twice changes nothing. */
async function hidden(tab: Tab): Promise<boolean> {
  try {
    const answer = await tab.connection.send('script.evaluate', {
      expression: 'document.visibilityState',
      target: { context: tab.context, sandbox: SANDBOX },
      awaitPromise: false,
      resultOwnership: 'none',
    });
    return !(answer.type === 'success' && answer.result.type === 'string' && answer.result.value === 'visible');
  } catch {
    return true;
  }
}
