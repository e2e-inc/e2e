import { Linter } from 'eslint';
import { expect, it } from 'vitest';
import plugin from '@e2e-dev/eslint-plugin';

const filename = 'tests/cart.e2e.js';

function lint(source: string, rules: Linter.RulesRecord = {}) {
  const messages = new Linter().verify(source, [plugin.configs.recommended, { rules }], { filename });
  return messages.map(({ ruleId, line, message }) => [line, ruleId ?? message]);
}

it('resolves imported and extended tests without crossing shadowed bindings', () => {
  expect(lint(`import { createTest as create, expect as check } from 'e2e';
    const run = create(config).extend({});
    const { describe: group } = run;
    group.only('cart', () => {
      run.only('adds', () => check(1).toBe(1));
      run.skip('removes', () => {});
      run('saved', { skip: 'offline' }, () => {});
    });
    function helper(run, check) { run.only('x', () => {}); check(false); }
  `)).toEqual([[4, 'e2e/no-focused-tests'], [5, 'e2e/no-focused-tests'], [6, 'e2e/no-skipped-tests'], [7, 'e2e/no-skipped-tests']]);
});

it('checks the effective title path, including normalized text and inner target overrides', () => {
  expect(lint(`import { describe, test } from 'e2e';
    describe('cart', { targets: ['desktop'] }, () => {
      test.todo('café');
      test('cafe\\u0301', { targets: ['phone'] }, () => expect(1));
      test.todo('cafe\\u0301');
    });
    test.todo('café');
    test('buy', { platforms: ['ios'] }, () => expect(1));
    test('buy', { platforms: ['android'] }, () => expect(1));
    test.todo('   ');
    test.todo('bad\\0title');
    test.todo('${'e\u0301'.repeat(256)}');
    test.todo('${'é'.repeat(257)}');
    describe('cart', { targets: ['phone'] }, () => test.todo('payment'));
    describe('cart', { targets: ['desktop'] }, () => test.todo('refund'));
    test.each([1, 2])('fixed', (n) => expect(n));
    test.each([1, 2])('constant 100%%', (n) => expect(n));
  `)).toEqual([
    [5, 'e2e/no-duplicate-titles'], [10, 'e2e/valid-title'], [11, 'e2e/valid-title'], [13, 'e2e/valid-title'],
    [15, 'e2e/no-duplicate-titles'], [16, 'e2e/no-duplicate-titles'], [17, 'e2e/no-duplicate-titles'],
  ]);
});

it('distinguishes serial group modifiers from runtime conditions and rejects mode', () => {
  expect(lint(`import { test, describe, afterEach } from 'e2e';
    test.setup('auth', { sessions: ['auth'] }, () => { test.fail(true); });
    afterEach(() => { test.skip(false); test.fixme(); });
    describe('cart', { serial: true }, () => {
      test.skipIf(dev)('adds', () => expect(1));
      test('removes', { fail: 'bug' }, () => expect(1));
      test('lists', () => { test.skip(dev, 'local'); expect(1); });
    });
    test.todo('later', () => {});
    describe.configure({ mode: 'serial' });
    describe('legacy', { mode: 'serial' }, () => test('add', { retries: 1 }, () => expect(1)));
  `, { 'e2e/no-skipped-tests': 'off' })).toEqual([
    [2, 'e2e/valid-test-modifiers'], [3, 'e2e/valid-test-modifiers'], [5, 'e2e/valid-test-modifiers'],
    [6, 'e2e/valid-test-modifiers'], [9, 'e2e/valid-test-modifiers'], [10, 'e2e/valid-test-modifiers'],
    [11, 'e2e/valid-test-modifiers'],
  ]);
});

