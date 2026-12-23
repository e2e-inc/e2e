import type { Page } from 'playwright-core';
import { Deadline, EngineError, withTimeout, type EngineCall, type EngineScreenList, type EngineScreens } from '@e2e-dev/core/engine';
import { NO_PAGE_OPEN } from './tab-target.ts';
import { readTab } from './page-reads.ts';
import { invalidState, isNavigationRace, isPwTimeout } from './support.ts';
import type { PlaywrightSurface } from './surface.ts';

const TITLE_MS = 1_000;

async function titleOf(page: Page, operation: EngineCall): Promise<string> {
  const deadline = new Deadline(Math.min(TITLE_MS, operation.timeoutMs));
  const unanswered = new Error('the tab did not say its title in time');
  const read = async (): Promise<string> => {
    for (;;) {
      try {
        return await page.title();
      } catch (cause) {
        if (page.isClosed() || isPwTimeout(cause) || !isNavigationRace(cause) || operation.signal.aborted) throw cause;
        if (deadline.expired()) throw unanswered;
      }
    }
  };
  return await withTimeout(read(), Math.max(1, deadline.remaining()), () => unanswered).catch((cause: unknown) => (cause === unanswered ? '' : Promise.reject(cause)));
}

function listScreens(surface: PlaywrightSurface, call: EngineCall, bound: 'deadline' | 'cleanup'): Promise<EngineScreenList> {
  return surface.guard(call, 'screens', async (current) => {
    const session = surface.requireSession();
    const { browser, identity } = session.listingConnection();
    const known = session.openTabs();
    const tabs = known.filter((tab) => session.isOpen(tab));
    const closing = tabs.length !== known.length;
    const listed = await Promise.all(tabs.map(async (tab) => {
      const { page } = tab;
      try {
        const id = session.idOf(tab);
        const title = await titleOf(page, current);
        return { id, title, location: page.url() };
      } catch (cause) {
        if (page.isClosed()) return undefined;
        throw cause;
      }
    }));
    if (closing || listed.includes(undefined)) await session.tabsSettled();
    if (!browser.isConnected()) {
      const message = 'the browser disconnected while listing screens';
      if (identity !== undefined) throw new EngineError('NODE_STALE', message, { retryable: true });
      if (tabs.length > 0) throw new EngineError('ENGINE_FAILURE', message, { retryable: false });
    }
    if (call.screenId !== undefined && !listed.some(Boolean)) throw invalidState(NO_PAGE_OPEN);
    return {
      screens: listed.filter((screen) => screen !== undefined),
      primaryId: listed[tabs.findIndex((tab) => session.isFirst(tab))]?.id,
      activeId: listed[tabs.findIndex((tab) => session.shownTab() === tab)]?.id,
    };
  }, undefined, bound);
}

export function screensOf(surface: PlaywrightSurface): Required<EngineScreens> {
  return {
    url: (call) => readTab(surface, call, 'url'),
    title: (call) => readTab(surface, call, 'title'),
    list: (call) => listScreens(surface, call, 'deadline'),
    listForCleanup: (call) => listScreens(surface, call, 'cleanup'),
    focus: ({ id }, call) => surface.guard(call, 'screen', () => {
      const session = surface.requireSession();
      return session.showTab(session.target(id).tab);
    }),
    close: ({ id }, call) => surface.guard(call, 'screen', () => {
      const session = surface.requireSession();
      return session.closeTab(session.target(id).tab);
    }),
    open: (call) => surface.guard(call, 'screen', async (current) => {
      const session = surface.requireSession();
      const tab = await session.openTab(current.signal);
      return { id: session.idOf(tab), title: '', location: 'about:blank' };
    }),
  };
}
