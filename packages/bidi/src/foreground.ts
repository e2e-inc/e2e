/**
 * Which tab is in front of the browser's window while input goes to one.
 * The engine names a tab by its browsing context, and Chromium sends input
 * to that tab wherever it is (measured on the headless shell and on a headed
 * Chrome). Firefox sends a pointer action to the tab in front, whichever
 * context the command names: a tap on a tab behind another one lands in the
 * other one. So on Firefox a tab that is hidden comes to the front before
 * its gesture, and stays there until the gesture ends. This is the browser's
 * front, not the tab the engine shows: a call that names no screen still
 * goes to that one.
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
   * it is.
   */
  hold<T>(tab: Tab, shared: boolean, budget: Budget, gesture: () => Promise<T>): Promise<T> {
    if (!shared) return gesture();
    const work = async (): Promise<T> => {
      // A gesture whose step ended while it waited its turn takes the front from no one.
      budget.check();
      await bringForward(tab);
      return await gesture();
    };
    const run = this.turn.then(work, work);
    this.turn = run.catch(() => undefined);
    return run;
  }
}

/** Brings a tab that is hidden to the front, with its pointer where `Mouse` says it is: the window's pointer was last moved in another tab. */
async function bringForward(tab: Tab): Promise<void> {
  if (!(await hidden(tab))) return;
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