it('checks dependencies and use across tuple fixtures, hooks and row-based tests', () => {
  expect(lint(`import { test as base } from '@e2e-dev/mobile';
    const test = base.extend({
      good: async ({ app }, provide) => provide(app),
      chained: async ({}, use) => { await use(1).finally(cleanup); },
      combined: async ({}, use) => { await Promise.all([use(1)]); },
      delegated: async ({}, use) => { await withDatabase(use); },
      raced: async ({}, use) => { await Promise.race([use(1), timeout]); },
      missing: async ({}, use) => { await setup(); },
      early: [async ({}, use) => { use(1); }, { auto: true }],
      worker: async (fixtures, use) => { await use(fixtures.foo); },
    });
    test.beforeEach((...args) => prepare(args));
    const pairs = [[1,2]];
    const pair = [1, 2];
    test.each(pairs)('sum', (x, y) => expect(x + y));
    test.each([...pairs])('spread %s', (x, y) => expect(x + y));
    test.each([pair])('single %s', (x, y) => expect(x + y));
    test.each(pairs)('total', (x, y, fixtures) => expect(fixtures));
    test.for([[1,2]])('pair', (row, { screen }) => expect(row));
    test('cart', ({ screen, ...rest }) => expect(rest));
    test.beforeEach(({ [key]: x }) => prepare(x));
    import { rows } from './cases.js';
    test.each(rows)('imported %s', (x, y) => expect(x + y));
    test.each([[1], [2, 3]])('ragged %s', (x, y) => expect(x));
    test.each(loadRows())('rest %s', (...args) => expect(args));
  `)).toEqual([7, 8, 9, 10, 12, 18, 20, 21, 25].map((line) => [line, 'e2e/valid-fixtures']));
});

it('keeps collection, nested helpers and conditional assertions separate', () => {
  expect(lint(`import { test, describe, expect } from 'e2e';
    expect(true);
    describe('cart', () => {
      expect.soft(false);
      function helper() { expect(true); }
      test.beforeEach(() => expect(true));
      test('empty', () => {});
      test('checkout', async ({ agent }) => {
        if (flag) await agent.assert('finished');
        switch (mode) { case 1: expect.soft(true); }
        return flag ? expect(1) : helper();
      });
      test('poll', async () => await expect.poll(read).toBe(1));
      test.skipIf(true)('disabled', () => {});
      test.runIf(false)('disabled too', () => {});
    });
  `)).toEqual([
    [2, 'e2e/no-standalone-expect'], [4, 'e2e/no-standalone-expect'], [7, 'e2e/expect-expect'],
    [9, 'e2e/no-conditional-expect'], [10, 'e2e/no-conditional-expect'], [11, 'e2e/no-conditional-expect'],
    [14, 'e2e/no-skipped-tests'], [15, 'e2e/no-skipped-tests'],
  ]);
});

it('applies configured assertions and the conditional skip policy', () => {
  expect(lint(`import { test } from 'e2e';
    test.skipIf(dev)('cart', () => { test.skip(offline, 'offline'); checks.total(); });
  `, {
    'e2e/expect-expect': ['error', { assertFunctionNames: ['checks.total'] }],
    'e2e/no-skipped-tests': ['error', { allowConditional: false }],
  })).toEqual([[2, 'e2e/no-skipped-tests'], [2, 'e2e/no-skipped-tests']]);
});

it('reports floating e2e promises while allowing synchronous checks and consumed promises', () => {
  expect(lint(`import { test, expect } from 'e2e';
    test('cart', async ({ screen, app, request }) => {
      const cart = screen.getByTestId('cart');
      app.open();
      request.post('/api/seed');
      cart.click();
      expect.soft(cart).not.toBeVisible();
      expect.poll(read).toEqual(1);
      expect(request()).resolves.toBe(true);
      test.step('checkout', async () => {});
      expect(2).toEqual(2);
      await Promise.all([cart.tap(), screen.reload()]);
      return expect(cart).toHaveText('done');
    });
  `)).toEqual([4, 5, 6, 7, 8, 9, 10].map((line) => [line, 'e2e/missing-await']));
});

