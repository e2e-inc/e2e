/**
 * Locators on a page with more elements than an observation lists (the
 * engines cap one at a few thousand nodes): a locate reads every element,
 * so one deep in the page is found, and an element that is not there reads
 * as absent, so `toBeHidden()` and `toHaveCount(0)` pass rather than
 * waiting out their timeout.
 */

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content } from './helpers.ts';

/**
 * One read of all 60,000 items takes seconds on a slow CI runner (a BiDi
 * locate reads the whole page every time), longer than the action timeout a
 * bare `count()` gets; these checks are about what is found, not how fast.
 */
const READ_ALL_MS = 30_000;

/** A page of 60,000 list items. */
const LARGE = content(`
  <ul id="list"></ul>
  <script>
    const list = document.getElementById('list');
    for (let i = 0; i < 60000; i++) list.appendChild(document.createElement('li')).textContent = 'item ' + i;
  </script>
`);

test.describe('locators on a large page', () => {
  test('a missing element counts zero and is hidden', async ({ screen, context }) => {
    await context.goto(LARGE);
    await expect(screen.locator('#missing')).toBeHidden({ timeout: READ_ALL_MS });
    await expect(screen.locator('#missing')).toHaveCount(0, { timeout: READ_ALL_MS });
    await expect(screen.locator('.missing', { within: screen.locator('#list') })).toHaveCount(0, { timeout: READ_ALL_MS });
  });

  test('an element past the first 50,000 is found', async ({ screen, context }) => {
    await context.goto(LARGE);
    await expect(screen.locator('li')).toHaveCount(60_000, { timeout: READ_ALL_MS });
    await expect(screen.locator('li').nth(55_000)).toHaveText('item 55000', { timeout: READ_ALL_MS });
    await expect(screen.getByText('item 59999', { exact: true })).toBeVisible({ timeout: READ_ALL_MS });
    await expect(screen.getByRole('listitem').last()).toHaveText('item 59999', { timeout: READ_ALL_MS });
  });

  test('a screen query with no match reads absent at once', async ({ screen, context }) => {
    await context.goto(LARGE);
    await expect(screen.getByText('no such item')).toBeHidden({ timeout: READ_ALL_MS });
    await expect(screen.getByText('no such item')).toHaveCount(0, { timeout: READ_ALL_MS });
    await expect(screen.getByRole('button')).toHaveCount(0, { timeout: READ_ALL_MS });
  });
});
