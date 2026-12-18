import { test } from '@e2e-dev/mobile';
import { expect } from 'e2e';

test('sends a message with the keyboard open', async ({ app, screen }) => {
  await app.open();
  const draft = screen.getByTestId('message');
  const send = screen.locator('role=button id=send enabled=true hittable=true');
  await draft.fill('Hello');
  await expect(draft).toHaveValue('Hello');

  await expect.poll(async () => {
    const before = await screen.keyboard.bounds();
    const box = await send.boundingBox();
    const after = await screen.keyboard.bounds();
    if (!before || !after || before.y !== after.y) throw new Error('Expected a stable, open keyboard');
    if (!box || box.width <= 0 || box.height <= 0) throw new Error('Expected Send to have bounds');
    return box.y + box.height - after.y;
  }).toBeLessThanOrEqual(0);

  await send.tap();
  await expect(draft).toHaveValue('');
  await expect(screen.getByText('Hello back')).toBeVisible();
});
