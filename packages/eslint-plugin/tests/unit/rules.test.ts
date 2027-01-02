import { Linter } from 'eslint';
import { expect, it } from 'vitest';
import plugin from '@e2e-dev/eslint-plugin';

const filename = 'tests/cart.e2e.js';

function lint(source: string) {
  return new Linter().verify(source, [plugin.configs.recommended], { filename }).map(({ ruleId, line, message }) => [line, ruleId ?? message]);
}

it('flags focused e2e tests and groups without crossing shadowed or third-party bindings', () => {
  expect(lint(`import { createTest as create } from 'e2e';
    import { test as vitest } from 'vitest';
    const run = create(config).extend({});
    const { describe: group } = run;
    group.only('cart', () => {
      run.only('adds', () => {});
      run('saved', { only: true }, () => {});
    });
    vitest.only('unit', () => {});
    function helper(run) { run.only('x', () => {}); }
  `)).toEqual([
    [5, 'e2e/no-focused-tests'],
    [6, 'e2e/no-focused-tests'],
    [7, 'e2e/no-focused-tests'],
  ]);
});

it('flags screen.pause only on e2e screen fixtures', () => {
  expect(lint(`import { test } from '@e2e-dev/web';
    test('debug', async ({ screen: page }) => {
      await page.pause();
      await page.getByRole('button').pause();
    });
    function media(screen) { screen.pause(); }
  `)).toEqual([[3, 'e2e/no-screen-pause']]);
});

it('flags one-shot locator reads without flagging non-locator objects or null text checks', () => {
  const messages = new Linter().verify(`import { test } from '@e2e-dev/web';
    import { expect } from 'e2e';
    test('assertions', async ({ screen }) => {
      const btn = screen.getByRole('button');
      expect(await btn.isVisible()).toBe(false);
      expect(await btn.getAttribute('disabled')).toBeNull();
      expect(await btn.textContent()).toContain('Save');
      expect(await btn.count()).toBe(2);
      expect(await btn.textContent()).toBeNull();
      expect(await service.isVisible()).toBe(true);
      expect(await db.count()).toBe(5);
      await expect(btn).toBeVisible();
    });
  `, plugin.configs.recommended, { filename });
  expect(messages.map(({ line, ruleId, message }) => [line, ruleId, message])).toEqual([
    [5, 'e2e/prefer-web-first-assertions', expect.stringContaining('toBeHidden')],
    [6, 'e2e/prefer-web-first-assertions', expect.stringContaining('not.toHaveAttribute')],
    [7, 'e2e/prefer-web-first-assertions', expect.stringContaining('toContainText')],
    [8, 'e2e/prefer-web-first-assertions', expect.stringContaining('toHaveCount')],
  ]);
});

it('checks agent instruction interpolation, missing placeholders, and unwrapped unique values', () => {
  expect(lint(`import { test } from '@e2e-dev/web';
    import { unique } from 'e2e';
    test('agent', async ({ agent }) => {
      const id = unique('Ada');
      const prompt = \`enter \${id.value}\`;
      await agent.act('enter {id}', { params: { id, extra: 1 } });
      await agent.act('enter {id}', { params: { ...values } });
      await agent.act(prompt);
      await agent.waitFor('saved ' + id.value);
      await agent.act('enter {id}');
      await agent.act('enter {id}', { params: { id: id.value } });
      await agent.assert('saved {id}', { params: { id: id.value } });
      await agent.extract(\`read \${id.value} {schema}\`, { schema });
    });
  `)).toEqual([
    [8, 'e2e/valid-agent-params'],
    [9, 'e2e/valid-agent-params'],
    [10, 'e2e/valid-agent-params'],
    [11, 'e2e/valid-agent-params'],
  ]);
});

it('distinguishes wall-clock sleeps from yields, shadowed imports, and capped event waits', () => {
  expect(lint(`import { setTimeout as wait, scheduler } from 'node:timers/promises';
    await wait(100);
    await scheduler.wait(delay);
    await new Promise((resolve) => setTimeout(() => resolve(), 100));
    await wait(0);
    function helper(wait) { wait(100); }
    await new Promise((resolve) => { emitter.once('done', resolve); setTimeout(resolve, 500); });
  `)).toEqual([
    [2, 'e2e/no-test-sleep'],
    [3, 'e2e/no-test-sleep'],
    [4, 'e2e/no-test-sleep'],
  ]);
});
