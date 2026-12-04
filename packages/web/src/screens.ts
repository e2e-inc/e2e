/**
 * The engine's `screens` capability and what it adds to each screen
 * (`Engine.members.screen`): the attempt's tabs, each addressable on its own.
 * A call that names a tab reads or acts on it in the background; `activate`
 * alone shows it.
 */

import type { Page } from 'playwright-core';
import { Deadline, type EngineFixtureContext, type EngineScreen, type EngineScreens, type FixtureOperation, type OperationContext } from '@e2e-dev/core/engine';
import type { AttemptSession, AttemptTab } from './attempt-session.ts';
import { createPageMembers } from './page-members.ts';
import { isNavigationRace, isPwTimeout } from './support.ts';
import type { PlaywrightSurface } from './surface.ts';
import type { WebScreen } from './fixtures.ts';

/** What `members.screen` adds to a core screen. */
export type WebScreenMembers = Pick<WebScreen, 'url' | 'goto' | 'locator' | 'evaluate'>;

/**
 * The document title of a tab. A read that loses its document to a
 * navigation is made again of the document that replaced it, within the
 * operation's time: the title a user reads is the new one.
 */
async function titleOf(page: Page, operation: OperationContext): Promise<string> {
  const deadline = new Deadline(operation.timeoutMs);
  for (;;) {
    try {
      return await page.title();
    } catch (cause) {
      if (page.isClosed() || isPwTimeout(cause) || !isNavigationRace(cause) || operation.signal.aborted || deadline.expired()) throw cause;
    }
  }
}

export function createScreens(surface: PlaywrightSurface): EngineScreens {
  const describe = async (session: AttemptSession, tab: AttemptTab, operation: OperationContext): Promise<EngineScreen> => {
    const id = session.idOf(tab);
    const title = await titleOf(tab.page, operation);
    return { id, title, location: tab.page.url(), active: session.shownTab() === tab, first: session.isFirst(tab) };
  };
  return {
    list: (operation) => surface.guard(operation, 'screens', async (current) => {
      const session = surface.requireSession();
      const listed = await Promise.all(session.openTabs().filter((tab) => session.isOpen(tab)).map(async (tab) => {
        try {
          return await describe(session, tab, current);
        } catch (cause) {
          // A tab that closed while it was read is not an open screen.
          if (tab.page.isClosed()) return undefined;
          throw cause;
        }
      }));
      return listed.filter((screen) => screen !== undefined);
    }),
    activate: (id, operation) => surface.guard(operation, 'screen', () => {
      const session = surface.requireSession();
      return session.showTab(session.target(id).tab);
    }),
    close: (id, operation) => surface.guard(operation, 'screen', () => {
      const session = surface.requireSession();
      return session.closeTab(session.target(id).tab);
    }),
    open: (operation) => surface.guard(operation, 'screen', async (current) => {
      const session = surface.requireSession();
      return describe(session, await session.openTab(), current);
    }),
  };
}

/** The members of one screen, on the tab its fixture context names in every operation. */
export function createScreenMembers(surface: PlaywrightSurface, context: EngineFixtureContext): WebScreenMembers {
  const page = createPageMembers(surface, context, 'screen');
  const action: FixtureOperation = { kind: 'resource' };
  return context.fixture<WebScreenMembers>('screen', {
    url: () => page.url(),
    goto: page.goto,
    locator: page.locator,
    evaluate: page.evaluate,
  }, {
    url: action,
    goto: { kind: 'resource', timeout: false, label: (url) => url },
    evaluate: action,
  });
}
