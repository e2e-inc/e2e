/**
 * A retryable NODE_STALE on locate is not an empty screen: absence matchers
 * keep polling, and a wait that never sees a readable capture fails with
 * the engine's unreadable reason.
 */

import { describe, expect as vexpect, it } from 'vitest';
import { EngineError, type SemanticNode } from '@e2e-dev/core/lib/engine/index';
import { sleep, withTimeout } from '@e2e-dev/core/lib/internal/time';
import { expect } from '../../src/expect/index.ts';
import { screenOver } from '../helpers/screen-over.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { useFakeTime } from '../helpers/fake-time.ts';

useFakeTime();

const back: SemanticNode = { ref: { id: 'back', revision: '' }, role: 'button', name: 'Back' };
const UNREADABLE = 'insufficient foreground app content';

function unreadable(): never {
  const cause = new EngineError('ENGINE_FAILURE', UNREADABLE, { retryable: false });
  throw new EngineError('NODE_STALE', UNREADABLE, { retryable: true, cause });
}

type ScreenLocator = Awaited<ReturnType<typeof unreadableScreen>>;

const ABSENCE = [
  ['toHaveCount(0)', (locator: ScreenLocator) => expect(locator).toHaveCount(0, { timeout: 5_000 })],
  ['toBeHidden', (locator: ScreenLocator) => expect(locator).toBeHidden({ timeout: 5_000 })],
] as const;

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
  it.each(ABSENCE)('does not pass %s while the node is on a screen that has not been read yet', async (_name, run) => {
    const { locator, calls } = await screenUntilReadable(3, 5_000);
    await vexpect(run(locator)).rejects.toMatchObject({ code: 'ASSERTION_FAILED' });
    vexpect(calls()).toBeGreaterThanOrEqual(3);
  });

  it.each([
    ['toHaveCount(0)', (locator: ScreenLocator) => expect(locator).toHaveCount(0, { timeout: 400 })],
    ['toBeHidden', (locator: ScreenLocator) => expect(locator).toBeHidden({ timeout: 400 })],
  ] as const)('fails %s with the unreadable reason when no readable capture arrives', async (_name, run) => {
    const locator = await unreadableScreen(400);
    await vexpect(run(locator)).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      message: vexpect.stringContaining(UNREADABLE),
    });
  });

  it.each([
    ['toBeVisible', (locator: ScreenLocator) => expect(locator).toBeVisible({ timeout: 110 })],
    ['toHaveCount(0)', (locator: ScreenLocator) => expect(locator).toHaveCount(0, { timeout: 110 })],
    ['toBeHidden', (locator: ScreenLocator) => expect(locator).toBeHidden({ timeout: 110 })],
  ] as const)('%s keeps the unreadable reason when each capture takes about half the timeout', async (_name, run) => {
    const { screen } = await screenOver({
      locate: async (_expression, call) => {
        await withTimeout(sleep(55), call.timeoutMs, () => new EngineError('OPERATION_TIMEOUT', 'operation timed out', { retryable: false }));
        unreadable();
      },
      observe: () => snapshot([]),
      timeoutMs: 110,
    });
    await vexpect(run(screen.getByRole('button', { name: 'Back' }))).rejects.toMatchObject({
      code: vexpect.stringMatching(/^(LOCATOR_NOT_FOUND|ENGINE_FAILURE)$/),
      message: vexpect.stringContaining(UNREADABLE),
    });
  });
});
