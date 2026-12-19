/** Focused typing validates the actual control inside open and recorded closed shadow roots. */
import { existsSync } from 'node:fs';
import { webkit } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testPage, type TestPage, call, openHandle, startWorker, type OpenedHandle, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

/** Chromium, and WebKit when its build is installed: the run may lack it, as CI does. */
const ENGINES = [
  { name: 'Chromium', options: {}, installed: true },
  { name: 'WebKit', options: { browser: 'webkit' }, installed: existsSync(webkit.executablePath()) },
] as const;

const operation = () => call({ timeoutMs: 5_000 });
let worker: AnyWorker;
let opened: OpenedHandle;
let surface: AnySurface;
let page: TestPage;

beforeAll(async () => {
  ({ worker } = await startWorker());
  opened = await openHandle(worker);
  surface = opened.handle;
  await surface.navigate({ url: 'about:blank' }, operation());
  page = await testPage(surface);
});

beforeEach(async () => { await page.goto('about:blank'); });

afterAll(async () => {
  await opened.close();
  await worker.dispose({ signal: AbortSignal.timeout(30_000) });
});

describe.each(ENGINES)('keys for a disabled field in $name', ({ name, options, installed }) => {
  let fieldWorker: AnyWorker | undefined;
  let fields: OpenedHandle | undefined;
  beforeAll(async () => {
    if (!installed) return;
    ({ worker: fieldWorker } = await startWorker(options));
    fields = await openHandle(fieldWorker);
  }, 60_000);
  afterAll(async () => {
    await fields?.close();
    await fieldWorker?.dispose({ signal: AbortSignal.timeout(30_000) });
  });

  it.skipIf(!installed)('waits for the field to take focus and never sends its keys to the field focused before it', async () => {
    const { handle } = fields!;
    await handle.navigate({ url: 'about:blank' }, operation());
    const shown = await testPage(handle);
    await shown.setContent('<input id="subject"><input id="refund" disabled>');
    const ref = async (id: string) => (await handle.locate({ kind: 'custom', type: 'selector', value: `#${id}` }, operation()))[0]!.ref;
    const values = () => shown.evaluate(() => [...document.querySelectorAll('input')].map((input) => input.value));
    await handle.perform(await ref('subject'), { kind: 'fill', value: 'Hi', sensitive: false }, operation());
    const short = call({ timeoutMs: 300 });
    await expect(handle.perform(await ref('refund'), { kind: 'focus' }, short)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    await expect(handle.perform(await ref('refund'), { kind: 'press', key: 'Backspace' }, short)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await values()).toEqual(['Hi', '']);
    await shown.evaluate(() => { setTimeout(() => { document.querySelector<HTMLInputElement>('#refund')!.disabled = false; }, 200); });
    await handle.perform(await ref('refund'), { kind: 'press', key: '5' }, operation());
    expect(await values()).toEqual(['Hi', '5']);
  });

  it.skipIf(!installed)('leaves focus where it is while an inert target or one behind a modal waits', async () => {
    const { handle } = fields!;
    await handle.navigate({ url: 'about:blank' }, operation());
    const shown = await testPage(handle);
    await shown.setContent('<input id="subject"><div id="notes" contenteditable inert><span id="word">Note</span></div><div id="widget" inert></div><input id="behind"><div id="editor" contenteditable></div><dialog id="modal"><input id="inside"></dialog>');
    await shown.evaluate(() => { document.querySelector('#widget')!.attachShadow({ mode: 'open', delegatesFocus: true }).innerHTML = '<input>'; });
    const ref = async (id: string) => (await handle.locate({ kind: 'custom', type: 'selector', value: `#${id}` }, operation()))[0]!.ref;
    const focused = () => shown.evaluate(() => document.activeElement?.id);
    const value = (id: string) => shown.evaluate((field) => document.querySelector<HTMLInputElement>(`#${field}`)!.value, id);
    const short = call({ timeoutMs: 300 });
    await handle.perform(await ref('subject'), { kind: 'focus' }, operation());
    for (const id of ['notes', 'widget']) await expect(handle.perform(await ref(id), { kind: 'press', key: 'a' }, short)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    // An inert element that takes no focus anyway leaves the key to the field that holds focus.
    await handle.perform(await ref('word'), { kind: 'press', key: 'b' }, operation());
    expect([await focused(), await value('subject')]).toEqual(['subject', 'b']);
    await shown.evaluate(() => { document.querySelector<HTMLDialogElement>('#modal')!.showModal(); });
    await handle.perform(await ref('inside'), { kind: 'focus' }, operation());
    for (const id of ['behind', 'editor']) await expect(handle.perform(await ref(id), { kind: 'press', key: 'a' }, short)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect([await focused(), await value('inside')]).toEqual(['inside', '']);
  });

  it.skipIf(!installed)('fails at once on a field the app sends focus on from', async () => {
    const { handle } = fields!;
    await handle.navigate({ url: 'about:blank' }, operation());
    const shown = await testPage(handle);
    await shown.setContent('<input id="proxy"><input id="real">');
    await shown.evaluate(() => { document.querySelector('#proxy')!.addEventListener('focus', () => document.querySelector<HTMLInputElement>('#real')!.focus()); });
    const [proxy] = await handle.locate({ kind: 'custom', type: 'selector', value: '#proxy' }, operation());
    await expect(handle.perform(proxy!.ref, { kind: 'press', key: 'a' }, call({ timeoutMs: 10_000 }))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('the app moved it') });
    expect(await shown.evaluate(() => document.querySelector<HTMLInputElement>('#real')!.value)).toBe('');
  });

  it.skipIf(!installed)('types only into the top modal dialog, one in a shadow root included', async () => {
    const { handle } = fields!;
    await handle.navigate({ url: 'about:blank' }, operation());
    const shown = await testPage(handle);
    await shown.setContent('<dialog id="first"><input id="lower"></dialog><dialog id="second"><input id="upper"></dialog><div id="host"></div>');
    await shown.evaluate(() => {
      document.querySelector('#host')!.attachShadow({ mode: 'open' }).innerHTML = '<dialog id="third"><input id="shadowed"></dialog>';
      document.querySelector<HTMLDialogElement>('#first')!.showModal();
      document.querySelector<HTMLDialogElement>('#second')!.showModal();
    });
    const ref = async (selector: string) => (await handle.locate({ kind: 'custom', type: 'selector', value: selector }, operation()))[0]!.ref;
    const values = () => shown.evaluate(() => [document.querySelector<HTMLInputElement>('#lower')!.value, document.querySelector<HTMLInputElement>('#upper')!.value]);
    await handle.perform(await ref('#upper'), { kind: 'focus' }, operation());
    await expect(handle.perform(await ref('#lower'), { kind: 'press', key: 'a' }, call({ timeoutMs: 300 }))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await values()).toEqual(['', '']);
    await shown.evaluate(() => { document.querySelector('#host')!.shadowRoot!.querySelector<HTMLDialogElement>('#third')!.showModal(); });
    await handle.perform(await ref('#host >> #shadowed'), { kind: 'press', key: 'b' }, operation());
    expect(await shown.evaluate(() => document.querySelector('#host')!.shadowRoot!.querySelector<HTMLInputElement>('#shadowed')!.value)).toBe('b');
  });

  it.skipIf(!installed)('sends a key pressed on the page body to the open modal dialog', async () => {
    const { handle } = fields!;
    await handle.navigate({ url: 'about:blank' }, operation());
    const shown = await testPage(handle);
    await shown.setContent('<dialog id="modal"><input id="inside"></dialog>');
    await shown.evaluate(() => { document.querySelector<HTMLDialogElement>('#modal')!.showModal(); });
    const ref = async (selector: string) => (await handle.locate({ kind: 'custom', type: 'selector', value: selector }, operation()))[0]!.ref;
    await handle.perform(await ref('#inside'), { kind: 'focus' }, operation());
    await handle.perform(await ref('body'), { kind: 'press', key: 'Escape' }, call({ timeoutMs: 2_000 }));
    expect(await shown.evaluate(() => document.querySelector<HTMLDialogElement>('#modal')!.open)).toBe(false);
  });

  // A Chromium ref holds its node; a WebKit one is a locator, which finds the replacement.
  it.skipIf(!installed || name !== 'Chromium')('reports a disabled field the app replaces during the wait as a stale node to retry', async () => {
    const { handle } = fields!;
    await handle.navigate({ url: 'about:blank' }, operation());
    const shown = await testPage(handle);
    await shown.setContent('<input id="refund" disabled>');
    const [refund] = await handle.locate({ kind: 'custom', type: 'selector', value: '#refund' }, operation());
    await shown.evaluate(() => { setTimeout(() => { document.querySelector('#refund')!.replaceWith(Object.assign(document.createElement('input'), { id: 'refund' })); }, 200); });
    await expect(handle.perform(refund!.ref, { kind: 'focus' }, call({ timeoutMs: 2_000 }))).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
  });
});

async function focusShadow(shadowMode: ShadowRootMode, markup: string): Promise<void> {
  await page.evaluate(({ mode, html }) => {
    document.body.innerHTML = '<div id="outer"></div>';
    const outer = document.getElementById('outer')!.attachShadow({ mode });
    outer.innerHTML = '<div id="inner"></div>';
    const inner = outer.getElementById('inner')!.attachShadow({ mode });
    inner.innerHTML = html;
    const field = inner.querySelector<HTMLElement>('input,button,[tabindex]')!;
    field.focus();
    field.addEventListener('keydown', () => { document.body.dataset.keys = String(Number(document.body.dataset.keys ?? 0) + 1); });
    field.addEventListener('input', () => { document.body.dataset.value = (field as HTMLInputElement).value; });
  }, { mode: shadowMode, html: markup });
}

describe.each(['open', 'closed'] as const)('%s shadow focus', (mode) => {
  it.each(['<button>Stop</button>', '<input readonly value="kept">'])('refuses a noneditable focused leaf: %s', async (html) => {
    await focusShadow(mode, html);
    await expect(surface.keyboard.type({ text: 'lost', replace: true }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await page.evaluate(() => document.body.getAttribute('data-keys'))).toBeNull();
    expect(await page.evaluate(() => document.body.getAttribute('data-value'))).toBeNull();
  });

  it('types into a nested editable leaf', async () => {
    await focusShadow(mode, '<input value="before">');
    await surface.keyboard.type({ text: 'after', replace: true }, operation());
    expect(await page.evaluate(() => document.body.getAttribute('data-value'))).toBe('after');
  });

  it('retains focused custom widgets that opt into keystrokes', async () => {
    await focusShadow(mode, '<div tabindex="0">Custom widget</div>');
    await surface.keyboard.type({ text: 'a', replace: false }, operation());
    expect(await page.evaluate(() => document.body.getAttribute('data-keys'))).toBe('1');
  });
});

it('does not mistake the iframe host for an editable control when its button has focus', async () => {
  await page.evaluate(async () => {
    const frame = document.createElement('iframe');
    const loaded = new Promise<void>((resolve) => { frame.addEventListener('load', () => resolve(), { once: true }); });
    frame.srcdoc = '<button id="stop">Stop</button>';
    document.body.append(frame);
    await loaded;
    frame.contentDocument!.getElementById('stop')!.focus();
  });
  await expect(surface.keyboard.type({ text: 'lost', replace: false }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
});
