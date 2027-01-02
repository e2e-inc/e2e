import { describe, it } from 'vitest';
import { expect } from 'e2e';
import { dataUrl, launchApp, noInspectorBinary, REFUSAL_WAIT, scriptedModel, toolCall } from './app.ts';

function pageOf(title: string): string {
  return `<title>${title}</title><h1>${title}</h1><button onclick="this.nextElementSibling.value = Number(this.nextElementSibling.value) + 1">Tap</button><output>0</output><input aria-label="Note" class="note" /><div style="height: 3000px"></div>`;
}

const THREE_WINDOWS = `app.on('window-all-closed', () => undefined);
app.whenReady().then(async () => {
  for (const url of ${JSON.stringify(['First', 'Second', 'Third'].map((title) => dataUrl(pageOf(title))))}) await new BrowserWindow({ show: false, width: 500, height: 400 }).loadURL(url);
});`;

const WEBVIEWS = (() => {
  const guest = (title: string): string => `<webview src="${dataUrl(`<title>${title}</title><input aria-label="Field">`)}"></webview>`;
  const boxed = `<div id="box"></div><script>document.getElementById('box').attachShadow({ mode: 'closed' }).innerHTML = '${guest('Boxed')}';</script>`;
  const host = `<title>Host</title><input aria-label="Host field">${guest('Left')}${guest('Right')}${guest('Right')}${boxed}`;
  return `app.whenReady().then(() => new BrowserWindow({ show: false, webPreferences: { webviewTag: true } }).loadURL(${JSON.stringify(dataUrl(host))}));`;
})();

