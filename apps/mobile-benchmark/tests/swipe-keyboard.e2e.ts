/**
 * `locator.swipe()` on a list while the soft keyboard is up: the swipe runs
 * in the part of the list above the keyboard instead of failing where the
 * gesture lands under it (e2e-inc/e2e#2864).
 */

import { expect, openScenario, test } from './fixtures.ts';

test('swipe a results list while the keyboard is up', async ({ app, device, screen }) => {
  await openScenario({ app, device, screen }, 'Debounced Search');
  await screen.getByTestId('search-input').fill('e');
  await expect(screen.getByTestId('result-Echo Environment')).toBeVisible();
  await screen.getByTestId('search-results').swipe({ direction: 'up' });
});