it('removes lazy awaits without removing action awaits and recommends a retrying matcher', () => {
  const result = new Linter().verifyAndFix(`import { test, expect } from 'e2e';
    test('open', async ({ screen }) => {
      const btn = await screen.getByRole('button').first();
      await btn.tap();
      expect(await btn.isVisible()).toBe(false);
      return await
        btn.last();
    });
  `, plugin.configs.strict, { filename });
  expect(result.output).toContain('const btn = screen.getByRole');
  expect(result.output).toContain('await btn.tap()');
  expect(result.output).toContain('return btn.last()');
  expect(result.messages).toMatchObject([{ ruleId: 'e2e/prefer-web-first-assertions', message: expect.stringContaining('toBeHidden') }]);
});

it('distinguishes timer sleeps from a yield, a shadowed import and a capped event wait', () => {
  expect(lint(`import { setTimeout as wait, scheduler } from 'node:timers/promises';
    await wait(100);
    await scheduler.wait(delay);
    await new Promise(resolve => setTimeout(() => resolve(), 100));
    await wait(0);
    function helper(wait) { wait(100); }
    await new Promise(resolve => { emitter.once('done', resolve); setTimeout(resolve, 500); });
  `)).toEqual([[2, 'e2e/no-test-sleep'], [3, 'e2e/no-test-sleep'], [4, 'e2e/no-test-sleep']]);
});

it('checks placeholders only on methods that accept params and allows extra or dynamic keys', () => {
  expect(lint(`import { unique as fresh } from 'e2e';
    const name = fresh('Ada');
    await agent.act('enter {name}', { params: { name, extra: 1 } });
    await agent.act('enter {name}', { params: { ...values } });
    await agent.act('enter {name}');
    await agent.assert('entered {name}');
    await agent.waitFor('saved ' + name.value);
    await agent.extract(\`get \${name.value}\`, { schema });
    await agent.waitFor('saved {name}');
    fresh('   ');
  `)).toEqual([
    [5, 'e2e/valid-agent-params'], [6, 'e2e/valid-agent-params'], [7, 'e2e/no-agent-interpolation'],
    [8, 'e2e/no-agent-interpolation'], [9, 'e2e/valid-agent-params'], [10, 'e2e/valid-agent-params'],
  ]);
});

it('tracks secret values into logs and metadata while allowing credentials as params', () => {
  expect(lint(`import { credentials, secrets, test } from 'e2e';
    const demo = credentials.user('demo');
    const key = secrets.get('api');
    console.log(demo.password);
    JSON.stringify({ key });
    const message = \`got \${key}\`;
    const label = 'password: ' + credentials.user('demo').password;
    test('auth', { tags: [key] }, async ({ agent }) => {
      await agent.assert('logged in', { params: { password: demo.password } });
      console.log(demo.username);
    });
  `)).toEqual([4, 5, 6, 7, 8].map((line) => [line, 'e2e/no-secret-leak']));
});

it('allows dependency-free fixture parameters but still reports empty bindings', () => {
  const source = `import { test } from 'e2e';
    export const run = test.extend({ cart: async ({}, use) => { await use('x'); } });`;
  for (const preset of [plugin.configs.recommended, plugin.configs.strict]) {
    const linter = new Linter();
    expect(linter.verify(source, preset, { filename })).toEqual([]);
    expect(linter.verify('const {} = fixture;', preset, { filename })).toMatchObject([{ ruleId: 'no-empty-pattern', severity: 2 }]);
  }
});

it('follows calls through local helpers in either declaration order and respects shadowing', () => {
  expect(lint(`import { test, expect } from 'e2e';
    const verify = function (value) { expect.soft(value).toBe(true); };
    test('checkout', ({ agent, screen }) => complete(scenario, { agent, screen }));
    function complete(scenario, fixtures) { return finish(fixtures); }
    const finish = ({ screen }) => verify(screen.ready);
    function check() { return expect.poll(read).toBe(1); }
    test('poll', () => check());
    test('shadow', () => { const check = () => load(); return check(); });
    test('unused', () => { function unused() { expect(1); } });
    test('recursive', () => repeat());
    function repeat() { if (retry()) repeat(); }
  `)).toEqual([8, 9, 10].map((line) => [line, 'e2e/expect-expect']));
});

