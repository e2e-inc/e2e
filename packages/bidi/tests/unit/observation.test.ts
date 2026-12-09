import type { EngineObserveOptions } from '@e2e-dev/core/engine';
import type { MaskState } from '@e2e-dev/dom';
import { describe, expect, it } from 'vitest';
import { observeShown, type ObservationInput } from '../../src/observation.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { Tab } from '../../src/tab.ts';

/** A 1x1 PNG. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const CLEAN: MaskState = { count: 0, boxes: '', placed: true };

/** A tab whose read never answers; its masks answer `afterMasks` once the capture is taken. */
function stalledTab(afterMasks: MaskState = CLEAN): Tab {
  let receive: (message: string) => void = () => undefined;
  let shot = false;
  const answer = (id: number, result: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result })));
  const transport: BidiTransport = {
    send: (message) => {
      const command = JSON.parse(message) as { id: number; method: string; params: { arguments?: { value: string }[] } };
      if (command.method === 'browsingContext.getTree') return answer(command.id, { contexts: [{ context: 'top', url: 'http://localhost/slow', children: [] }] });
      if (command.method === 'browsingContext.captureScreenshot') {
        shot = true;
        return answer(command.id, { data: PNG.toString('base64') });
      }
      const name = command.params.arguments?.[0]?.value;
      if (name === 'read') return;
      const state = name === 'metrics' ? { width: 1, height: 1, scrollX: 0, scrollY: 0, pageWidth: 1, pageHeight: 1, devicePixelRatio: 1 } : shot ? afterMasks : CLEAN;
      answer(command.id, { type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify(state) } });
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return new Tab(new BidiConnection(transport), 'top');
}

function input(tab: Tab, location = 'http://localhost/slow'): ObservationInput {
  return {
    context: { testIdAttribute: 'data-testid', site: 'localhost', reserveIds: () => 1 },
    deadline: Date.now() + 400,
    tabs: undefined,
    viewport: { width: 800, height: 600 },
    location: () => (tab.closed ? Promise.reject(new Error('closed')) : Promise.resolve(location)),
  };
}

describe('observeShown', () => {
  const fallback: EngineObserveOptions = { pixels: true, pixelFallback: true };

  it('answers a read that timed out with masked pixels alone when the caller allows it', async () => {
    const tab = stalledTab();
    const snapshot = await observeShown(tab, input(tab), fallback);
    expect(snapshot).toMatchObject({ location: 'http://localhost/slow', truncated: true, treeUnavailable: true, maskedRegionCount: 0, viewport: { width: 800, height: 600 } });
    expect(snapshot.root).toEqual({ ref: { id: 'root', revision: '' } });
    expect(snapshot.pixels?.width).toBe(1);
  });

  it('keeps the attempt\'s tabs in a pixels-only answer', async () => {
    const tab = stalledTab();
    const snapshot = await observeShown(tab, { ...input(tab), tabs: { count: 2, active: 1 } }, fallback);
    expect(snapshot).toMatchObject({ treeUnavailable: true, tabs: { count: 2, active: 1 } });
  });

  it('measures a window-sized viewport for a full-page pixels-only answer', async () => {
    const tab = stalledTab();
    const snapshot = await observeShown(tab, { ...input(tab), viewport: null }, { ...fallback, fullPage: true });
    expect(snapshot).toMatchObject({ treeUnavailable: true, viewport: { width: 1, height: 1 } });
  });

  it('fails with the timeout when the caller does not allow pixels in place of the tree', async () => {
    const tab = stalledTab();
    await expect(observeShown(tab, input(tab), { pixels: true })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('fails with the timeout when the fallback capture could not prove its masks', async () => {
    const tab = stalledTab({ count: 0, boxes: '', placed: false });
    await expect(observeShown(tab, input(tab), fallback)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('sends no fallback pixels of a page shown from a file', async () => {
    const tab = stalledTab();
    await expect(observeShown(tab, input(tab, 'file:///tmp/app/index.html'), fallback)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('sends no fallback pixels when the tab moved to another page during the capture', async () => {
    const tab = stalledTab();
    const locations = ['http://localhost/slow', 'file:///tmp/app/index.html'];
    const moving: ObservationInput = { ...input(tab), location: () => Promise.resolve(locations.shift() ?? 'file:///tmp/app/index.html') };
    await expect(observeShown(tab, moving, fallback)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });
});
