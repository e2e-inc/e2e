import { randomUUID } from 'node:crypto';
import { test } from '@e2e-dev/mobile';
import { expect } from 'e2e';

test('sends a message with the keyboard open', async ({ app, screen }) => {
  await app.open();
  const draft = screen.getByTestId('message');
  const button = screen.locator('role=button id=send enabled=true hittable=true');
  const id = randomUUID();
  const prompt = `Hello ${id}`;
  await draft.fill(prompt);
  await expect(draft).toHaveValue(prompt);

  const send = screen.aboveKeyboard(button);
  await send.tap();
  await expect(draft).toHaveValue('');
  await expect(screen.getByText(`Hello back ${id}`)).toBeVisible();
});
