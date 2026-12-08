/**
 * Locators on a page with more elements than an engine's locate reads at
 * once (`@e2e-dev/bidi` reads at most 50,000): an element that is not there
 * reads as absent, so `toBeHidden()` and `count() === 0` pass rather than
 * waiting out their timeout.
 */

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content } from './helpers.ts';

/** A page of 60,000 list items. */
const LARGE = content(`
  <ul id="list"></ul>
  <script>
    const list = document.getElementById('list');
    for (let i = 0; i < 60000; i++) list.appendChild(document.createElement('li')).textContent = 'item ' + i;
  </script>
`);

test.describe('locators on a large page', () => {
  test('a missing element counts zero and is hidden', async ({ browser }) => {
    await browser.goto(LARGE);
    await expect(browser.locator('#missing')).toBeHidden({ timeout: 3_000 });
    await expect(browser.locator('#missing')).toHaveCount(0, { timeout: 3_000 });
    expect(await browser.locator('#missing').count()).toBe(0);
    await expect(browser.locator('.missing', { within: browser.locator('#list') })).toHaveCount(0, { timeout: 3_000 });
  });
});
