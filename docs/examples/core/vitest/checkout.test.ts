import { afterAll, beforeAll, expect, test } from 'vitest';
import { launch, type Host } from '@e2e-dev/core';
import { createAgent } from '@e2e-dev/core/agent';
import { web, type Browser } from '@e2e-dev/web/engine';
import { gateway } from 'ai';

let host: Host<{ browser: Browser }> | undefined;

beforeAll(async () => {
  host = await launch(web(), {
    app: { url: 'http://127.0.0.1:3000' },
    handleSignals: false,
  });
});

afterAll(async () => {
  await host?.close();
});

test('applies a coupon', async ({ signal, task }) => {
  await using session = await host!.newSession({ signal });
  const agent = createAgent(session, {
    model: gateway('anthropic/claude-sonnet-5-5'),
    cache: { dir: '.e2e/cache' },
  });

  await session.app.open('/products/A-1001');
  await agent.act('add the item to the cart and apply SAVE10', {
    cacheKey: task.name,
  });
  await session.screen.getByRole('button', /pay now/i).waitFor();
  const total = await session.screen.getByTestId('order-total').textContent();
  expect(total).toContain('$90');
});