it('allows runtime skips only in guarded branches under the default policy', () => {
  const source = `import { test } from 'e2e';
    function guard(reason) {
      if (reason !== undefined) test.skip(true, reason);
      reason ? test.fixme('broken') : run();
      switch (reason) { case 'offline': test.skip(); }
      if (pending) test.skip('pending');
      test.skip(true, reason);
      test.skip();
    }
    if (offline) test('cart', () => test.fixme(true, 'offline'));
    test.skip(true, 'always');
    test.skipIf(true)('disabled', () => {});
  `;
  expect(lint(source)).toEqual([7, 8, 10, 11, 12].map((line) => [line, 'e2e/no-skipped-tests']));
  expect(lint(source, { 'e2e/no-skipped-tests': ['error', { allowConditional: false }] }))
    .toEqual([3, 4, 5, 6, 7, 8, 10, 11, 12].map((line) => [line, 'e2e/no-skipped-tests']));
});

it('checks options on serial groups and their members independently', () => {
  expect(lint(`import { test, describe, expect } from 'e2e';
    describe('cart', { serial: true, retries: 1, trace: 'on', parallel: true }, () => {
      test('adds', {
        retries: 0,
        video: 'off',
        trace: 'off',
        session: 'a',
        sessions: ['a'],
        platforms: ['web'],
        targets: ['desktop'],
        only: false,
      }, () => expect(1));
      describe('nested', { serial: true }, () => {});
      describe('fan out', { parallel: true }, () => {});
      describe('ordered', { parallel: false }, () => {});
      describe('late', () => describe.configure({ parallel: true }));
      test('lists', { timeout: 1000 }, () => expect(1));
    });
  `)).toEqual([2, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 16].map((line) => [line, 'e2e/valid-test-modifiers']));
});

it('suggests awaiting screen actions in async contexts and flags pauses even when awaited', () => {
  const messages = new Linter().verify(`async function inspect({ screen: page }) {
    page.pause();
    page.debug();
    page.waitForURL('/cart');
    page.waitForLoadState();
    page.evaluate(read);
    const cart = page.frameLocator('#cart').getByTestId('buy');
    await page.pause();
    player.pause();
    page.back();
    page.keyboard.press('Enter');
    page.keyboard.insertText('Ada');
    cart.scrollIntoView();
    cart.isVisible();
    app.restart();
    session.save('auth');
    element.pause();
    cart.pause();
  }
  function sync(screen) { screen.reload(); }`, plugin.configs.recommended, { filename });
  expect(messages.filter(({ ruleId }) => ruleId === 'e2e/no-screen-pause')).toMatchObject([
    { line: 2, severity: 2, message: expect.stringContaining('PAUSE_UNAVAILABLE') }, { line: 8 },
  ]);
  const floating = messages.filter(({ ruleId }) => ruleId === 'e2e/missing-await');
  expect(floating.map(({ line, suggestions }) => [line, suggestions?.[0]?.fix.text])).toEqual([
    [2, 'await '], [3, 'await '], [4, 'await '], [6, 'await '], [10, 'await '], [11, 'await '],
    [12, 'await '], [13, 'await '], [14, 'await '], [16, 'await '], [20, undefined],
  ]);
});

it('does not guess locators from variable names on non-screen objects', () => {
  const source = `async function helper(row, target, inputs, element) {
    await screen.evaluate(() => document.querySelectorAll('button').forEach((button) => button.click()));
    for (const input of inputs) input.focus();
    target.close();
    row.clear();
    element.pause();
    const first = await row.first();
    const filtered = await target.filter(pred);
    return [first, filtered];
  }`;
  const result = new Linter().verifyAndFix(source, plugin.configs.strict, { filename });
  expect(result.output).toBe(source);
  expect(result.messages).toEqual([]);
});

