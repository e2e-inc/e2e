/**
 * A retryable NODE_STALE on locate is not an empty screen: absence matchers
 * keep polling, and a wait that never sees a readable capture fails with
 * LOCATOR_NOT_FOUND and the engine's reason.
 */

import { describe, expect as vexpect, it } from 'vitest';
import { EngineError, type SemanticNode } from '@e2e-dev/core/lib/engine/index';
import { expect } from '../../src/expect/index.ts';
import { screenOver } from '../helpers/screen-over.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { useFakeTime } from '../helpers/fake-time.ts';

useFakeTime();

const back: SemanticNode = { ref: { id: 'back', revision: '' }, role: 'button', name: 'Back' };
const UNREADABLE = 'insufficient foreground app content';

function unreadable(): never {
  throw new EngineError('NODE_STALE', UNREADABLE, { retryable: true });
}

/** A screen whose locate throws NODE_STALE until `readableAfterCalls`, then finds `back`. Each call site owns the counter. */
async function screenUntilReadable(readableAfterCalls: number, timeoutMs: number) {
  let calls = 0;
  const { screen } = await screenOver({
    locate: () => {
      calls += 1;
      if (calls < readableAfterCalls) unreadable();
      return [back];
    },
    observe: () => snapshot([back]),
    timeoutMs,
  });
  return { locator: screen.getByRole('button', { name: 'Back' }), calls: () => calls };
}

/** A screen whose every locate throws NODE_STALE. Each call site owns the deadline. */
async function unreadableScreen(timeoutMs: number) {
  const { screen } = await screenOver({
    locate: unreadable,
    observe: () => snapshot([]),
    timeoutMs,
  });
  return screen.getByRole('button', { name: 'Back' });
}

describe('absence matchers on a retryable NODE_STALE locate', () => {
  it('does not pass toHaveCount(0) while the node is on a screen that has not been read yet', async () => {
    const { locator, calls } = await screenUntilReadable(3, 5_000);
    await vexpect(expect(locator).toHaveCount(0, { timeout: 5_000 })).rejects.toMatchObject({ code: 'ASSERTION_FAILED' });
    vexpect(calls()).toBeGreaterThanOrEqual(3);
  });

  it('does not pass toBeHidden while the node is on a screen that has not been read yet', async () => {
    const { locator, calls } = await screenUntilReadable(3, 5_000);
    await vexpect(expect(locator).toBeHidden({ timeout: 5_000 })).rejects.toMatchObject({ code: 'ASSERTION_FAILED' });
    vexpect(calls()).toBeGreaterThanOrEqual(3);
  });

  it('fails toHaveCount(0) with LOCATOR_NOT_FOUND and the unreadable reason when no readable capture arrives', async () => {
    const locator = await unreadableScreen(400);
    await vexpect(expect(locator).toHaveCount(0, { timeout: 400 })).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      message: vexpect.stringContaining(UNREADABLE),
    });
  });

  it('fails toBeHidden with LOCATOR_NOT_FOUND and the unreadable reason when no readable capture arrives', async () => {
    const locator = await unreadableScreen(400);
    await vexpect(expect(locator).toBeHidden({ timeout: 400 })).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      message: vexpect.stringContaining(UNREADABLE),
    });
  });

  it('keeps toBeVisible polling through NODE_STALE and passes once the screen is readable', async () => {
    const { locator, calls } = await screenUntilReadable(3, 5_000);
    await expect(locator).toBeVisible({ timeout: 5_000 });
    vexpect(calls()).toBeGreaterThanOrEqual(3);
  });
});
