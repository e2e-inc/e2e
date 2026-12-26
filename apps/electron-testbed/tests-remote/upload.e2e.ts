import { test } from '@e2e-dev/electron';
import { expect } from 'e2e';

test('runs the build the runner uploaded', async ({ app, screen }) => {
  const stamp = process.env.E2E_REMOTE_STAMP;
  expect(stamp, 'E2E_REMOTE_STAMP names the build').toBeTruthy();
  await app.open();
  await expect(screen.getByTestId('build')).toHaveText(`build ${stamp}`);
});
