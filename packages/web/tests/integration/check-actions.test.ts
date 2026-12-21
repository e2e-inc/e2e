import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, webkit, type Browser, type FrameLocator, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorAction, SemanticNode } from '@e2e-dev/core/engine';
import { classifyActionError, dispatchLocatorAction } from '../../src/actions.ts';
import { CLOSED_SHADOW_ROOTS_INIT_SCRIPT } from '../../src/closed-shadow.ts';
import { ElementList } from '../../src/element-list.ts';
import { captureDocument } from '../../src/observation.ts';
import type { ActionTarget } from '../../src/support.ts';
import { call, openHandle, startWorker, testPage, type AnyWorker, type OpenedHandle } from '../helpers/harness.ts';
import { Published } from '../helpers/published.ts';

let browser: Browser;
let server: Server;
let origin: string;

beforeAll(async () => {
  browser = await chromium.launch();
  server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(
      request.url === '/'
        ? '<label><input type="radio" name="plan" id="pro" onchange="location.href = \'/next\'">Pro</label>'
        : '<p>Next page</p>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
});

const test = it.extend<{ page: Page }>({
  page: async ({}, use) => {
    const page = await browser.newPage();
    try {
      await use(page);
    } finally {
      await page.close();
    }
  },
});

const KINDS = ['locator', 'element'] as const;

async function targetOf(page: Page, kind: (typeof KINDS)[number], selector: string, scope: Page | FrameLocator = page): Promise<ActionTarget> {
  const locator = scope.locator(selector);
  if (kind === 'locator') return { kind, locator };
  const walk = new ElementList(await locator.evaluateHandle((node) => [node]));
  return { kind, element: await walk.at(0) };
}

async function recordClosedRoots(page: Page): Promise<void> {
  await page.addInitScript(CLOSED_SHADOW_ROOTS_INIT_SCRIPT);
  await page.goto('about:blank');
}

const REFUSAL_TIMEOUT_MS = 500;

async function perform(target: ActionTarget, action: LocatorAction, timeoutMs = 2000): Promise<Error | undefined> {
  try {
    await dispatchLocatorAction(target, action, { timeoutMs, signal: new AbortController().signal }, () => {
      throw new Error('no second target');
    });
    return undefined;
  } catch (cause) {
    return classifyActionError(cause, action);
  }
}

function clicks(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { clicks: number }).clicks);
}

const COUNT_CLICKS = '<script>window.clicks = 0; document.addEventListener("click", () => window.clicks++, true)</script>';