it('limits within and count to locators and recommends attribute presence or absence for null', () => {
  const result = new Linter().verifyAndFix(`async function check(screen) {
    const loc = await screen.within(panel);
    await scheduler.within(deadline);
    expect(await loc.getAttribute('a')).toBe(null);
    expect(await loc.getAttribute('b')).not.toEqual(null);
    expect(await loc.getAttribute('c')).toBeNull();
    expect(await loc.textContent()).toBe(null);
    expect(await loc.textContent()).toBeUndefined();
    expect(await loc.inputValue()).toEqual(null);
    expect(await loc.inputValue()).toBe(undefined);
    expect(await loc.inputValue()).toBeNull();
    expect(await db.count()).toBe(5);
    expect(await loc.count()).toBe(5);
    expect(await db.filter(query).count()).toBe(5);
  }`, plugin.configs.strict, { filename });
  expect(result.output).toContain('const loc = screen.within(panel)');
  expect(result.output).toContain('await scheduler.within(deadline)');
  expect(result.messages).toMatchObject([
    { line: 4, message: expect.stringContaining('.not.toHaveAttribute(') },
    { line: 5, message: expect.stringContaining('expect(locator).toHaveAttribute(') },
    { line: 6, message: expect.stringContaining('.not.toHaveAttribute(') },
    { line: 13, message: expect.stringContaining('.toHaveCount(') },
  ]);
});

it('flags per-run inputs only for actions and rejects reserved unique placeholders', () => {
  expect(lint(`import { unique } from 'e2e';
    import crypto from 'node:crypto';
    const id = crypto.randomUUID();
    await agent.act('enter', { params: {
      id,
      time: Date.now(),
      price: Math.random(),
      nonce: crypto.randomBytes(6).toString('hex'),
      date: new Date().toISOString(),
      label: unique('cart-' + id), epoch: new Date(0).toISOString(),
    } });
    await agent.assert('saved', { params: { id } });
    await agent.waitFor('saved', { params: { id } });
    await agent.extract('read {id}', { schema });
    unique('order {{param:id}}');
  `)).toEqual([5, 6, 7, 8, 9, 15].map((line) => [line, 'e2e/valid-agent-params']));
});

it('suggests preserving replay slots only for actions and leaves plain values intact under --fix', () => {
  const source = `import { unique } from 'e2e';
    const id = unique('abc');
    const label = id.value;
    await agent.act('enter {id} and {name}', { params: { id: id.value, name: unique('Ada').value } });
    await agent.assert('saved {id}', { params: { id: id.value } });
    await agent.waitFor('loaded {id}', { params: { id: id.value } });
    await screen.getByLabel('Name').fill(label);
  `;
  const result = new Linter().verifyAndFix(source, plugin.configs.strict, { filename });
  expect(result.output).toBe(source);
  expect(result.messages.map(({ line, ruleId, suggestions }) => {
    const fix = suggestions?.[0]?.fix;
    return [line, ruleId, fix && source.slice(...fix.range), fix?.text];
  })).toEqual([
    [4, 'e2e/valid-agent-params', '.value', ''],
    [4, 'e2e/valid-agent-params', '.value', ''],
  ]);
});

it('flags expect.poll wrappers around locator reads while allowing side effects and non-locators', () => {
  const messages = new Linter().verify(`import { test, expect } from 'e2e';
    test('billing', async ({ screen }) => {
      const plan = screen.getByTestId('plan');
      await expect.poll(() => screen.getByRole('heading', 'Tasks').isVisible()).toBe(true);
      await expect.poll(() => plan.textContent(), { timeout: 5000 }).toBe('Pro');
      await expect.poll(async () => { return await plan.getAttribute('readonly'); }).not.toBeNull();
      await expect.poll(() => plan.count()).toEqual(2);
      await expect.poll(() => plan.textContent()).toEqual(expect.stringContaining('Pro'));
      await expect.poll(() => plan.textContent()).toEqual(expect.any(String));
      await expect.poll(() => plan.textContent(), { intervals: [100] }).toBe('Pro');
      await expect.poll(() => plan.textContent(), { interval: 25 }).toBe('Pro');
      await expect.poll(async () => { await refresh(); return plan.textContent(); }).toBe('Pro');
      await expect.poll(() => db.isVisible()).toBe(true);
      await expect.poll(() => cache.count()).toBe(1);
    });
  `, plugin.configs.strict, { filename });
  expect(messages.map(({ line, ruleId, message }) => [line, ruleId, message])).toEqual([
    [4, 'e2e/prefer-web-first-assertions', expect.stringContaining('toBeVisible(...) directly instead of polling isVisible()')],
    [5, 'e2e/prefer-web-first-assertions', expect.stringContaining('toHaveText(...) directly instead of polling textContent()')],
    [6, 'e2e/prefer-web-first-assertions', expect.stringContaining('toHaveAttribute(...) directly instead of polling getAttribute()')],
    [7, 'e2e/prefer-web-first-assertions', expect.stringContaining('toHaveCount(...) directly instead of polling count()')],
    [8, 'e2e/prefer-web-first-assertions', expect.stringContaining('toContainText(...) directly instead of polling textContent()')],
  ]);
});

