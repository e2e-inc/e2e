import { describe, it } from 'vitest';
import { expect } from 'e2e';
import { dataUrl, launchApp, oneWindow } from './app.ts';

const LOADED = `new BrowserWindow({ show: false }).loadURL(${JSON.stringify(dataUrl('<title>Loaded</title><h1>Loaded</h1>'))})`;

const GUARDED = '<script>onbeforeunload = (event) => event.preventDefault()</script><title>Guarded</title><button onclick="document.querySelector(\'output\').value = \'edited\'">Edit</button><output></output>';

describe('windows', () => {
  it('closes a window that a beforeunload handler holds open', async () => {
    await using context = await launchApp(`app.whenReady().then(() => { ${LOADED}; new BrowserWindow({ show: false }).loadURL(${JSON.stringify(dataUrl(GUARDED))}); });`);
    await context.app.open();
    await context.waitForScreen({ title: 'Loaded' });
    const guarded = await context.waitForScreen({ title: 'Guarded' });

    const closing = await context.app.evaluate(({ BrowserWindow }, url) => new Promise((resolve) => {
      const window = BrowserWindow.getAllWindows().find((each) => each.webContents.getURL() === url);
      window?.webContents.once('will-prevent-unload', () => resolve('held'));
      window?.once('closed', () => resolve('closed'));
      window?.close();
    }), dataUrl(GUARDED));

    expect(closing).toBe('held');
    expect(await guarded.isClosed()).toBe(false);

    await context.app.evaluate(({ BrowserWindow }, url) => {
      const window = BrowserWindow.getAllWindows().find((each) => each.webContents.getURL() === url);
      window?.webContents.on('will-prevent-unload', () => Reflect.set(globalThis, 'prompted', true));
    }, dataUrl(GUARDED));
    await guarded.close();

    expect(await guarded.isClosed()).toBe(true);
    expect(await context.app.evaluate(() => Reflect.get(globalThis, 'prompted') ?? false)).toBe(false);
    expect(await context.screens()).toHaveLength(1);
  });

  it('closes a window whose beforeunload handler never returns or whose app close handler throws', async () => {
    const hung = '<script>onbeforeunload = () => { while (true) {} }</script><title>Hung</title>';
    await using context = await launchApp(`app.whenReady().then(() => {
      ${LOADED};
      process.on('uncaughtException', () => undefined);
      new BrowserWindow({ show: false }).loadURL(${JSON.stringify(dataUrl(hung))});
      const failing = new BrowserWindow({ show: false });
      failing.loadURL(${JSON.stringify(dataUrl('<title>Failing</title>'))});
      failing.on('close', () => { throw new Error('close handler failed'); });
    });`);
    await context.app.open();
    const windows = [await context.waitForScreen({ title: 'Hung' }), await context.waitForScreen({ title: 'Failing' })];

    for (const window of windows) await window.close();

    expect(await Promise.all(windows.map((window) => window.isClosed()))).toEqual([true, true]);
  });

  it('runs the app close handler, which can keep the window open', async () => {
    await using context = await launchApp(`app.whenReady().then(() => {
      ${LOADED};
      let quitting = false;
      app.on('before-quit', () => { quitting = true; });
      const tray = new BrowserWindow({ show: false });
      tray.loadURL(${JSON.stringify(dataUrl('<title>Tray</title>'))});
      tray.on('close', (event) => { if (quitting) return; event.preventDefault(); tray.hide(); globalThis.hidden = true; });
    });`);
    await context.app.open();
    const tray = await context.waitForScreen({ title: 'Tray' });

    await tray.close();

    expect(await context.app.evaluate(() => (globalThis as { hidden?: boolean }).hidden)).toBe(true);
    expect(await tray.isClosed()).toBe(false);
  });

  it('keeps the page and its state when a beforeunload handler blocks a reload', async () => {
    await using context = await launchApp(oneWindow(GUARDED));
    await context.app.open();
    await context.screen.getByRole('button', 'Edit').tap();
    await expect(context.screen.getByRole('status')).toHaveText('edited');

    await expect(context.screen.reload({ timeout: 1500 })).rejects.toThrow(/screen\.reload timed out after \d+ms/);
    await expect(context.screen.getByRole('status')).toHaveText('edited');
  });

  it('makes the window that opened a popup active again when the popup closes', async () => {
    await using context = await launchApp(`app.on('web-contents-created', (_event, contents) => contents.setWindowOpenHandler(() => ({ action: 'allow', overrideBrowserWindowOptions: { show: false } })));
    ${oneWindow(`<title>First</title><button onclick="window.open('${dataUrl('<title>Popup</title>')}')">Open popup</button>`)}`);
    await context.app.open();
    await context.app.evaluate(({ BrowserWindow }, url) => void new BrowserWindow({ show: false }).loadURL(url), dataUrl('<title>Second</title>'));
    const second = await context.waitForScreen({ title: 'Second' });
    const popup = await context.waitForScreen(() => context.screen.getByRole('button', 'Open popup').tap());

    await second.activate();
    await popup.activate();
    await popup.close();

    expect(await context.screen.isActive()).toBe(true);

    await second.activate();
    await second.close();

    expect(await context.screen.isActive()).toBe(true);
  });
});
