import { EngineError, type EngineCall, type EngineScreen, type EngineScreenList, type EngineScreens } from '@e2e-dev/core/engine';
import { NO_PAGE_OPEN } from '../tab-target.ts';
import { translateCdpError } from './errors.ts';
import { invalidState } from '../support.ts';
import type { ChromiumSurface, ChromiumTab } from './surface.ts';

function readTab(surface: ChromiumSurface, call: EngineCall, field: 'title' | 'url'): Promise<string> {
  return surface.guard(call, field, (operation) => {
    if (!surface.openTabs().some((tab) => surface.isOpen(tab))) throw invalidState(NO_PAGE_OPEN);
    return surface.onTab(operation, async ({ page }) => (field === 'title' ? page.title(operation) : page.url()));
  }, translateCdpError, 'full');
}

async function describe(surface: ChromiumSurface, tab: ChromiumTab): Promise<EngineScreen> {
  return { id: surface.idOf(tab), title: await tab.page.title(), location: tab.page.url() };
}

function listScreens(surface: ChromiumSurface, call: EngineCall, bound: 'deadline' | 'cleanup'): Promise<EngineScreenList> {
  return surface.guard(call, 'screens', async () => {
    const connection = surface.listingConnection();
    const known = surface.openTabs();
    const tabs = known.filter((tab) => surface.isOpen(tab));
    const closing = tabs.length !== known.length;
    const listed = await Promise.all(tabs.map(async (tab) => {
      const { page } = tab;
      try {
        return await describe(surface, tab);
      } catch (cause) {
        if (page.isClosed()) return undefined;
        throw cause;
      }
    }));
    if (closing || listed.includes(undefined)) await surface.tabsSettled();
    if (connection !== undefined && !connection.browser.isConnected()) {
      const message = 'the browser disconnected while listing screens';
      if (connection.identity !== undefined) throw new EngineError('NODE_STALE', message, { retryable: true });
      if (tabs.length > 0) throw new EngineError('ENGINE_FAILURE', message, { retryable: false });
    }
    if (surface.browserLost() || (call.screenId !== undefined && !listed.some(Boolean))) throw invalidState(NO_PAGE_OPEN);
    return {
      screens: listed.filter((screen) => screen !== undefined),
      primaryId: listed[tabs.findIndex((tab) => surface.isFirst(tab))]?.id,
      activeId: listed[tabs.findIndex((tab) => surface.shownTab() === tab)]?.id,
    };
  }, undefined, bound);
}

export function chromiumScreensOf(surface: ChromiumSurface): Required<EngineScreens> {
  return {
    url: (call) => readTab(surface, call, 'url'),
    title: (call) => readTab(surface, call, 'title'),
    list: (call) => listScreens(surface, call, 'deadline'),
    listForCleanup: (call) => listScreens(surface, call, 'cleanup'),
    focus: ({ id }, call) => surface.guard(call, 'screen', (current) => surface.showTab(surface.target(id).tab, current.signal)),
    close: ({ id }, call) => surface.guard(call, 'screen', () => surface.closeTab(surface.target(id).tab)),
    open: (call) => surface.guard(call, 'screen', async (current) => {
      const tab = await surface.openTab(current.signal);
      return { id: surface.idOf(tab), title: '', location: 'about:blank' };
    }),
  };
}
