import { describe, it } from 'vitest';
import { expect } from 'e2e';
import { launchApp, oneWindow } from './app.ts';

describe('app.evaluate', () => {
  it('returns NaN, Infinity, and an object from the main process, refuses an argument that JSON cannot represent, and reports an error that the function throws', async () => {
    await using context = await launchApp(oneWindow('<title>Loaded</title>'));
    await context.app.open();

    expect(await context.app.evaluate(() => Number.NaN)).toBe(Number.NaN);
    expect(await context.app.evaluate(() => Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(typeof await context.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0])).toBe('object');

    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;

    await expect(context.app.evaluate(() => 1, cyclic)).rejects.toThrow('app.evaluate argument contains a cycle');
    await expect(context.app.evaluate(() => 1, 10n)).rejects.toThrow('app.evaluate argument must be JSON-safe, found bigint');
    await expect(context.app.evaluate(() => 1, { value: Number.POSITIVE_INFINITY })).rejects.toThrow('app.evaluate argument contains a non-finite number');
    await expect(context.app.evaluate(() => 1, { fn: () => 42 })).rejects.toThrow('app.evaluate argument must be JSON-safe, found function');
    await expect(context.app.evaluate(() => 1, { id: 1, extra: undefined })).rejects.toThrow('app.evaluate argument must be JSON-safe, found undefined');
    await expect(context.app.evaluate(() => 1, { at: new Date(0) })).rejects.toThrow('app.evaluate argument must be JSON-safe');

    await expect(context.app.evaluate(() => {
      throw new Error('mine');
    })).rejects.toThrow('app.evaluate: Error: mine');
  });

  it('returns a DOMRect and a URL as their toJSON data', async () => {
    await using context = await launchApp(oneWindow('<body style="margin:0"><div style="width:40px;height:20px"></div>'));
    await context.app.open();
    const measure = () => context.screen.evaluate(() => document.querySelector('div')!.getBoundingClientRect());

    const before = await measure();
    await context.screen.evaluate(() => {
      document.querySelector('div')!.style.width = '90px';
    });

    expect(await measure()).not.toEqual(before);
    expect(before).toEqual({ x: 0, y: 0, width: 40, height: 20, top: 0, right: 40, bottom: 20, left: 0 });
    expect(await context.app.evaluate(() => [new URL('https://example.com/b')])).toEqual(['https://example.com/b']);
  });
});
