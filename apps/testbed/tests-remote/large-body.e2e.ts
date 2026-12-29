import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content } from '../tests/helpers.ts';

const SIZE = 2 * 1024 * 1024;

test('sets a 2 MiB file from memory', async ({ screen }) => {
  await screen.navigate(content('<input type=file>'));
  await screen.locator('input').setInputFiles({ name: 'large.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(SIZE, 7) });
  expect(await screen.evaluate("() => document.querySelector('input').files[0].size")).toBe(SIZE);
});