describe('screens', () => {
  it('fails a tap on a button that a view of the window covers, and treats a view the app hides or takes out of the window as hidden', async () => {
    const under = '<title>Main</title><button style="position:fixed;top:20px;left:20px" onclick="this.textContent = \'Clicked\'">Under</button>';
    await using context = await launchApp(`app.whenReady().then(() => new BrowserWindow({ show: false, width: 600, height: 400 }).loadURL(${JSON.stringify(dataUrl(under))}));`);
    await context.app.open();
    await context.app.evaluate(({ BrowserWindow, WebContentsView }, url) => {
      const view = new WebContentsView();
      BrowserWindow.getAllWindows()[0]?.contentView.addChildView(view);
      view.setBounds({ x: 0, y: 0, width: 600, height: 200 });
      Reflect.set(globalThis, 'view', view);
      void view.webContents.loadURL(url);
    }, dataUrl('<title>Overlay</title><button>Continue</button>'));
    const overlay = await context.waitForScreen({ title: 'Overlay' });

    await expect(context.screen.getByRole('button', 'Under').tap(REFUSAL_WAIT)).rejects.toThrow(/another view of the window would receive the click/);
    await expect(context.screen.tapAt({ x: 30, y: 30 })).rejects.toThrow(/another view of the window would receive the click/);
    await overlay.getByRole('button', 'Continue').tap();

    await context.app.evaluate(() => (Reflect.get(globalThis, 'view') as Electron.WebContentsView).setVisible(false));

    await expect(overlay.getByText('Continue')).toBeHidden();
    await expect(overlay.getByText('Continue').tap(REFUSAL_WAIT)).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(overlay.getByRole('button', 'Continue').press('Enter', REFUSAL_WAIT)).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await context.screen.getByRole('button', 'Under').tap();
    await expect(context.screen.getByRole('button', 'Clicked')).toBeVisible();

    await context.app.evaluate(({ BrowserWindow }) => {
      const view = Reflect.get(globalThis, 'view') as Electron.WebContentsView;
      view.setVisible(true);
      BrowserWindow.getAllWindows()[0]?.contentView.removeChildView(view);
    });

    await expect(overlay.getByText('Continue')).toBeHidden();
  });

  it('taps a button in a view that the app sets as the content of its window', async () => {
    const page = '<title>Content</title><button onclick="this.textContent = \'Clicked\'">Go</button>';
    await using context = await launchApp(`app.whenReady().then(() => {
  const { BaseWindow, WebContentsView } = require('electron');
  const window = new BaseWindow({ show: false, width: 400, height: 300 });
  const view = new WebContentsView();
  window.setContentView(view);
  view.webContents.loadURL(${JSON.stringify(dataUrl(page))});
});`);
    await context.app.open();

    await context.screen.getByRole('button', 'Go').tap();

    await expect(context.screen.getByRole('button', 'Clicked')).toBeVisible();
  });

  it('opens the app again right after it quits on its own, and fails screen reads once the app is closed', async () => {
    await using context = await launchApp(THREE_WINDOWS);
    await context.app.open();
    const pid = await context.app.evaluate(() => process.pid);
    await context.waitForScreen({ title: 'Third' });

    await context.app.evaluate(({ app }) => new Promise<void>((resolve) => {
      app.once('before-quit', () => resolve());
      setImmediate(() => app.quit());
    }));
    await context.app.open();

    expect(await context.app.evaluate(() => process.pid)).not.toBe(pid);
    await expect.poll(async () => (await context.screens()).length).toBe(3);

    await context.app.close();

    await expect(context.screen.title()).rejects.toThrow('the app is not running: open it with app.open()');
  });

  it('reads and acts on a background window without making it active, while screen stays on the first window', async () => {
    await using context = await launchApp(THREE_WINDOWS);
    await context.app.open();
    const second = await context.waitForScreen({ title: 'Second' });
    const third = await context.waitForScreen({ title: 'Third' });
    await third.activate();

    await expect(context.screen.getByRole('heading')).toHaveText('First');
    await context.screen.getByRole('button').tap();
    await expect(context.screen.getByRole('status')).toHaveText('1');

    await second.getByRole('button').tap();
    await expect(second.getByRole('status')).toHaveText('1');

    await second.getByRole('textbox').tap();
    await second.keyboard.type('hello');
    await second.keyboard.press('!');
    await expect(second.getByRole('textbox')).toHaveValue('hello!');
    await expect(second.getByRole('textbox')).toBeInViewport();
    await expect(context.screen.getByRole('textbox')).toHaveValue('');

    const box = await second.getByRole('button').boundingBox();

    if (box === null) {
      throw new Error('the button has no box');
    }

    await second.tapAt({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
    await expect(second.getByRole('status')).toHaveText('2');

    await second.swipe({ direction: 'down' });
    await expect.poll(() => second.evaluate(() => scrollY)).toBeGreaterThan(0);
    expect(await context.screen.evaluate(() => scrollY)).toBe(0);
    expect(await third.evaluate(() => scrollY)).toBe(0);

    await expect(context.screen.getByRole('status')).toHaveText('1');
    expect(await third.isActive()).toBe(true);
    expect(await second.isActive()).toBe(false);
  });

  it('tells the agent which of the open windows it sees, and how many are open', async () => {
    const prompts: string[] = [];
    const model = scriptedModel(({ prompt }) => {
      const content = prompt.findLast((message) => message.role === 'user')?.content ?? '';
      prompts.push(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('\n'));

      return toolCall(String(prompts.length), 'complete_step', { status: 'passed', summary: 'Read the window.' });
    });
    await using context = await launchApp(THREE_WINDOWS, { agents: { default: { model } } });
    await context.app.open();
    const third = await context.waitForScreen({ title: 'Third' });

    await context.agent.act('Read the window');
    await third.activate();
    await context.agent.act('Read the window');

    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('tab 1 of 3');
    expect(prompts[0]).toContain('heading "First"');
    expect(prompts[1]).toContain('tab 3 of 3');
    expect(prompts[1]).toContain('heading "Third"');
  });

  it('fails calls on a closed window, and on screen once the first window closes, without reading another window', async () => {
    await using context = await launchApp(THREE_WINDOWS);
    await context.app.open();
    const second = await context.waitForScreen({ title: 'Second' });
    const third = await context.waitForScreen({ title: 'Third' });

    await second.close();

    await expect(second.getByRole('heading').count()).rejects.toThrow(/has closed/);
    await expect(second.getByRole('button').tap()).rejects.toThrow(/has closed/);
    await expect(second.getByRole('button').press('Enter')).rejects.toThrow(/has closed/);
    await expect(second.keyboard.press('a')).rejects.toThrow(/has closed/);
    await expect(second.swipe({ direction: 'down' })).rejects.toThrow(/has closed/);
    await expect(second.tapAt({ x: 10, y: 10 })).rejects.toThrow(/has closed/);
    await expect(second.back()).rejects.toThrow(/has closed/);
    await expect(second.screenshot()).rejects.toThrow(/has closed/);

    await context.screen.close();

    await expect(context.screen.getByRole('heading').count()).rejects.toThrow('the first screen, the one `screen` stays on, has closed; context.screens() lists the open ones');
    await expect(third.getByRole('heading')).toHaveText('Third');
  });

  it('reads a background window\'s URL, runs code in its page, fills a field there by CSS selector, and fails an evaluate the window closes under', async () => {
    await using context = await launchApp(THREE_WINDOWS);
    await context.app.open();
    const second = await context.waitForScreen({ title: 'Second' });

    expect(await second.url()).toBe(dataUrl(pageOf('Second')));
    expect(await context.screen.url()).toBe(dataUrl(pageOf('First')));

    expect(await second.evaluate((suffix) => document.title + suffix, '!')).toBe('Second!');
    await expect(second.evaluate(() => {
      throw new Error('boom');
    })).rejects.toThrow(/boom/);
    const third = await context.waitForScreen({ title: 'Third' });
    await expect(third.evaluate(() => {
      setTimeout(() => window.close(), 0);
      throw new Error('Target closed');
    })).rejects.toMatchObject({ code: 'EVALUATE_FAILED' });

    await second.locator('.note').fill('kept');
    await expect(second.locator('.note')).toHaveValue('kept');
    await expect(context.screen.locator('.note')).toHaveValue('');
    expect(() => second.locator(' ')).toThrow(/takes a CSS selector string/);

    await expect(second.evaluate(() => new Promise(() => setTimeout(() => window.close(), 0)))).rejects.toMatchObject({ code: 'ACTION_FAILED' });

    await expect(second.url()).rejects.toThrow(/has closed/);
    await expect(second.evaluate(() => 1)).rejects.toThrow(/has closed/);
    expect(await context.screen.isActive()).toBe(true);
  });

  it('sends keys for a <webview> guest to that guest, also inside a closed shadow root or from the host screen after a tap into the guest, not to the field the host window had focused', async () => {
    await using context = await launchApp(WEBVIEWS);
    await context.app.open();
    const left = await context.waitForScreen({ title: 'Left' });
    await expect.poll(async () => (await context.screens({ title: 'Right' })).length).toBe(2);
    const [right, twin] = await context.screens({ title: 'Right' });
    if (right === undefined || twin === undefined) {
      throw new Error('the two Right guests are not listed');
    }
    const hostField = context.screen.getByRole('textbox', 'Host field');

    await hostField.tap();
    await right.getByRole('textbox').fill('typed');
    await hostField.tap();
    await right.getByRole('textbox').press('!');
    await twin.getByRole('textbox').fill('twin');
    await expect(right.getByRole('textbox')).toHaveValue('typed!');
    await expect(twin.getByRole('textbox')).toHaveValue('twin');
    await expect(left.getByRole('textbox')).toHaveValue('');

    const boxed = await context.waitForScreen({ title: 'Boxed' });
    await hostField.tap();
    await boxed.getByRole('textbox').fill('boxed');
    await expect(boxed.getByRole('textbox')).toHaveValue('boxed');
    await expect(hostField).toHaveValue('');

    await hostField.tap();
    const field = await context.screen.evaluate(() => {
      const box = document.querySelector('webview')!.getBoundingClientRect();
      return { x: Math.round(box.x + 20), y: Math.round(box.y + 15) };
    });
    await expect.poll(async () => {
      await context.screen.tapAt(field);
      return await left.evaluate(() => document.activeElement === document.querySelector('input'));
    }).toBe(true);
    await context.screen.keyboard.type('host keys');
    await expect(left.getByRole('textbox')).toHaveValue('host keys');
    await expect(hostField).toHaveValue('');
  });

  it('waits to tap a <webview> guest while a host overlay in the same control covers the <webview>, scrolls a scaled host pane to it, hides the guest while the host hides it, and keeps role matches in a zero-size <webview>', async () => {
    const guest = dataUrl('<title>Guest</title><button onclick="this.textContent = \'Paid\'">Pay</button>');
    const host = `<title>Host</title><div role="button"><div style="height: 200px; overflow: auto; transform: scale(0.5); transform-origin: 0 0"><div style="height: 300px"></div><webview src="${guest}" style="width: 400px; height: 200px"></webview></div><div id="cover" style="position: fixed; inset: 0; background: black"></div></div>`;
    await using context = await launchApp(`app.whenReady().then(() => new BrowserWindow({ show: false, webPreferences: { webviewTag: true } }).loadURL(${JSON.stringify(dataUrl(host))}));`);
    await context.app.open();
    const screen = await context.waitForScreen({ title: 'Guest' });
    const pay = screen.getByRole('button', 'Pay');

    await expect(pay.tap({ timeout: 1_000 })).rejects.toThrow(/<webview> that shows it would not receive the click/);
    const tapped = pay.tap({ timeout: 15_000 });
    await context.screen.evaluate(() => document.getElementById('cover')!.remove());
    await tapped;
    await expect(screen.getByRole('button', 'Paid')).toBeVisible();

    await context.screen.evaluate(() => {
      document.querySelector<HTMLElement>('webview')!.style.visibility = 'hidden';
    });
    await expect(screen.getByText('Paid')).toBeHidden();
    await expect(screen.getByRole('button', 'Paid')).toHaveCount(0);

    await context.screen.evaluate(() => {
      const webview = document.querySelector<HTMLElement>('webview')!;
      webview.style.visibility = '';
      webview.style.width = '0';
      webview.style.height = '0';
    });
    await expect(screen.getByRole('button', 'Paid')).toHaveCount(1);
    await expect(screen.getByRole('button', 'Paid')).toBeHidden();
  });

  it('scrolls a <webview> guest element in a closed shadow root out from under a host header that covers the top of the <webview>', async () => {
    const guest = dataUrl('<title>Guest</title><body style="margin: 0"><div style="height: 1000px"></div><button onclick="this.textContent = \'Paid\'">Pay</button><div style="height: 1000px"></div><script>scrollTo(0, 1000)</script></body>');
    const webview = `<webview src="${guest}" style="width: 400px; height: 300px"></webview>`;
    const host = `<title>Host</title><body style="margin: 0"><div style="position: fixed; top: 0; width: 100%; height: 80px; background: gray; z-index: 1"></div><div id="box"></div><script>document.getElementById('box').attachShadow({ mode: 'closed' }).innerHTML = ${JSON.stringify(webview)};</script></body>`;
    await using context = await launchApp(`app.whenReady().then(() => new BrowserWindow({ show: false, webPreferences: { webviewTag: true } }).loadURL(${JSON.stringify(dataUrl(host))}));`);
    await context.app.open();
    const screen = await context.waitForScreen({ title: 'Guest' });

    await screen.getByRole('button', 'Pay').tap({ timeout: 10_000 });
    await expect(screen.getByRole('button', 'Paid')).toBeVisible();
  });

  it('scrolls the host page to move a <webview> guest element that cannot scroll out from under a host header', async () => {
    const guest = dataUrl('<title>Guest</title><body style="margin: 0"><button style="height: 30px" onclick="this.textContent = \'Paid\'">Pay</button></body>');
    const host = `<title>Host</title><body style="margin: 0"><div style="position: fixed; top: 0; width: 100%; height: 80px; background: gray; z-index: 1"></div><div style="height: 300px"></div><webview src="${guest}" style="width: 400px; height: 200px"></webview><div style="height: 2000px"></div><script>scrollTo(0, 260)</script></body>`;
    await using context = await launchApp(`app.whenReady().then(() => new BrowserWindow({ show: false, webPreferences: { webviewTag: true } }).loadURL(${JSON.stringify(dataUrl(host))}));`);
    await context.app.open();
    const screen = await context.waitForScreen({ title: 'Guest' });

    await screen.getByRole('button', 'Pay').tap({ timeout: 10_000 });
    await expect(screen.getByRole('button', 'Paid')).toBeVisible();
  });

  it.skipIf(process.platform === 'win32')('finds the <webview> of a guest by its URL in an app with no inspector, and refuses keys when two <webview> elements show that URL', async () => {
    await using context = await launchApp(WEBVIEWS, {}, { executable: noInspectorBinary() });
    await context.app.open();
    const left = await context.waitForScreen({ title: 'Left' });
    const right = await context.waitForScreen({ title: 'Right' });
    await expect.poll(async () => (await context.screens({ title: 'Right' })).length).toBe(2);
    const hostField = context.screen.getByRole('textbox', 'Host field');

    await hostField.tap();
    await left.getByRole('textbox').fill('typed');
    await expect(left.getByRole('textbox')).toHaveValue('typed');

    await hostField.tap();
    await expect(right.getByRole('textbox').fill('secret')).rejects.toThrow(/did not take focus/);
    await expect(hostField).toHaveValue('');
  });
});