describe.each(KINDS)('through the %s target', (kind) => {
  test('checks a radio the app replaces with its selected view', async ({ page }) => {
    await page.setContent(`
      <div id="plan"><label><input type="radio" name="plan" id="pro"
        onchange="document.getElementById('plan').innerHTML = '<p>Pro selected</p>'">Pro</label></div>`);
    expect(await perform(await targetOf(page, kind, '#pro'), { kind: 'check' })).toBeUndefined();
    expect(await page.textContent('#plan')).toBe('Pro selected');
  });

  test('leaves what replaced the control to the next read, even an unchecked copy', async ({ page }) => {
    await page.setContent(`
      <div id="terms"><label><input type="checkbox" id="box"
        onchange="document.getElementById('terms').innerHTML = '<label><input type=checkbox id=box>Agree</label>'">Agree</label></div>`);
    expect(await perform(await targetOf(page, kind, '#box'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#box')).toBe(false);
  });

  test('checks a radio that navigates on change', async ({ page }) => {
    await page.goto(`${origin}/`);
    expect(await perform(await targetOf(page, kind, '#pro'), { kind: 'check' })).toBeUndefined();
    await page.waitForURL(`${origin}/next`);
  });

  test('checks and unchecks a checkbox, and clicks nothing already in the wanted state', async ({ page }) => {
    await page.setContent(`${COUNT_CLICKS}<label><input type="checkbox" id="box">Notify</label>`);
    const target = await targetOf(page, kind, '#box');
    expect(await perform(target, { kind: 'check' })).toBeUndefined();
    expect(await perform(target, { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#box')).toBe(true);
    expect(await perform(target, { kind: 'uncheck' })).toBeUndefined();
    expect(await page.isChecked('#box')).toBe(false);
    expect(await clicks(page)).toBe(2);
  });

  test('checks an ARIA checkbox', async ({ page }) => {
    await page.setContent(`
      <div role="checkbox" id="box" aria-checked="false" tabindex="0"
        onclick="this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true'))">Notify</div>`);
    expect(await perform(await targetOf(page, kind, '#box'), { kind: 'check' })).toBeUndefined();
    expect(await page.getAttribute('#box', 'aria-checked')).toBe('true');
  });

  test('waits for a controlled checkbox that commits its state after a timer', async ({ page }) => {
    await page.setContent(`
      <label><input type="checkbox" id="box"
        onclick="const box = this; const next = box.checked; event.preventDefault();
          setTimeout(() => { box.checked = next; }, 300)">Notify</label>`);
    expect(await perform(await targetOf(page, kind, '#box'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#box')).toBe(true);
  });

  test('waits for a switch whose aria-checked flips after a timer', async ({ page }) => {
    await page.setContent(`
      <button role="switch" id="toggle" aria-checked="true"
        onclick="setTimeout(() => this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true')), 300)">Wi-Fi</button>`);
    expect(await perform(await targetOf(page, kind, '#toggle'), { kind: 'uncheck' })).toBeUndefined();
    expect(await page.getAttribute('#toggle', 'aria-checked')).toBe('false');
  });

  test('fails a rejected click on a control a later re-render replaces', async ({ page }) => {
    await page.setContent(`
      <div id="terms"><label><input type="checkbox" id="box" onclick="event.preventDefault();
        setTimeout(() => { document.getElementById('terms').innerHTML = '<label><input type=checkbox id=box>Agree</label>'; }, 300)">Agree</label></div>`);
    expect(await perform(await targetOf(page, kind, '#box'), { kind: 'check' })).toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: 'check clicked the control but its checked state did not change before the control was replaced',
    });
  });

  test('fails a click that left the control as it was', async ({ page }) => {
    await page.setContent('<label><input type="checkbox" id="box" onclick="event.preventDefault()">Locked</label>');
    expect(await perform(await targetOf(page, kind, '#box'), { kind: 'check' }, 500)).toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: 'check clicked the control but its checked state did not change',
    });
  });

  test('refuses to uncheck a radio without clicking it', async ({ page }) => {
    await page.setContent(`${COUNT_CLICKS}<label><input type="radio" name="plan" id="pro" checked>Pro</label>`);
    expect(await perform(await targetOf(page, kind, '#pro'), { kind: 'uncheck' })).toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await clicks(page)).toBe(0);
  });

  test('unchecks an ARIA radio by clicking it, leaving the radio behavior to its script', async ({ page }) => {
    await page.setContent(`
      <div role="radio" id="pro" aria-checked="true" tabindex="0"
        onclick="this.setAttribute('aria-checked', 'false')">Pro</div>`);
    expect(await perform(await targetOf(page, kind, '#pro'), { kind: 'uncheck' })).toBeUndefined();
    expect(await page.getAttribute('#pro', 'aria-checked')).toBe('false');
  });

  test('fails an ARIA radio whose click keeps it checked, naming the radio group', async ({ page }) => {
    await page.setContent('<div role="radio" id="pro" aria-checked="true" tabindex="0">Pro</div>');
    expect(await perform(await targetOf(page, kind, '#pro'), { kind: 'uncheck' }, 500)).toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringContaining('another radio in its group'),
    });
  });

  test('refuses a control that cannot be checked', async ({ page }) => {
    await page.setContent('<button id="go">Go</button>');
    expect(await perform(await targetOf(page, kind, '#go'), { kind: 'check' })).toMatchObject({ code: 'NOT_ACTIONABLE' });
  });
});

describe('a control gone before the click', () => {
  test('stays a retryable stale node: nothing was dispatched', async ({ page }) => {
    await page.setContent('<label><input type="checkbox" id="box">Notify</label>');
    const target = await targetOf(page, 'element', '#box');
    await page.evaluate(() => document.getElementById('box')!.remove());
    expect(await perform(target, { kind: 'check' })).toMatchObject({ code: 'NODE_STALE', retryable: true });
  });
});

describe('a locator that matches another control after the state read', () => {
  test('clicks the control it read, not the one the locator matches now', async ({ page }) => {
    await page.setContent(`
      <label><input type="checkbox" id="first" data-pick>First</label>
      <label><input type="checkbox" id="second">Second</label>`);
    const locator = page.locator('[data-pick]');
    const moved = new Proxy(locator, {
      get(real, property) {
        if (property === 'elementHandle') {
          return async (options?: { timeout?: number }) => {
            const element = await real.elementHandle(options);
            await page.evaluate(() => {
              document.getElementById('first')!.removeAttribute('data-pick');
              document.getElementById('second')!.setAttribute('data-pick', '');
            });
            return element;
          };
        }
        const value: unknown = Reflect.get(real, property);
        return typeof value === 'function' ? value.bind(real) : value;
      },
    });
    expect(await perform({ kind: 'locator', locator: moved }, { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#first')).toBe(true);
    expect(await page.isChecked('#second')).toBe(false);
  });
});

const ELEMENT_PLUS_CSS = `
.el-radio-button{outline:none;display:inline-block;position:relative}
.el-radio-button__original-radio{opacity:0;z-index:-1;outline:none;position:absolute}
.el-radio-button__inner{white-space:nowrap;vertical-align:middle;background:#fff;border:1px solid #dcdfe6;line-height:1;cursor:pointer;display:inline-block;position:relative;padding:8px 15px}
.el-checkbox{cursor:pointer;display:inline-flex;align-items:center;position:relative}
.el-checkbox__input{white-space:nowrap;cursor:pointer;outline:none;display:inline-flex;position:relative}
.el-checkbox__original{opacity:0;z-index:-1;outline:none;width:0;height:0;margin:0;position:absolute}
.el-checkbox__inner{display:inline-block;position:relative;border:1px solid #dcdfe6;width:14px;height:14px;background:#fff;z-index:1}
.el-radio{cursor:pointer;display:inline-flex;align-items:center;position:relative}
.el-radio__input{white-space:nowrap;cursor:pointer;outline:none;display:inline-flex;position:relative}
.el-radio__original{opacity:0;z-index:-1;outline:none;margin:0;position:absolute;top:0;bottom:0;left:0;right:0}
.el-radio__inner{border:1px solid #dcdfe6;border-radius:100%;width:14px;height:14px;background:#fff;position:relative;display:inline-block}
.modal{position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:10}
`;

const ELEMENT_PLUS_CONTROLS = `
<label class="el-radio-button"><input class="el-radio-button__original-radio" type="radio" name="mode" id="install"><span class="el-radio-button__inner">安装</span></label>
<label class="el-radio-button"><input class="el-radio-button__original-radio" type="radio" name="mode" id="remove"><span class="el-radio-button__inner">卸载</span></label>
<label class="el-checkbox"><span class="el-checkbox__input"><input class="el-checkbox__original" type="checkbox" id="agree"><span class="el-checkbox__inner"></span></span><span class="el-checkbox__label">Agree</span></label>
<label class="el-radio"><span class="el-radio__input"><input class="el-radio__original" type="radio" name="size" id="large"><span class="el-radio__inner"></span></span><span class="el-radio__label">Large</span></label>
`;

const ELEMENT_PLUS_PAGE = `<style>${ELEMENT_PLUS_CSS}</style>${ELEMENT_PLUS_CONTROLS}`;

const ELEMENT_PLUS_CASES = [
  ['radio-button', '#install'],
  ['checkbox', '#agree'],
  ['radio', '#large'],
] as const;

const VISUALLY_HIDDEN_PAGE = `<style>
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border-width:0}
.visually-hidden{position:absolute!important;width:1px!important;height:1px!important;padding:0!important;margin:-1px!important;overflow:hidden!important;clip:rect(0,0,0,0)!important;white-space:nowrap!important;border:0!important}
label{display:inline-flex;align-items:center;gap:8px;cursor:pointer}
.track{width:44px;height:24px;border-radius:12px;background:#ccc}
</style>
<label><input type="checkbox" class="sr-only" id="toggle"><div class="track"></div><span>Email notifications</span></label>
<label><input type="checkbox" class="sr-only" id="plain"><span>Plain label</span></label>
<label><input type="radio" name="plan" class="visually-hidden" id="pro"><span>Pro</span></label>`;

const VISUALLY_HIDDEN_CASES = [
  ['Tailwind sr-only toggle switch', '#toggle'],
  ['Tailwind sr-only checkbox in a text label', '#plain'],
  ['Bootstrap visually-hidden radio', '#pro'],
] as const;

describe.each(KINDS)('a control its own label covers, through the %s target', (kind) => {
  test.concurrent.for(ELEMENT_PLUS_CASES)('checks an Element Plus %s', async ([, selector], { page }) => {
    await page.setContent(ELEMENT_PLUS_PAGE);
    expect(await perform(await targetOf(page, kind, selector), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked(selector)).toBe(true);
  });

  test.concurrent.for(ELEMENT_PLUS_CASES)('taps an Element Plus %s', async ([, selector], { page }) => {
    await page.setContent(ELEMENT_PLUS_PAGE);
    expect(await perform(await targetOf(page, kind, selector), { kind: 'tap' })).toBeUndefined();
    expect(await page.isChecked(selector)).toBe(true);
  });

  test.concurrent('unchecks an Element Plus checkbox, and refuses an Element Plus radio without clicking it', async ({ page }) => {
    await page.setContent(`${COUNT_CLICKS}${ELEMENT_PLUS_PAGE}`);
    await page.evaluate(() => {
      for (const id of ['agree', 'large']) (document.getElementById(id) as HTMLInputElement).checked = true;
    });
    expect(await perform(await targetOf(page, kind, '#agree'), { kind: 'uncheck' })).toBeUndefined();
    expect(await page.isChecked('#agree')).toBe(false);
    const before = await clicks(page);
    expect(await perform(await targetOf(page, kind, '#large'), { kind: 'uncheck' })).toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await page.isChecked('#large')).toBe(true);
    expect(await clicks(page)).toBe(before);
  });

  test.concurrent.for(ELEMENT_PLUS_CASES)('still refuses an Element Plus %s under a modal', async ([, selector], { page }) => {
    await page.setContent(`${ELEMENT_PLUS_PAGE}<div class="modal"></div>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, selector), action, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.isChecked(selector)).toBe(false);
    }
  });

  test.concurrent.for(ELEMENT_PLUS_CASES)('waits out a loading mask over an Element Plus %s', async ([, selector], { page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`${ELEMENT_PLUS_PAGE}<div class="modal"></div>
        <script>setTimeout(() => document.querySelector('.modal').remove(), 300)</script>`);
      expect(await perform(await targetOf(page, kind, selector), action)).toBeUndefined();
      expect(await page.isChecked(selector)).toBe(true);
    }
  });

  test.concurrent.for(ELEMENT_PLUS_CASES)('waits for an Element Plus %s in a dialog that opens later', async ([, selector], { page }) => {
    for (const display of ['display:none', 'visibility:hidden']) {
      for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
        await page.setContent(`<style>${ELEMENT_PLUS_CSS}</style><div id="dialog" style="${display}">${ELEMENT_PLUS_CONTROLS}</div>
          <script>setTimeout(() => document.getElementById('dialog').removeAttribute('style'), 300)</script>`);
        expect(await perform(await targetOf(page, kind, selector), action)).toBeUndefined();
        expect(await page.isChecked(selector)).toBe(true);
      }
    }
  });

  test.concurrent.for(VISUALLY_HIDDEN_CASES)('checks and taps a %s through its label', async ([, selector], { page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(VISUALLY_HIDDEN_PAGE);
      expect(await perform(await targetOf(page, kind, selector), action)).toBeUndefined();
      expect(await page.isChecked(selector)).toBe(true);
    }
  });

  test.concurrent('unchecks a Tailwind sr-only toggle switch through its label', async ({ page }) => {
    await page.setContent(VISUALLY_HIDDEN_PAGE);
    await page.evaluate(() => {
      (document.getElementById('toggle') as HTMLInputElement).checked = true;
    });
    expect(await perform(await targetOf(page, kind, '#toggle'), { kind: 'uncheck' })).toBeUndefined();
    expect(await page.isChecked('#toggle')).toBe(false);
  });

  test.concurrent('still refuses a Tailwind sr-only checkbox whose label has a link at its centre, and follows no link', async ({ page }) => {
    await page.setContent(`<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
      <label style="display:inline-block;width:120px;text-align:center"><input type="checkbox" class="sr-only" id="c"><a href="#went">Terms</a></label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#c'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.isChecked('#c')).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('checks a Tailwind sr-only checkbox inside a padded label at its own point, past a link at the label centre', async ({ page }) => {
    await page.setContent(`<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
      <label style="display:inline-block;padding:6px"><input type="checkbox" class="sr-only" id="c">I agree to the <a href="#went">Terms of Service and the Privacy Policy</a></label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.evaluate(() => {
        (document.getElementById('c') as HTMLInputElement).checked = false;
      });
      expect(await perform(await targetOf(page, kind, '#c'), action)).toBeUndefined();
      expect(await page.isChecked('#c')).toBe(true);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('still refuses a Tailwind sr-only checkbox whose label has a link at its centre once its dialog takes pointer events, and follows no link', async ({ page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
        <div id="dialog" style="pointer-events:none"><label style="display:inline-block;width:140px;text-align:center"><input type="checkbox" class="sr-only" id="c"><a href="#went">Terms</a></label></div>
        <script>setTimeout(() => document.getElementById('dialog').style.pointerEvents = '', 300)</script>`);
      expect(await perform(await targetOf(page, kind, '#c'), action, REFUSAL_TIMEOUT_MS * 2)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.isChecked('#c')).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('still refuses a Tailwind sr-only checkbox whose label has a display: contents link at its centre, and follows no link', async ({ page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
        <div id="dialog" style="pointer-events:none"><label style="display:inline-block;width:140px;text-align:center"><input type="checkbox" class="sr-only" id="c"><a href="#went" style="display:contents">Terms</a></label></div>
        <script>setTimeout(() => document.getElementById('dialog').style.pointerEvents = '', 300)</script>`);
      expect(await perform(await targetOf(page, kind, '#c'), action, REFUSAL_TIMEOUT_MS * 2)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.isChecked('#c')).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('still refuses a Tailwind sr-only checkbox whose label has a display: contents link at its centre under a passing overlay, and follows no link', async ({ page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
        <label style="display:inline-block;width:140px;text-align:center"><input type="checkbox" class="sr-only" id="c"><a href="#went" style="display:contents">Terms</a></label>
        <div id="mask" style="position:fixed;inset:0;background:rgba(0,0,0,.3)"></div>
        <script>setTimeout(() => document.getElementById('mask').remove(), 250)</script>`);
      expect(await perform(await targetOf(page, kind, '#c'), action, REFUSAL_TIMEOUT_MS * 2)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.isChecked('#c')).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('still refuses a Tailwind sr-only checkbox whose label has a link in the closed shadow root of another element at its centre, and follows no link', async ({ page }) => {
    await recordClosedRoots(page);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
        <script>if (!customElements.get('my-terms')) customElements.define('my-terms', class extends HTMLElement {
          constructor() { super(); this.attachShadow({ mode: 'closed' }).innerHTML = '<a href="#went">Terms</a>'; } });</script>
        <label style="display:inline-block;width:140px;text-align:center"><input type="checkbox" class="sr-only" id="c"><my-terms></my-terms></label>`);
      expect(await perform(await targetOf(page, kind, '#c'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.isChecked('#c')).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('checks and taps a Tailwind sr-only checkbox through a label holding a light-DOM custom element at its centre', async ({ page }) => {
    await recordClosedRoots(page);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
        <label style="display:inline-block;width:140px;text-align:center"><input type="checkbox" class="sr-only" id="c"><app-toggle><span>Agree</span></app-toggle></label>`);
      expect(await perform(await targetOf(page, kind, '#c'), action)).toBeUndefined();
      expect(await page.isChecked('#c')).toBe(true);
    }
  });

  test.concurrent.for([
    ['radio', 'radio'],
    ['checkbox', 'checkbox'],
  ] as const)('checks and taps a hidden %s through an Element UI label that carries its role', async ([, type], { page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`<label role="${type}" tabindex="0" style="display:inline-block;width:200px"><span><input type="${type}" id="c"
        style="position:absolute;opacity:0;z-index:-1"></span><span>Pro</span></label>`);
      expect(await perform(await targetOf(page, kind, '#c'), action)).toBeUndefined();
      expect(await page.isChecked('#c')).toBe(true);
    }
  });

  test.concurrent.for([
    ['switch', 'switch'],
    ['checkbox', 'checkbox'],
  ] as const)('checks and taps a Tailwind sr-only checkbox through a for label that carries the %s role', async ([, role], { page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
        <input type="checkbox" class="sr-only" id="c"><label for="c" role="${role}" tabindex="0" style="display:inline-block;width:200px">Wi-Fi</label>`);
      expect(await perform(await targetOf(page, kind, '#c'), action)).toBeUndefined();
      expect(await page.isChecked('#c')).toBe(true);
    }
  });

  test.concurrent('checks and taps a Tailwind sr-only checkbox through a label holding an empty light-DOM custom element at its centre', async ({ page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
        <label style="display:inline-flex;justify-content:center;width:200px"><input type="checkbox" class="sr-only" id="c"><toggle-track
          style="display:block;width:40px;height:20px;background:#ccc"></toggle-track></label>`);
      expect(await perform(await targetOf(page, kind, '#c'), action)).toBeUndefined();
      expect(await page.isChecked('#c')).toBe(true);
    }
  });

  test.concurrent('still refuses a hidden checkbox whose label shows a link once a loading mask goes, past a click elsewhere while it waits', async ({ page }) => {
    await page.setContent(`<style>a{display:none}</style><input type="checkbox" id="c" style="display:none">
      <label for="c" style="position:relative;display:inline-block;width:200px;height:40px">Agree<a href="#went" style="position:absolute;inset:0">Terms</a></label>
      <div id="mask" style="position:fixed;inset:0;background:rgba(0,0,0,.3)"></div>
      <script>setTimeout(() => { document.getElementById('mask').remove(); document.querySelector('a').style.display = 'block'; }, 400)</script>`);
    const refused = perform(await targetOf(page, kind, '#c'), { kind: 'tap' }, REFUSAL_TIMEOUT_MS * 2);
    await page.waitForTimeout(150);
    await page.mouse.click(400, 300);
    expect(await refused).toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await page.isChecked('#c')).toBe(false);
    expect(page.url()).not.toContain('#went');
  });

  test.runIf(kind === 'element')('still refuses a hidden checkbox in a closed shadow-DOM label that shows a link while the pointer is on it, and follows no link', async ({ page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`<div id="host"></div>
        <script>window.closedRoot = document.getElementById('host').attachShadow({ mode: 'closed' });
          window.closedRoot.innerHTML = '<style>label:not(:hover) a{display:none}</style><input type="checkbox" id="c" style="display:none">' +
            '<label for="c" style="position:relative;display:inline-block;width:200px;height:40px">Agree<a href="#went" style="position:absolute;inset:0">Terms</a></label>';</script>`);
      const walk = new ElementList(await page.evaluateHandle(() => [(window as unknown as { closedRoot: ShadowRoot }).closedRoot.getElementById('c')!]));
      await page.mouse.move(500, 400);
      expect(await perform({ kind: 'element', element: await walk.at(0) }, action, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.evaluate(() => ((window as unknown as { closedRoot: ShadowRoot }).closedRoot.getElementById('c') as HTMLInputElement).checked)).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent.for([
    ['a loading mask goes', `<style>a{display:none}</style><div id="mask" style="position:fixed;inset:0;background:rgba(0,0,0,.3)"></div>
      <script>setTimeout(() => { document.getElementById('mask').remove(); document.querySelector('a').style.display = 'block'; }, 250)</script>`],
    ['the pointer is on the label', '<style>label:not(:hover) a{display:none}</style>'],
  ] as const)('still refuses a hidden checkbox whose label shows a link at the point once %s, and follows no link', async ([, rest], { page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`<input type="checkbox" id="c" style="display:none">
        <label for="c" style="position:relative;display:inline-block;width:200px;height:40px">Agree<a href="#went" style="position:absolute;inset:0">Terms</a></label>${rest}`);
      await page.mouse.move(500, 400);
      expect(await perform(await targetOf(page, kind, '#c'), action, REFUSAL_TIMEOUT_MS * 2)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.isChecked('#c')).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('still refuses a tap on a hidden checkbox whose label shows a link on hover under an ancestor that stops the click in capture, and follows no link', async ({ page }) => {
    await page.setContent(`<style>label:not(:hover) a{display:none}</style><div id="wrap"><input type="checkbox" id="c" style="display:none">
      <label for="c" style="position:relative;display:inline-block;width:200px;height:40px">Agree<a href="#went" style="position:absolute;inset:0">Terms</a></label></div>
      <script>document.getElementById('wrap').addEventListener('click', (event) => event.stopPropagation(), true)</script>`);
    await page.mouse.move(500, 400);
    expect(await perform(await targetOf(page, kind, '#c'), { kind: 'tap' }, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await page.isChecked('#c')).toBe(false);
    expect(page.url()).not.toContain('#went');
  });

  test.concurrent.for([
    ['hidden by visibility', '<a href="#went" style="position:absolute;inset:0;visibility:hidden">Terms</a>'],
    ['set to pointer-events: none', '<a href="#went" style="position:absolute;inset:0;pointer-events:none">Terms</a>'],
    ['painted over by a span', '<a href="#went" style="position:absolute;inset:0">Terms</a><span style="position:absolute;inset:0;background:#fff">Agree</span>'],
  ] as const)('checks and taps a hidden checkbox through a label whose link at the point is %s', async ([, link], { page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`<input type="checkbox" id="c" style="display:none">
        <label for="c" style="position:relative;display:inline-block;width:200px;height:40px">${link}</label>`);
      expect(await perform(await targetOf(page, kind, '#c'), action)).toBeUndefined();
      expect(await page.isChecked('#c')).toBe(true);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('still refuses a hidden checkbox whose label is itself a button, and runs none of its handler', async ({ page }) => {
    await page.setContent(`<input type="checkbox" id="c" style="display:none">
      <label for="c" role="button" style="display:inline-block;width:200px" onclick="location.hash = 'went'; event.preventDefault()">Agree</label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#c'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.isChecked('#c')).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('still refuses a Tailwind sr-only checkbox whose label holds another checkbox widget at its centre, and changes neither', async ({ page }) => {
    await page.setContent(`<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
      <input type="checkbox" class="sr-only" id="c"><label for="c" style="display:inline-block;width:200px;text-align:center"><span
        role="checkbox" id="other" aria-checked="false" onclick="this.setAttribute('aria-checked', 'true')">Other</span></label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#c'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.isChecked('#c')).toBe(false);
      expect(await page.getAttribute('#other', 'aria-checked')).toBe('false');
    }
  });

  test.concurrent('still refuses a Tailwind sr-only checkbox in a shadow-DOM label with a slotted link at its centre, and follows no link', async ({ page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`<div id="host"><a href="#went">Terms</a></div>
        <script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML =
          '<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>' +
          '<label style="display:inline-block;width:120px;text-align:center"><input type="checkbox" class="sr-only" id="c"><slot></slot></label>';</script>`);
      expect(await perform(await targetOf(page, kind, '#c'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.isChecked('#c')).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.runIf(kind === 'element')('still refuses a Tailwind sr-only checkbox in a closed shadow-DOM label with a display: contents link at its centre, and follows no link', async ({ page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`<div id="host"></div>
        <script>window.closedRoot = document.getElementById('host').attachShadow({ mode: 'closed' });
          window.closedRoot.innerHTML =
            '<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>' +
            '<label style="display:inline-block;width:140px;text-align:center"><input type="checkbox" class="sr-only" id="c"><a href="#went" style="display:contents">Terms</a></label>';</script>`);
      const walk = new ElementList(await page.evaluateHandle(() => [(window as unknown as { closedRoot: ShadowRoot }).closedRoot.getElementById('c')!]));
      expect(await perform({ kind: 'element', element: await walk.at(0) }, action, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.evaluate(() => ((window as unknown as { closedRoot: ShadowRoot }).closedRoot.getElementById('c') as HTMLInputElement).checked)).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('checks a hidden checkbox through a tall label below the fold of a smooth-scrolling page', async ({ page }) => {
    await page.setContent(`<style>html{scroll-behavior:smooth}</style><div style="height:1500px"></div>
      <input type="checkbox" id="c" style="display:none"><label for="c" style="display:block;height:2000px">Agree</label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.evaluate(() => {
        (document.getElementById('c') as HTMLInputElement).checked = false;
        window.scrollTo({ top: 0, behavior: 'instant' });
      });
      expect(await perform(await targetOf(page, kind, '#c'), action)).toBeUndefined();
      expect(await page.isChecked('#c')).toBe(true);
    }
  });

  test.concurrent('still refuses a Tailwind sr-only checkbox placed over a link in its own label, and follows no link', async ({ page }) => {
    await page.setContent(`<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
      <label style="position:relative;display:inline-block;width:260px"><a href="#went">Terms</a> and the rest of the label text<input
        type="checkbox" class="sr-only" id="c" style="left:12px;top:8px"></label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#c'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.isChecked('#c')).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('checks a Tailwind sr-only checkbox through a bordered label at its own centre, not past the border onto a link', async ({ page }) => {
    await page.setContent(`<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
      <label style="position:relative;display:inline-block;border-left:60px solid #ccc"><span style="display:inline-block;width:60px">Accept</span><a
        href="#went">Terms</a><input type="checkbox" class="sr-only" id="c" style="left:20px;top:8px"></label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.evaluate(() => {
        (document.getElementById('c') as HTMLInputElement).checked = false;
      });
      expect(await perform(await targetOf(page, kind, '#c'), action)).toBeUndefined();
      expect(await page.isChecked('#c')).toBe(true);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('checks a Tailwind sr-only checkbox through a label that wraps, whose box centre falls between its lines', async ({ page }) => {
    await page.setContent(`<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
      <div style="width:200px;font:16px monospace">aaaaaaaaaaaaaaaaa <label><input type="checkbox" class="sr-only" id="c">ab cdefghijk</label></div>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.evaluate(() => {
        (document.getElementById('c') as HTMLInputElement).checked = false;
      });
      expect(await perform(await targetOf(page, kind, '#c'), action)).toBeUndefined();
      expect(await page.isChecked('#c')).toBe(true);
    }
  });

  test.concurrent('checks a boxless checkbox through a label that wraps, whose box centre falls between its lines', async ({ page }) => {
    await page.setContent(`<div style="width:200px;font:16px monospace">aaaaaaaaaaaaaaaaa
      <input type="checkbox" style="display:none" id="c"><label for="c">ab cdefghijk</label></div>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.evaluate(() => {
        (document.getElementById('c') as HTMLInputElement).checked = false;
      });
      expect(await perform(await targetOf(page, kind, '#c'), action)).toBeUndefined();
      expect(await page.isChecked('#c')).toBe(true);
    }
  });

  test.concurrent.for([
    [
      'a boxless checkbox through a label taller than the viewport',
      '<input type="checkbox" style="display:none" id="c"><label for="c" style="display:block;height:2000px">Agree</label>',
    ],
    [
      'a boxless checkbox through a label taller than its scroll box',
      `<div style="height:200px;overflow:auto"><input type="checkbox" style="display:none" id="c"><label for="c"
        style="display:block;height:600px">Agree</label></div>`,
    ],
    [
      'a Tailwind sr-only checkbox through a label taller than the viewport',
      `<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
        <label style="display:block;height:2000px"><input type="checkbox" class="sr-only" id="c">Agree</label>`,
    ],
    [
      'a Tailwind sr-only checkbox through an inline label that starts at the end of a line',
      `<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
        <div style="width:120px;font:16px monospace">aaaaaaaaaaaaa<label><input type="checkbox" class="sr-only" id="c"><wbr>Agree</label></div>`,
    ],
    [
      "a boxless checkbox through a fixed label outside its parent's overflow box",
      `<div style="overflow:hidden;width:100px;height:40px"><input type="checkbox" style="display:none" id="c"><label for="c"
        style="position:fixed;left:300px;top:200px">Agree</label></div>`,
    ],
    [
      "a boxless checkbox through a fixed label outside a size-contained parent's overflow box",
      `<div style="overflow:hidden;contain:size;width:100px;height:40px"><input type="checkbox" style="display:none" id="c"><label
        for="c" style="position:fixed;left:300px;top:200px">Agree</label></div>`,
    ],
    [
      "a boxless checkbox through an absolute label outside a static parent's overflow box",
      `<div style="overflow:auto;width:100px;height:40px"><input type="checkbox" style="display:none" id="c"><label for="c"
        style="position:absolute;left:300px;top:200px">Agree</label></div>`,
    ],
    [
      'a boxless checkbox through a label in an overflow box a transform scales',
      `<div style="transform:scale(2);transform-origin:0 0"><div style="overflow:hidden;width:200px"><input type="checkbox"
        style="display:none" id="c"><label for="c" style="display:inline-block;margin-left:130px">Agree</label></div></div>`,
    ],
    [
      "a boxless checkbox through a fixed label a will-change parent's overflow box clips",
      `<div style="will-change:transform;overflow:hidden;width:100px;height:40px"><input type="checkbox" style="display:none" id="c"><label
        for="c" style="position:fixed;display:block;left:50px;top:0;width:300px">Agree</label></div>`,
    ],
    [
      "a boxless checkbox through a fixed label a backdrop-filter parent's overflow box clips",
      `<div style="backdrop-filter:blur(1px);overflow:hidden;width:100px;height:40px"><input type="checkbox" style="display:none" id="c"><label
        for="c" style="position:fixed;display:block;left:50px;top:0;width:300px">Agree</label></div>`,
    ],
    [
      'a boxless checkbox through a label in a fixed dialog under a will-change wrapper with an overflow box',
      `<div style="will-change:transform;overflow:hidden;width:200px;height:100px"><div style="position:fixed;left:20px;top:20px;width:500px">
        <input type="checkbox" style="display:none" id="c"><label for="c" style="display:block">Agree</label></div></div>`,
    ],
    [
      'a boxless checkbox through a label a paint-contained parent clips',
      `<div style="contain:paint;width:100px;height:40px"><input type="checkbox" style="display:none" id="c"><label for="c"
        style="display:block;margin-left:60px;width:300px">Agree</label></div>`,
    ],
  ] as const)('checks and taps %s, at a point a click can reach', async ([, markup], { page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(markup);
      expect(await perform(await targetOf(page, kind, '#c'), action)).toBeUndefined();
      expect(await page.isChecked('#c')).toBe(true);
    }
  });

  test.concurrent.for([
    ['inside a label that wraps it', '<label><input type="checkbox" id="c" style="width:20px;height:20px;pointer-events:none">Agree</label>'],
    ['with a separate label', '<input type="checkbox" id="c" style="width:20px;height:20px;pointer-events:none"><label for="c">Agree</label>'],
  ] as const)('checks and taps a full-size checkbox with pointer-events: none %s through the label', async ([, markup], { page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(markup);
      expect(await perform(await targetOf(page, kind, '#c'), action)).toBeUndefined();
      expect(await page.isChecked('#c')).toBe(true);
    }
  });

  test.concurrent('checks and taps a checkbox moved off screen inside its label through the label', async ({ page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent('<label><input type="checkbox" id="c" style="position:absolute;left:-9999px">Agree</label>');
      expect(await perform(await targetOf(page, kind, '#c'), action)).toBeUndefined();
      expect(await page.isChecked('#c')).toBe(true);
    }
  });

  test.concurrent.for([
    ['a boxless checkbox', "<input type=checkbox style=display:none id=c><label for=c style='display:block;width:300px'>Agree</label>"],
    [
      'a clipped checkbox whose centre the outer page cuts',
      "<label style='display:block;position:relative;width:300px'>Agree<input type=checkbox id=c style='position:absolute;left:250px;top:0;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)'></label>",
    ],
  ] as const)('checks %s through a label in a frame at a point the outer page does not clip', async ([, frameMarkup], { page }) => {
    await page.setContent(`<div style="overflow:clip;width:100px;height:60px"><iframe style="width:400px;height:60px;border:0"
      srcdoc="${frameMarkup}"></iframe></div>`);
    const frame = page.frameLocator('iframe');
    await frame.locator('label').waitFor();
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#c', frame), action)).toBeUndefined();
      expect(await frame.locator('#c').isChecked()).toBe(action.kind === 'check');
    }
  });

  test.concurrent('checks through a label in a scaled frame at the point it tested, past a link left of it', async ({ page }) => {
    await page.setContent(`<iframe style="width:400px;height:60px;border:0;transform:scale(2);transform-origin:0 0"
      srcdoc="<input type=checkbox style=display:none id=c><label for=c style='display:block;position:relative;width:300px;height:40px'>Agree<a
        href='#went' style='position:absolute;left:50px;top:0;width:50px;height:40px'></a></label>"></iframe>`);
    const frame = page.frameLocator('iframe');
    await frame.locator('label').waitFor();
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#c', frame), action)).toBeUndefined();
      expect(await frame.locator('#c').isChecked()).toBe(action.kind === 'check');
      expect(page.frames()[1]?.url()).not.toContain('#went');
    }
  });

  test.concurrent('keeps the click offset of a label that widens after it is picked, off a link it did not test', async ({ page }) => {
    await page.setContent(`<input type="checkbox" style="display:none" id="c"><label for="c" id="l"
      style="display:block;position:relative;width:300px;height:40px">Agree<a href="#went"
      style="position:absolute;left:280px;top:0;width:40px;height:40px"></a></label>`);
    await page.evaluate(() => {
      const label = document.getElementById('l') as HTMLLabelElement;
      label.checkVisibility = (options) => {
        label.style.width = '300px';
        setTimeout(() => {
          label.style.width = '600px';
        }, 0);
        return Element.prototype.checkVisibility.call(label, options);
      };
    });
    expect(await perform(await targetOf(page, kind, '#c'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#c')).toBe(true);
    expect(page.url()).not.toContain('#went');
  });

  test.concurrent('checks through a label in a frame at the viewport when no observer reports and the page clock is paused', async ({ page }) => {
    await page.clock.install();
    await page.setContent(`<iframe style="width:400px;height:60px;border:0"
      srcdoc="<input type=checkbox style=display:none id=c><label for=c style='display:block;width:300px'>Agree</label>"></iframe>`);
    const frame = page.frameLocator('iframe');
    await frame.locator('label').waitFor();
    await page.clock.pauseAt(Date.now() + 60_000);
    await frame.locator('label').evaluate((label) => {
      const view = label.ownerDocument.defaultView as Window & typeof globalThis;
      view.IntersectionObserver = class {
        observe(): void {}
        disconnect(): void {}
      } as unknown as typeof IntersectionObserver;
    });
    expect(await perform(await targetOf(page, kind, '#c', frame), { kind: 'check' })).toBeUndefined();
    expect(await frame.locator('#c').isChecked()).toBe(true);
  });

  test.concurrent('checks a visible one-pixel checkbox whose only label is hidden as itself', async ({ page }) => {
    await page.setContent(`
      <label for="c" style="display:none">C</label>
      <input type="checkbox" id="c" style="width:1px;height:1px;margin:0">`);
    expect(await perform(await targetOf(page, kind, '#c'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#c')).toBe(true);
  });

  test.concurrent('still refuses a radio whose label covers it from outside the label box', async ({ page }) => {
    await page.setContent(`
      <label style="display:inline-block;width:60px;height:20px">Pick<input type="radio" id="r"
        style="position:absolute;left:200px;top:100px;opacity:0;z-index:-1"><span
        style="position:absolute;left:190px;top:90px;width:40px;height:40px;background:#fff"></span></label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#r'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('intercepts pointer events'),
      });
      expect(await page.isChecked('#r')).toBe(false);
    }
  });

  test.concurrent.for([
    ['in a page zoomed to 2', 'zoom:2'],
    ['in a page scaled by 2', 'transform:scale(2);transform-origin:0 0'],
  ] as const)('checks and taps a visually hidden checkbox %s through its label', async ([, style], { page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`<div style="${style}"><label style="display:inline-flex;gap:8px"><input type="checkbox" id="c"
        style="position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)"><span>Agree</span></label></div>`);
      expect(await perform(await targetOf(page, kind, '#c'), action)).toBeUndefined();
      expect(await page.isChecked('#c')).toBe(true);
    }
  });

  test.concurrent('checks a Tailwind sr-only checkbox through a label set apart from it, at the label centre', async ({ page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
        <input type="checkbox" class="sr-only" id="c"><span style="display:inline-block;width:80px"></span><label for="c">Agree</label>`);
      expect(await perform(await targetOf(page, kind, '#c'), action)).toBeUndefined();
      expect(await page.isChecked('#c')).toBe(true);
    }
  });

  test.concurrent('waits for the label of a Tailwind sr-only checkbox to take pointer events, then checks through it', async ({ page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`<style>.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
        <div id="dialog" style="pointer-events:none"><label style="display:inline-flex;gap:8px"><input type="checkbox" class="sr-only" id="c"><span>Agree</span></label></div>
        <script>setTimeout(() => document.getElementById('dialog').style.pointerEvents = '', 300)</script>`);
      expect(await perform(await targetOf(page, kind, '#c'), action)).toBeUndefined();
      expect(await page.isChecked('#c')).toBe(true);
    }
  });

  test.concurrent('checks a boxless checkbox through its first visible label, past a hidden one', async ({ page }) => {
    await page.setContent(`
      <input type="checkbox" id="c" style="display:none">
      <label for="c" style="display:none">A</label>
      <label for="c">B</label>`);
    expect(await perform(await targetOf(page, kind, '#c'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#c')).toBe(true);
  });

  test.concurrent('checks a boxless checkbox past a label hidden by visibility, which keeps its box', async ({ page }) => {
    await page.setContent(`
      <input type="checkbox" id="c" style="display:none">
      <label for="c" style="visibility:hidden">A</label>
      <label for="c">B</label>`);
    expect(await perform(await targetOf(page, kind, '#c'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#c')).toBe(true);
  });

  test.concurrent('still refuses a radio under a link in its own label, and follows no link', async ({ page }) => {
    await page.setContent(`<style>${ELEMENT_PLUS_CSS}</style>
      <label class="el-radio-button"><input class="el-radio-button__original-radio" type="radio" name="mode" id="install">
        <a href="#went" class="el-radio-button__inner">安装</a></label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#install'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('intercepts pointer events'),
      });
      expect(await page.isChecked('#install')).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('still refuses a boxless checkbox whose visible label has a link at its centre', async ({ page }) => {
    await page.setContent(`
      <input type="checkbox" id="c" style="display:none">
      <label for="c" style="display:inline-block"><a href="#went">Terms</a></label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#c'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('not visible'),
      });
      expect(await page.isChecked('#c')).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('still refuses an Element Plus radio-button a disabled fieldset holds', async ({ page }) => {
    await page.setContent(`<style>${ELEMENT_PLUS_CSS}</style><fieldset disabled>${ELEMENT_PLUS_CONTROLS}</fieldset>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#install'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('not enabled'),
      });
      expect(await page.isChecked('#install')).toBe(false);
    }
  });

  test.concurrent('still refuses a boxless checkbox whose every label is hidden', async ({ page }) => {
    await page.setContent(`
      <input type="checkbox" id="c" style="display:none">
      <label for="c" style="display:none">A</label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#c'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: `${action.kind} did not become actionable in time: the control and its labels are not visible`,
      });
      expect(await page.isChecked('#c')).toBe(false);
    }
  });

  test.concurrent('still refuses a disabled Element Plus radio-button', async ({ page }) => {
    await page.setContent(ELEMENT_PLUS_PAGE.replace('id="install"', 'id="install" disabled'));
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#install'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.isChecked('#install')).toBe(false);
    }
  });

  test.concurrent('checks an Element Plus radio-button inside a shadow root', async ({ page }) => {
    await page.setContent(`<div id="host"></div><script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(ELEMENT_PLUS_PAGE)};
    </script>`);
    expect(await perform(await targetOf(page, kind, '#install'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#install')).toBe(true);
  });
});

describe('a checkbox or radio an observation lists over no box', () => {
  test.concurrent('takes a tap on its listed node, so the walk lists none a tap cannot reach', async ({ page }) => {
    await page.setContent(`<style>${ELEMENT_PLUS_CSS}</style>
      <label class="el-checkbox"><span class="el-checkbox__input"><input class="el-checkbox__original" type="checkbox" id="agree"><span class="el-checkbox__inner"></span></span><span class="el-checkbox__label">Agree</span></label>
      <label class="el-checkbox"><span class="el-checkbox__input"><input class="el-checkbox__original" type="radio" id="small"><span class="el-checkbox__inner"></span></span><span class="el-checkbox__label">Small</span></label>
      <label style="display:contents"><input class="el-checkbox__original" type="checkbox" id="contents"><span class="el-checkbox__inner"></span>Contents</label>
      <label class="el-checkbox"><span class="el-checkbox__input"><input class="el-checkbox__original" type="checkbox" id="terms"><span class="el-checkbox__inner"></span></span><span class="el-checkbox__label">Accept <a href="#went">the Terms and Conditions</a></span></label>`);
    let nextId = 1;
    const published = new Published();
    try {
      const { tree } = await captureDocument(
        {
          testIdAttribute: 'data-testid', base64Transfer: true,
          site: undefined,
          reserveIds: (count) => { const first = nextId; nextId += count; return first; },
          commit: published.commit,
        },
        page,
        { framePath: [], budget: 100, deadline: Date.now() + 10_000, signal: new AbortController().signal },
      );
      const nodes: SemanticNode[] = [];
      const walk = (node: SemanticNode): void => {
        nodes.push(node);
        for (const child of node.children ?? []) walk(child);
      };
      walk(tree);
      const listed = nodes.filter((node) => node.role === 'checkbox' || node.role === 'radio');
      expect(listed.map((node) => node.name)).toEqual(['Agree', 'Small']);
      for (const node of listed) {
        const element = await published.element(node.ref.id);
        expect(await element.evaluate((input) => input.getBoundingClientRect().width), node.name ?? '').toBe(0);
        expect(await perform({ kind: 'element', element }, { kind: 'tap' }), node.name ?? '').toBeUndefined();
        expect(await element.evaluate((input) => (input as HTMLInputElement).checked), node.name ?? '').toBe(true);
      }
      const text = nodes.find((node) => node.text === 'Contents');
      expect(text).toBeDefined();
      expect(await perform({ kind: 'element', element: await published.element(text!.ref.id) }, { kind: 'tap' })).toBeUndefined();
      expect(await page.isChecked('#contents')).toBe(true);
    } finally {
      published.dispose();
    }
  });
});

describe('a scroll into view of a locator that never stops moving', () => {
  test('names its timeout in whole milliseconds', async ({ page }) => {
    await page.setContent(
      '<style>@keyframes s{from{margin-left:0}to{margin-left:200px}}</style>'
        + '<div style="height:3000px"></div><button style="animation: s 0.1s infinite alternate">Move</button>',
    );
    const error = await perform({ kind: 'locator', locator: page.locator('button') }, { kind: 'scrollIntoView' }, 1500);
    expect(error?.message).toMatch(
      /^scrollIntoView did not become actionable in time: locator\.scrollIntoViewIfNeeded: Timeout \d+ms exceeded\. element is not stable/,
    );
  });
});

describe('a tap on a locator that never appears', () => {
  test('fails NOT_ACTIONABLE within one deadline, as a plain click does', async ({ page }) => {
    await page.setContent('<p>Nothing to tap</p>');
    const started = Date.now();
    const error = await perform({ kind: 'locator', locator: page.locator('#missing') }, { kind: 'tap' });
    expect(Date.now() - started).toBeLessThan(3500);
    expect(error).toMatchObject({ code: 'NOT_ACTIONABLE', retryable: false });
    expect(error?.message).toMatch(/^tap did not become actionable in time: .*Timeout \d+ms exceeded/);
    const remainingMs = Number(error?.message.match(/Timeout (\d+)ms exceeded/)?.[1]);
    expect(remainingMs).toBeGreaterThan(1500);
    expect(remainingMs).toBeLessThanOrEqual(2000);
    expect(error?.message).toContain("waiting for locator('#missing')");
  });
});

describe('a selectOption for an option the select does not have', () => {
  test('names the missing option and keeps the call log, in real Chromium', async ({ page }) => {
    await page.setContent('<select id="country"><option>Germany</option><option>France</option></select>');
    const target: ActionTarget = { kind: 'locator', locator: page.locator('#country') };
    const missing = await perform(target, { kind: 'selectOption', value: 'Poland' }, REFUSAL_TIMEOUT_MS);
    expect(missing).toMatchObject({ code: 'NOT_ACTIONABLE', retryable: false });
    expect(missing?.message).toMatch(/^selectOption found no option labeled "Poland": .*Timeout \d+ms exceeded/s);
    expect(missing?.message).toContain('did not find some options');
    await page.setContent('<select id="late" disabled><option>Germany</option></select>');
    void page.evaluate(() => setTimeout(() => ((document.getElementById('late') as HTMLSelectElement).disabled = false), 150));
    const late = await perform({ kind: 'locator', locator: page.locator('#late') }, { kind: 'selectOption', value: 'Poland' }, 1000);
    expect(late?.message).toMatch(/^selectOption found no option labeled "Poland": /);
    await page.setContent('<select id="country"><option>Germany</option><option>France</option></select>');
    expect(await perform(target, { kind: 'selectOption', value: 'France' }, REFUSAL_TIMEOUT_MS)).toBeUndefined();
  });
});

describe('a control its own label covers, inside a frame', () => {
  test.concurrent('checks an Element Plus radio-button', async ({ page }) => {
    await page.setContent(`<p>Outer</p><iframe srcdoc="${ELEMENT_PLUS_PAGE.replaceAll('"', '&quot;')}"></iframe>`);
    const locator = page.frameLocator('iframe').locator('#install');
    expect(await perform({ kind: 'locator', locator }, { kind: 'check' })).toBeUndefined();
    expect(await locator.isChecked()).toBe(true);
  });
});

describe('an action cancelled while its stand-in read is in flight', () => {
  test.concurrent.for(KINDS)('clicks nothing through the %s target', async (kind, { page }) => {
    for (const [selector, action] of [['#install', { kind: 'tap' }], ['#install', { kind: 'check' }], ['#plain', { kind: 'tap' }]] as const) {
      await page.setContent(`${ELEMENT_PLUS_PAGE}<input type="checkbox" id="plain">`);
      const target = await targetOf(page, kind, selector);
      await page.evaluate(() => setTimeout(() => { const until = Date.now() + 400; while (Date.now() < until); }, 0));
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('cancelled')), 100);
      await expect(
        dispatchLocatorAction(target, action, { timeoutMs: 2000, signal: controller.signal }, () => {
          throw new Error('no second target');
        }),
      ).rejects.toThrow('cancelled');
      expect(await page.isChecked(selector)).toBe(false);
    }
  });
});

const ENGINES = [
  { name: 'Chromium', options: {}, installed: true },
  { name: 'WebKit', options: { browser: 'webkit' }, installed: existsSync(webkit.executablePath()) },
] as const;

describe.each(ENGINES)('a box the app checks while the check waits for it, in $name', ({ options, installed }) => {
  let worker: AnyWorker | undefined;
  let opened: OpenedHandle | undefined;
  beforeAll(async () => {
    if (!installed) return;
    ({ worker } = await startWorker(options));
    opened = await openHandle(worker);
  }, 60_000);
  afterAll(async () => {
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  });

  it.skipIf(!installed)('clicks nothing, so the state the app set stays', async () => {
    const { handle } = opened!;
    await handle.navigate({ url: 'about:blank' }, call());
    const shown = await testPage(handle);
    await shown.setContent('<input type="checkbox" id="box" disabled onchange="window.saved = this.checked">');
    const [box] = await handle.locate({ kind: 'custom', type: 'selector', value: '#box' }, call());
    await shown.evaluate(() => {
      setTimeout(() => {
        const loaded = document.querySelector<HTMLInputElement>('#box')!;
        loaded.checked = true;
        loaded.disabled = false;
      }, 300);
    });
    await handle.perform(box!.ref, { kind: 'check' }, call({ timeoutMs: 5000 }));
    expect(await shown.evaluate(() => [document.querySelector<HTMLInputElement>('#box')!.checked, Reflect.get(window, 'saved') ?? null])).toEqual([true, null]);
  });
});
