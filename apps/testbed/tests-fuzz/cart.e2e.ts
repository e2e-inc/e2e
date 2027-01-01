import { expect } from 'e2e';
import { test } from 'e2e/experimental/fuzz';

test.fuzz('The cart stays healthy', {
  url: '/fuzz.html',
  seed: process.env.FUZZ_SEED ?? '64',
  steps: 30,
  allow: [{ url: /^\/fuzz\.html$/ }],
  inputs: {
    Quantity: fc => fc.integer({ min: -1, max: 99 }),
    'Gift message': fc => fc.constantFrom('Thank you!', '', 'Happy birthday!'),
  },
  invariants: {
    noCrash: true,
    noConsoleErrors: true,
    noStuckLoading: '500ms',
    backGoesBack: true,
    custom: async ({ screen }) => {
      const total = screen.getByTestId('cart-total');
      if (await total.isVisible()) await expect(total).not.toHaveText(/NaN|-/);
    },
  },
});