it('allows balanced if/else and ternary assertions while flagging one-sided conditionals', () => {
  expect(lint(`import { test, expect } from 'e2e';
    test('cross-platform', async ({ agent, platform, screen }) => {
      if (platform === 'ios') {
        await expect(screen.getByTestId('a')).toBeVisible();
      } else {
        await expect(screen.getByTestId('b')).toBeVisible();
      }
      if (platform === 'ios') {
        await test.step('ios', async () => { await expect(screen.getByTestId('a')).toBeVisible(); });
      } else {
        await test.step('other', async () => { await expect(screen.getByTestId('b')).toBeVisible(); });
      }
      if (platform === 'ios') {
        await agent.assert('ios layout');
      } else if (platform === 'android') {
        await expect(screen.getByTestId('android')).toBeVisible();
      } else {
        await expect(screen.getByTestId('web')).toBeVisible();
      }
      await (platform === 'ios' ? expect(screen.getByTestId('a')).toBeSelected() : expect(screen.getByTestId('b')).toBeChecked());
      if (platform === 'ios') {
        if (!ready) return;
        await expect(screen.getByTestId('a')).toBeVisible();
      } else {
        await expect(screen.getByTestId('b')).toBeVisible();
      }
      if (platform === 'ios') {
        await expect(screen.getByTestId('only-ios')).toBeVisible();
      }
      if (platform === 'ios') {
        await expect(screen.getByTestId('missing-else')).toBeVisible();
      } else if (platform === 'android') {
        await expect(screen.getByTestId('missing-else-2')).toBeVisible();
      }
      if (platform === 'ios') {
        if (ready) expect(1).toBe(1);
      } else {
        expect(2).toBe(2);
      }
      if (platform === 'ios') {
        await expect(screen.getByTestId('x')).toBeVisible();
      } else {
        log();
      }
      ready && expect(3).toBe(3);
    });
  `)).toEqual([23, 25, 28, 31, 33, 36, 38, 41, 45].map((line) => [line, 'e2e/no-conditional-expect']));
});

it('handles spread options, empty skips, logical branches, aliased queries and array params', () => {
  expect(lint(`import { test, expect, unique } from 'e2e';
    const flags = { only: false };
    test('spread', { only: true, ...flags }, () => expect(1));
    test('empty skip', { skip: '' }, () => {});
    const disabled = test.skipIf(true);
    disabled('aliased skip', () => {});
    test('logical', async ({ screen, agent }) => {
      offline && test.skip('offline');
      ready && expect(1).toBe(1);
      const { getByRole } = screen;
      const button = getByRole('button');
      button.click();
      const prompt = \`enter \${name}\`;
      await agent.act(prompt);
      await agent.act('enter {ids}', { params: { ids: [String(Date.now()), unique(String(Date.now()))] } });
    });
  `)).toEqual([
    [4, 'e2e/expect-expect'],
    [6, 'e2e/no-skipped-tests'],
    [9, 'e2e/no-conditional-expect'],
    [12, 'e2e/missing-await'],
    [14, 'e2e/no-agent-interpolation'],
    [15, 'e2e/valid-agent-params'],
  ]);
});
