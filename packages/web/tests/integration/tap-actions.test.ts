import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorAction } from '@e2e-dev/core/engine';
import { openDomPage, type DomPage } from '../helpers/dom-page.ts';
import { call } from '../helpers/harness.ts';
import { selectorNode } from '../helpers/locators.ts';

let page: DomPage;

beforeAll(async () => {
  page = await openDomPage();
});

afterAll(async () => {
  await page?.close();
});

const LOG_CLICKS = `<script>
  window.events = [];
  document.addEventListener('click', (event) => window.events.push('click:' + event.detail + (event.shiftKey ? '+shift' : '')), true);
  document.addEventListener('dblclick', () => window.events.push('dblclick'), true);
</script>`;

function events(): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { events: string[] }).events);
}

function multiTap(selector: string, options: Omit<Extract<LocatorAction, { kind: 'multiTap' }>, 'kind'>): Promise<void> {
  return page.act(selectorNode(selector), { kind: 'multiTap', ...options });
}

describe('multiTap', () => {
  it('clicks count times as one sequence, as a triple click does', async () => {
    await page.setContent(`<button id="go">Go</button>${LOG_CLICKS}`);
    await multiTap('#go', { count: 3 });
    expect(await events()).toEqual(['click:1', 'click:2', 'dblclick', 'click:3']);
  });

  it('selects a whole paragraph with a triple click', async () => {
    await page.setContent('<p id="para">Three little words and more</p><p>Next paragraph</p>');
    await multiTap('#para', { count: 3 });
    expect((await page.evaluate(() => window.getSelection()?.toString() ?? '')).trim()).toBe('Three little words and more');
  });

  it('holds the modifiers for every click', async () => {
    await page.setContent(`<button id="go">Go</button>${LOG_CLICKS}`);
    await multiTap('#go', { count: 4, modifiers: ['Shift'] });
    expect(await events()).toEqual(['click:1+shift', 'click:2+shift', 'dblclick', 'click:3+shift', 'click:4+shift']);
  });
});

describe('tap', () => {
  it('refuses a form-associated custom button and its text while its fieldset is disabled, then clicks it once enabled', async () => {
    await page.setContent(`<fieldset disabled id="set"><save-button id="save" tabindex="0"><span id="label">Save</span></save-button></fieldset><script>
      window.events = [];
      customElements.define('save-button', class extends HTMLElement {
        static formAssociated = true;
        constructor() {
          super();
          this.attachInternals().role = 'button';
          this.addEventListener('click', () => window.events.push(this.matches(':disabled') ? 'click while disabled' : 'click'));
        }
      });
    </script>`);
    for (const selector of ['#save', '#label']) {
      const [target] = await page.locate(selectorNode(selector));
      await expect(page.handle.perform(target!.ref, { kind: 'tap' }, call({ timeoutMs: 500 })), selector).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('it is disabled'),
      });
    }
    await page.evaluate(() => void ((document.getElementById('set') as HTMLFieldSetElement).disabled = false));
    await page.act(selectorNode('#label'), { kind: 'tap' });
    expect(await events()).toEqual(['click']);
  });

  it('clicks a link with an empty box of its own through the content it paints, scrolled into view, but not through content it clips', async () => {
    const tile = '<span style="display:block;width:60px;height:40px;background:teal">Tile</span>';
    await page.setContent(`
      <a id="float" href="#float"><span><span style="float:left">${tile}</span></span></a><div style="clear:both"></div>
      <a id="placed" href="#placed"><span style="position:absolute;top:100px;z-index:1">${tile}</span></a>
      <a id="clipped" href="#clipped" style="display:inline-block;width:0;height:0;overflow:hidden">${tile}</a>
      <div style="position:relative;height:3000px"><a id="below" href="#below"><span style="position:absolute;bottom:0">${tile}</span></a></div>`);
    for (const id of ['float', 'placed', 'below']) {
      await page.act(selectorNode(`#${id}`), { kind: 'tap' });
      expect(await page.evaluate(() => location.hash)).toBe(`#${id}`);
    }
    const [clipped] = await page.locate(selectorNode('#clipped'));
    await expect(page.handle.perform(clipped!.ref, { kind: 'tap' }, call({ timeoutMs: 500 }))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
  });
});
