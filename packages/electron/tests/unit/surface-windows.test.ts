import { waitDeadline } from '@e2e-dev/core/engine';
import type { RawObservedNode } from '@e2e-dev/dom';
import { describe, expect, it } from 'vitest';
import { Budget } from '../../src/budget.ts';
import type { PageRead } from '../../src/devtools.ts';
import { PageTarget } from '../../src/page.ts';
import { screenId, type Windows } from '../../src/windows.ts';
import { answeringSession } from './helpers/session.ts';
import { call, testSurface } from './helpers/surface.ts';

function openWindow(windows: Windows, id: string, answer?: (method: string) => object) {
  const window = windows.add(new PageTarget(id, answeringSession(answer), `file:///${id}.html`));

  if (window === undefined) {
    throw new Error(`window ${id} was not registered`);
  }

  return window;
}

describe('screen.activate', () => {
  it('keeps the active screen and shows no window when the wait is cancelled while the window comes to the front', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    const cancel = new AbortController();
    const first = openWindow(windows, '1');
    const second = openWindow(windows, '2', (method) => {
      if (method === 'Page.bringToFront') {
        cancel.abort();
      }

      return {};
    });
    const shown: unknown[] = [];
    windows.onShown = (window) => shown.push(window);

    await expect(surface.activateWindow(second, call(5_000, cancel.signal))).rejects.toMatchObject({ code: 'CANCELLED' });

    expect((await surface.screens(call())).activeId).toBe(screenId(first));
    expect(shown).toEqual([]);
  });
});

describe('reading a window that closes', () => {
  it('fails when a named window closes during a read, and reads no other window in its place', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    openWindow(windows, '1');
    const second = openWindow(windows, '2');
    const read: number[] = [];

    const reading = surface['inTarget'](screenId(second), waitDeadline(1_000), async (window) => {
      read.push(window.serial);

      throw new Error('Target closed');
    });

    await expect(reading).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'the screen has closed; context.screens() lists the open ones' });
    expect(read).toEqual([second.serial]);
  });

  it('reads the window shown in its place when the shown window closes during a read that names no window', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    const first = openWindow(windows, '1');
    openWindow(windows, '2');
    const third = openWindow(windows, '3');
    windows.activate(third);
    const read: number[] = [];

    const serial = await surface['inTarget'](undefined, waitDeadline(1_000), async (window) => {
      read.push(window.serial);

      if (window === third) {
        throw new Error('Target closed');
      }

      return window.serial;
    });

    expect(read).toEqual([third.serial, first.serial]);
    expect(serial).toBe(first.serial);
    expect((await surface.screens(call())).activeId).toBe(screenId(first));
  });
});

describe('observing a window that navigates', () => {
  const ROOT: RawObservedNode = {
    role: null, name: null, labels: null, text: null, value: null, selection: null,
    inputPurpose: 'none', attributes: {}, testId: null, level: null,
    states: { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: false, secure: false, readonly: null, empty: null },
    rect: null, origin: null, parent: -1,
  };

  function navigatingWindow(surface: ReturnType<typeof testSurface>, navigations: number) {
    const windows = surface['windowList'];
    let reads = 0;
    const window = openWindow(windows, '1', (method) => {
      if (method === 'Runtime.evaluate') return { result: { objectId: 'reader' } };
      if (method !== 'Runtime.callFunctionOn') return {};
      reads += 1;
      if (reads <= navigations) window.page.documentChanged();
      const read: PageRead = { nodes: [ROOT], ids: ['n1'], truncated: false, title: `document ${reads}`, viewport: { width: 800, height: 600 }, selected: {}, invalid: {} };
      return { result: { value: JSON.stringify(read) } };
    });
    return window;
  }

  it('reads the document the window loaded when a navigation lands during the read', async () => {
    const surface = testSurface();
    const window = navigatingWindow(surface, 2);

    const read = await surface['readThroughNavigation'](undefined, new Budget(call(5_000), 'observe'));

    expect(read?.root.name).toBe('document 3');
    expect(read?.generation).toBe(window.page.generation);
  });

  it('fails stale once the call runs out of time while the window keeps navigating', async () => {
    const surface = testSurface();
    navigatingWindow(surface, Number.POSITIVE_INFINITY);

    await expect(surface['readThroughNavigation'](undefined, new Budget(call(200), 'observe'))).rejects.toMatchObject({ code: 'NODE_STALE' });
  });
});
