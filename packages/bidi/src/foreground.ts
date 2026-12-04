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

import type { Budget } from './budget.ts';
import type { Tab } from './tab.ts';

/** The sandbox the visibility read runs in, where the page cannot have replaced `document.visibilityState`. */
const SANDBOX = 'e2e-foreground';

export class Foreground {
  private turn: Promise<unknown> = Promise.resolve();

  /**
   * Runs a gesture on `tab`. Where another tab can take its input (`shared`:
   * Firefox, with more than one tab open) the gesture takes its turn after
   * the gestures on every other tab, with its tab in front; else it runs as
   * it is. A tab the gesture took the front for gives it back, in the same
   * turn, to the tab `shown` answers once the gesture ended.
   */
  hold<T>(tab: Tab, shared: boolean, budget: Budget, shown: () => Tab | undefined, gesture: () => Promise<T>): Promise<T> {
    if (!shared) return gesture();
    const work = async (): Promise<T> => {
      // A gesture whose step ended while it waited its turn takes the front from no one.
      budget.check();
      const moved = await bringForward(tab);
      try {
        return await gesture();
      } finally {
        const back = shown();
        // The gesture's outcome stands whether or not the browser gives the front back: the next gesture on that tab asks again.
        if (moved && back !== undefined && back !== tab && !back.closed) await toFront(back).catch(() => undefined);
      }
    };
    const run = this.turn.then(work, work);
    this.turn = run.catch(() => undefined);
    return run;
  }
}

/** Brings a tab that is hidden to the front, and says whether it did. */
async function bringForward(tab: Tab): Promise<boolean> {
  if (!(await hidden(tab))) return false;
  await toFront(tab);
  return true;
}

/** Puts a tab in front, with its pointer where `Mouse` says it is: the window's pointer was last moved in another tab. */
async function toFront(tab: Tab): Promise<void> {
  await tab.connection.send('browsingContext.activate', { context: tab.context });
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
