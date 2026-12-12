import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content } from './helpers.ts';

const LOGGER = content(`<title>Console</title>
<button onclick="console.log('state', { a: 1 }); console.log('%cstack', 'color: red', 'extra'); console.log('https://example.com/%d0%bf'); document.getElementById('status').textContent = 'Logged'">Log</button>
<p id="status" role="status">Idle</p>`);

test.describe('console output of the page', () => {
  test('keeps the browser open after console calls with more or fewer arguments than format specifiers', async ({ app, screen }) => {
    await app.open(LOGGER);
    await screen.getByRole('button', 'Log').tap();
    await expect(screen.getByRole('status')).toHaveText('Logged');

    await app.open(LOGGER);
    await expect(screen.getByRole('status')).toHaveText('Idle');
  });
});
