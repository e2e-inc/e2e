import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { tool } from 'ai';
import { z } from 'zod';
import { parseReplay, serializeReplay, type ReplayRecording } from '@e2e-dev/core/lib/cache/replay-file';
import { EngineError } from '@e2e-dev/core/engine';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { TestError } from '@e2e-dev/core/lib/internal/errors';
import type { StepCacheInfo } from '@e2e-dev/core/lib/run/steps';
import { builtInAgent, defineTool } from '../../src/agent/public.ts';
import { defineService, expect as e2eExpect, test, type E2EConfig } from '../../src/index.ts';
import { checkAndPass, codingModel, conclude, runCode, type StepScript } from '../helpers/coding-model.ts';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { editReplay, onlyReplay, replayFiles } from '../helpers/replay-files.ts';
import { ReplayTraces } from '../helpers/replay-trace.ts';
import { createProject, runExisting, webTarget, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';
import type { ScriptedNode } from '../helpers/scripted-scene.ts';
import { startShopApp, type ShopApp } from '../helpers/shop-app.ts';

let app: ShopApp;
let project: FixtureProject | undefined;
let traces: ReplayTraces;

beforeAll(async () => {
  app = await startShopApp();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  traces = new ReplayTraces();
  Object.assign(app.state, { payLabel: 'Pay now', payAnswer: 'confirmed', discount: 0 });
});

afterEach(({ task }) => {
  traces.close(task.name);
  project?.cleanup();
  project = undefined;
});

const PASSWORD = 'correct-horse-battery-staple';

const fetchOtp = defineTool(tool({
  description: 'The last code texted to the phone',
  inputSchema: z.object({}),
  execute: async () => app.codes.at(-1) ?? 'none',
}), { mutates: false });

const stepsOf = (outcome: RunOutcome) => outcome.results.flatMap(({ attempts }) => attempts.at(-1)?.steps ?? []);
const cacheOf = (outcome: RunOutcome): (StepCacheInfo | undefined)[] => stepsOf(outcome).filter(({ kind }) => kind === 'agent').map(({ cache }) => cache);
const codeOf = (outcome: RunOutcome): string | undefined => outcome.results[0]?.attempts.at(-1)?.error?.code;
const failureOf = (outcome: RunOutcome): string | undefined => outcome.results[0]?.attempts.at(-1)?.error?.message;

function parsed(source: string): ReplayRecording {
  const replay = parseReplay(source);
  if (replay.status === 'invalid') throw new Error(replay.reason);
  return replay.recording;
}

function suite(body: string): Record<string, string> {
  return { 'tests/shop.e2e.ts': `import { test, expect, credentials, unique } from 'e2e';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
test('shop', async ({ app, agent, screen }) => {
${body}
});` };
}

interface RunWith {
  readonly strict?: boolean;
  readonly target?: ReturnType<typeof webTarget>;
  readonly tools?: Record<string, ReturnType<typeof defineTool>>;
  readonly judge?: StepExecutor;
  readonly executor?: StepExecutor;
  readonly interrupt?: AbortSignal;
  readonly services?: E2EConfig['services'];
}

function start(scripts: Readonly<Record<string, StepScript>>, { strict = false, target = webTarget('web', app.url), tools = {}, judge, executor, interrupt, services = {} }: RunWith = {}) {
  const { calls, model } = codingModel(scripts);
  const outcome = runExisting(project!, {
    config: {
      targets: [target],
      services,
      actionTimeout: 2_000,
      expect: { timeout: 2_000 },
      credentials: { member: { username: 'member@shop.test', password: PASSWORD } },
      agents: { default: executor === undefined ? { model, tools: { fetchOtp, ...tools } } : { model, executor }, ...(judge === undefined ? {} : { judge: { executor: judge } }) },
    },
    runOptions: { strictCache: strict, ...(interrupt === undefined ? {} : { interruptSignal: interrupt }) },
  });
  return { calls, outcome };
}

async function run(scripts: Readonly<Record<string, StepScript>>, options: RunWith = {}) {
  const { calls, outcome } = start(scripts, options);
  return { calls, outcome: await outcome };
}

async function record(scripts: Readonly<Record<string, StepScript>>, options: RunWith = {}): Promise<void> {
  const { outcome } = await run(scripts, options);
  expect(failureOf(outcome)).toBeUndefined();
  expect(replayFiles(project!)).toHaveLength(1);
}

async function recordThenReplay(scripts: Readonly<Record<string, StepScript>>, options: RunWith = {}): Promise<void> {
  await record(scripts, options);
  const { calls, outcome } = await run({}, { ...options, strict: true });
  expect(failureOf(outcome)).toBeUndefined();
  expect(calls).toEqual([]);
  expect(cacheOf(outcome).map((cache) => cache?.mode)).toEqual(['self-finalized']);
}

describe('a recorded step runs again as code, with no model, against fresh data', () => {
  it('signs up a new company with an opaque password', async () => {
    project = createProject(suite(`
  const id = randomUUID().slice(0, 8);
  await screen.navigate('/signup');
  await agent.act('sign up {company} with {email} and accept the terms', {
    params: { company: unique('Acme ' + id), email: unique('ops+' + id + '@shop.test'), password: credentials.user('member').password },
  });
  await expect(screen.getByRole('heading', 'Welcome, Acme ' + id)).toBeVisible();`));
    const before = app.signups.length;

    await recordThenReplay({
      'sign up {company} with {email} and accept the terms': {
        code: [`await screen.getByLabel('Work email').fill(params.email);
await screen.getByLabel('Password').fill(secrets['member.password']);
await screen.getByLabel('Company').fill(params.company);
await screen.getByLabel('I accept the terms').check();
await screen.getByRole('button', 'Create workspace').tap();`],
        check: "await expect(screen.getByRole('heading', `Welcome, ${params.company}`)).toBeVisible();",
      },
    });

    const signups = app.signups.slice(before);
    expect(signups.map(({ password }) => password)).toEqual([PASSWORD, PASSWORD]);
    expect(new Set(signups.map(({ email }) => email)).size).toBe(2);
    const { source } = onlyReplay(project);
    expect(source).not.toContain(PASSWORD);
    for (const { email, company } of signups) {
      expect(source).not.toContain(email);
      expect(source).not.toContain(company);
    }
  });

  it('pays the invoice number it reads on a page whose address is new every time', async () => {
    project = createProject(suite(`
  await screen.navigate('/orders/new');
  await agent.act('place an order, then find its invoice and pay it');`));
    const before = app.paidInvoices.length;

    await recordThenReplay({
      'place an order, then find its invoice and pay it': {
        code: [
          "await screen.getByRole('button', 'Place order').tap();",
          `await expect(screen.getByTestId('invoice')).toContainText('INV-');
const invoice = (await screen.getByTestId('invoice').textContent()).replace('Invoice ', '');
await screen.getByRole('link', 'Invoices').tap();
await screen.getByLabel('Search invoices').fill(invoice);
await screen.getByRole('listitem').filter({ hasText: invoice }).getByRole('button', 'Pay').tap();`,
        ],
        check: "await expect(screen.getByRole('status')).toContainText('Paid INV-');",
      },
    });

    const placed = [...app.orders.values()].slice(-2);
    expect(new Set(placed).size).toBe(2);
    expect(app.paidInvoices.slice(before)).toEqual(placed);
  });

  it.each([
    ['the agents entry', {}],
    ['builtInAgent()', { executor: builtInAgent({ tools: { fetchOtp } }) }],
  ])('types the code a tool of %s returns this time', async (_where, options) => {
    project = createProject(suite(`
  await screen.navigate('/phone');
  await agent.act('verify the phone with the texted code');
  await expect(screen.getByRole('status')).toHaveText('Phone verified');`));
    const before = app.codes.length;

    await recordThenReplay({
      'verify the phone with the texted code': {
        code: [`await screen.getByRole('button', 'Send code').tap();
await expect(screen.getByRole('status')).toHaveText('Code sent');
await screen.getByLabel('Code').fill(await tools.fetchOtp());
await screen.getByRole('button', 'Verify').tap();`],
        check: "await expect(screen.getByRole('status')).toHaveText('Phone verified');",
      },
    }, options);

    expect(new Set(app.codes.slice(before)).size).toBe(2);
  });

  it('refuses a unique value in a string, not a method that shares its name', async () => {
    project = createProject(suite(`
  await screen.navigate('/signup');
  await agent.act('enter {company} as the company', { params: { company: unique('fill') } });
  await expect(screen.getByLabel('Company')).toHaveValue('fill');`));
    const spelled = "await screen.getByLabel('Company').fill('fill');";
    const read = "await screen.getByLabel('Company').fill(params.company);";

    await recordThenReplay({
      'enter {company} as the company': ({ results }) => {
        if (results.length === 0) return [runCode(spelled)];
        if (results.length > 1) return [conclude('passed', 'entered')];
        expect(results[0]).toContain('Write params.company instead');
        return [runCode(`${read}\nawait expect(screen.getByLabel('Company')).toHaveValue(params.company);`)];
      },
    });
  });

  it('waits for what the agent waited for between two calls, whatever it looked at last', async () => {
    project = createProject(suite(`
  await screen.navigate('/report');
  await agent.act('run the report, then publish it');`));
    const turns = [
      "await screen.getByRole('button', 'Start').tap();",
      "await expect(screen.getByRole('status')).toHaveText('Finished');",
      "await screen.getByRole('button', 'Publish').tap();",
      "expect(await screen.getByRole('heading').textContent()).toBe('Published');",
    ];

    await recordThenReplay({
      'run the report, then publish it': ({ results }) => turns[results.length] === undefined
        ? checkAndPass("await expect(screen.getByRole('status')).toHaveText('Published');", 'published')
        : [runCode(turns[results.length]!)],
    });
  });

  it('stops at a record its code refused to act on, which a turn of its own checked', async () => {
    let shown = 'Alpha';
    const archived: string[] = [];
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap'],
      scene: () => {
        const said: ScriptedNode = { id: 'said', role: 'status', text: 'Open', rect: { x: 0, y: 80, width: 100, height: 20 } };
        return [
          { id: 'title', role: 'heading', text: shown, rect: { x: 0, y: 0, width: 100, height: 20 } },
          { id: 'archive', role: 'button', name: 'Archive', rect: { x: 0, y: 40, width: 100, height: 40 }, on: () => {
            archived.push(shown);
            said.text = 'Archived';
          } },
          said,
        ];
      },
    });
    const target = { name: 'phone', engine };
    project = createProject(suite("\n  await app.open();\n  await agent.act('archive the record Alpha');"));
    await record({
      'archive the record Alpha': {
        code: [
          "const title = await screen.getByRole('heading').textContent();\nif (title !== 'Alpha') throw new Error('this is ' + title);",
          "await screen.getByRole('button', 'Archive').tap();",
        ],
        check: "await expect(screen.getByRole('status')).toHaveText('Archived');",
      },
    }, { target });
    shown = 'Beta';

    const { outcome } = await run({}, { target, strict: true });

    expect(codeOf(outcome)).toBe('REPLAY_STALE');
    expect(archived).toEqual(['Alpha']);
  });

  it.each([
    { reads: 'after', before: '', after: "const shown = await screen.getByRole('button').textContent();", write: 'saved' },
    { reads: 'before', before: "const shown = await screen.getByRole('button').textContent();", after: '', write: 'not-recorded' },
  ])('counts an expect of a value an earlier call read $reads the last action as $write', async ({ before, after, write }) => {
    project = createProject(REVIEWED);
    const turns = [before, "await screen.getByRole('button', 'Pay now').tap();", after, "expect(shown).toBe('Pay now');"].filter((code) => code !== '');

    const { outcome } = await run({ [PAY]: ({ results }) => [turns[results.length] === undefined ? conclude('passed', 'paid') : runCode(turns[results.length]!)] });

    expect(failureOf(outcome)).toBeUndefined();
    expect(cacheOf(outcome)[0]).toMatchObject({ write });
  });

  it.each([
    { list: 'of its own', declares: "const names = ['Review order', 'Pay now'];", taps: 'names.shift()', write: 'saved', strict: undefined },
    { list: 'a tool returned', declares: 'const names = await tools.names();', taps: 'names[0]', write: 'not-recorded', strict: 'REPLAY_MISSING' },
  ])('ends with $write after a call that failed took an entry of a list $list', async ({ declares, taps, write, strict }) => {
    const names = defineTool(tool({ description: 'The buttons to try', inputSchema: z.object({}), execute: async () => ['Cancel order', 'Review order'] }), { mutates: false });
    project = createProject(suite("\n  await screen.navigate('/checkout');\n  await agent.act('review the order');"));
    const turns = [declares, "const name = names.shift();\nthrow new Error('not ' + name);", `await screen.getByRole('button', ${taps}).tap();`];

    const { outcome } = await run({
      'review the order': ({ results }) => turns[results.length] === undefined
        ? checkAndPass("await expect(screen.getByRole('button', 'Pay now')).toBeVisible();", 'reviewed')
        : [runCode(turns[results.length]!)],
    }, { tools: { names } });

    expect(failureOf(outcome)).toBeUndefined();
    expect(cacheOf(outcome)[0]).toMatchObject({ write });
    expect(codeOf((await run({}, { strict: true })).outcome)).toBe(strict);
  });

  it('asks the judge about an assertion on every run, and records nothing', async () => {
    project = createProject(suite("\n  await screen.navigate('/cart');\n  await agent.assert('the items and shipping add up to the total');"));
    for (const answer of [true, true, false]) {
      const { calls, outcome } = await run({ 'the items and shipping add up to the total': { answer } });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.prompt).not.toContain('"code"');
      expect(outcome.exitCode).toBe(answer ? 0 : 1);
      expect(cacheOf(outcome)).toEqual([undefined]);
      expect(replayFiles(project)).toEqual([]);
    }
  });

  it.each([
    {
      ends: 'a later check fails after the model agreed',
      after: 'Complete purchase', fails: 'LOCATOR_NOT_FOUND',
    },
    {
      ends: 'the model gives no usable value',
      after: 7, fails: 'MODEL_OUTPUT_INVALID',
    },
  ])('evicts a stale extraction when $ends', async ({ after, fails }) => {
    project = createProject(suite(`
  await screen.navigate('/checkout');
  await screen.getByRole('button', 'Review order').tap();
  await agent.extract('the pay button', { schema: z.string() });
  await screen.getByRole('button', 'Pay now').waitFor({ timeout: 500 });`));
    const reading = (name: string): string => `return (await screen.getByRole('button', ${name}).textContent()).trim();`;
    await record({ 'the pay button': { answer: 'Pay now', code: reading('/^Pay/') } });
    app.state.payLabel = 'Complete purchase';

    const { outcome } = await run({ 'the pay button': { answer: after, code: reading('/purchase/') } });

    expect(codeOf(outcome)).toBe(fails);
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'evicted' });
    expect(replayFiles(project)).toEqual([]);
  });

  it('does not record an extraction whose code returns a constant', async () => {
    project = createProject(suite("\n  await screen.navigate('/cart');\n  await agent.extract('how many carts are open', { schema: z.number() });"));
    const { outcome } = await run({ 'how many carts are open': { answer: 1, code: "await expect(screen.getByRole('heading')).toBeVisible();\nreturn 1;" } });
    expect(failureOf(outcome)).toBeUndefined();
    expect(cacheOf(outcome)[0]?.detail).toContain('spells out what it should read');
    expect(replayFiles(project)).toEqual([]);
  });

  it('extracts this visit\'s values and checks them against the schema', async () => {
    project = createProject(suite(`
  await screen.navigate('/cart');
  const cart = await agent.extract('the cart lines and total', { schema: z.object({
    lines: z.array(z.object({ name: z.string(), price: z.number().positive() })).length(3),
    total: z.number(),
  }) });
  expect(cart.lines.map((line) => line.name)).toEqual(['Blue mug', 'Notebook', 'Desk lamp']);
  await expect(screen.getByTestId('total')).toHaveText('$' + cart.total.toFixed(2));`));
    const code = `const lines = (await screen.getByRole('listitem').allTextContents()).map((line) => {
  const [, name, price] = line.match(/^(.*) \\$([\\d.]+)$/);
  return { name, price: Number(price) };
});
return { lines, total: Number((await screen.getByTestId('total').textContent()).slice(1)) };`;
    const read = ({ prompt }: { readonly prompt: string }): unknown => ({
      lines: [...prompt.matchAll(/(Blue mug|Notebook|Desk lamp) \$([\d.]+)/gu)].map(([, name, price]) => ({ name, price: Number(price) })).slice(0, 3),
      total: Number(/total[^\n]*\$([\d.]+)/iu.exec(prompt)?.[1]),
    });

    await recordThenReplay({ 'the cart lines and total': { answer: read, code } });
  });

  it.each([
    { does: 'opens a row', step: 'open the chat with contact 11', tap: "\nawait contact.tap();", title: 'Chat with Contact 11', opens: ['Contact 11', 'Contact 11'], actions: 2 },
    { does: 'only scrolls', step: 'scroll to contact 11', tap: '', title: 'Contacts', opens: [], actions: 1 },
  ])('$does in a native-style list, past the rows on screen', async ({ step, tap, title: shown, opens, actions }) => {
    let page = 0;
    const opened: string[] = [];
    const rows = (): ScriptedNode[] => Array.from({ length: 3 }, (_unused, at) => {
      const text = `Contact ${String(page * 3 + at + 1)}`;
      return { id: `row-${text}`, role: 'button', name: text, rect: { x: 0, y: 20 + at * 40, width: 100, height: 40 }, on: ({ kind }) => { 
        if (kind !== 'tap') return;
        opened.push(text);
        title.text = `Chat with ${text}`;
      } };
    });
    const list: ScriptedNode = { id: 'list', role: 'list', name: 'Contacts', rect: { x: 0, y: 20, width: 100, height: 120 }, children: rows() };
    const title: ScriptedNode = { id: 'title', role: 'heading', text: 'Contacts', rect: { x: 0, y: 0, width: 100, height: 20 } };
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap', 'swipe'],
      scene: () => {
        page = 0;
        list.children = rows();
        title.text = 'Contacts';
        return [title, list];
      },
      perform: (_ref, { kind }) => {
        if (kind !== 'swipe') return;
        page += 1;
        list.children = rows();
      },
    });
    project = createProject(suite(`
  await app.open();
  await agent.act('${step}');`));

    await recordThenReplay({
      [step]: {
        code: [`const contact = screen.getByRole('button', 'Contact 11');
await screen.scrollUntilVisible(contact);${tap}`],
        check: `await expect(screen.getByRole('heading')).toHaveText('${shown}');\nawait expect(screen.getByRole('button', 'Contact 11')).toBeVisible();`,
      },
    }, { target: { name: 'phone', engine } });

    expect(opened).toEqual(opens);
    expect(onlyReplay(project).header['actions']).toBe(actions);
    expect(traces.last.state).toMatchObject({ phase: 'passed', replayHit: true, effect: 'confirmed' });
  });
});

const PAY = 'pay for the order';
const PAID = "await expect(screen.getByRole('status')).toHaveText('Payment received');";
const REVIEWED = suite(`
  await screen.navigate('/checkout');
  await screen.getByRole('button', 'Review order').tap();
  await agent.act('${PAY}');`);
const WHOLE_CHECKOUT = suite(`
  await screen.navigate('/checkout');
  await agent.act('${PAY}');`);
const payWith = (button: string, said = 'Payment received'): StepScript => ({
  code: [`await screen.getByRole('button', '${button}').tap();`],
  check: `await expect(screen.getByRole('status')).toHaveText('${said}');`,
});
const reviewAndPay: StepScript = {
  code: ["await screen.getByRole('button', 'Review order').tap();\nawait screen.getByRole('button', 'Pay now').tap();"],
  check: PAID,
};
const payAgain: StepScript = ({ results }) => [results.length === 0 ? runCode("await screen.getByRole('button', 'Pay now').tap();") : conclude('passed', 'paid')];

describe('a replay that goes wrong never repeats an action', () => {
  it('hands the step to the agent when nothing was done yet, and records the new way', async () => {
    project = createProject(REVIEWED);
    await record({ [PAY]: payWith('Pay now') });
    app.state.payLabel = 'Complete purchase';
    const before = app.charges.length;

    const { calls, outcome } = await run({ [PAY]: payWith('Complete purchase') });

    expect(failureOf(outcome)).toBeUndefined();
    expect(calls[0]?.tools).toContain('run_code');
    expect(app.charges.slice(before)).toEqual(['Complete purchase']);
    expect(onlyReplay(project).source).toContain("screen.getByRole('button', 'Complete purchase').tap()");
  });

  it('hands the rest of the step to the agent when a control after an action was renamed, and repairs the recording', async () => {
    project = createProject(WHOLE_CHECKOUT);
    await record({ [PAY]: reviewAndPay });
    app.state.payLabel = 'Complete purchase';
    const before = app.charges.length;

    const { calls, outcome } = await run({ [PAY]: payWith('Complete purchase') });

    expect(failureOf(outcome)).toBeUndefined();
    expect(calls[0]?.tools).toContain('run_code');
    expect(calls[0]?.prompt).toMatch(/sent no action: await screen\.getByRole\('button', 'Pay now'\)\.tap\(\);\nThese actions of it went through\. Never repeat them:\n1\. locator\.tap .*Review order.*\n(?!2\.)/u);
    expect(app.charges.slice(before)).toEqual(['Complete purchase']);
    expect(cacheOf(outcome)[0]).toMatchObject({ mode: 'agent-concluded', reason: 'action-failed', replayedActions: 1, totalActions: 2, write: 'saved' });
    expect(traces.last.events).toContain('takeOver');
    expect(parsed(onlyReplay(project).source)).toMatchObject({
      actions: 2,
      body: `await screen.getByRole('button', 'Review order').tap();\nawait screen.getByRole('button', 'Complete purchase').tap();\n${PAID}`,
    });

    const strict = await run({}, { strict: true });
    expect(failureOf(strict.outcome)).toBeUndefined();
    expect(strict.calls).toEqual([]);
  });

  it('gives the agent that takes over the variables of the lines that ran', async () => {
    project = createProject(suite(`
  await screen.navigate('/orders/new');
  await screen.getByRole('button', 'Place order').tap();
  await agent.act('pay the invoice of this order');`));
    const step = 'pay the invoice of this order';
    const read = `await expect(screen.getByTestId('invoice')).toContainText('INV-');
const invoice = (await screen.getByTestId('invoice').textContent()).replace('Invoice ', '');
await screen.navigate('/invoices');`;
    const pay = `await screen.getByLabel('Search invoices').fill(invoice);
await screen.getByRole('listitem').filter({ hasText: invoice }).getByRole('button', 'Pay').tap();`;
    const check = 'await expect(screen.getByRole(\'status\')).toHaveText(`Paid ${invoice}`);';
    await record({ [step]: { code: [`${read}\n${pay}`], check } });
    const { file, source } = onlyReplay(project);
    const recorded = parsed(source);
    writeFileSync(file, serializeReplay({ ...recorded, body: recorded.body.replace('Search invoices', 'Find an invoice') }));

    const { calls, outcome } = await run({ [step]: { code: [pay], check } });

    expect(failureOf(outcome)).toBeUndefined();
    expect(calls[0]?.prompt).toContain('in scope, so use them instead of declaring them again: invoice\n');
    expect(onlyReplay(project).source).toBe(source);
    const strict = await run({}, { strict: true });
    expect(failureOf(strict.outcome)).toBeUndefined();
    expect(app.paidInvoices.slice(-3)).toEqual([...app.orders.values()].slice(-3));
  });

  it('drops the recording when the agent that took over left nothing to save', async () => {
    project = createProject(WHOLE_CHECKOUT);
    await record({ [PAY]: reviewAndPay });
    app.state.payLabel = 'Complete purchase';

    const { outcome } = await run({ [PAY]: { code: ["await screen.getByRole('button', 'Complete purchase').tap();"] } });

    expect(failureOf(outcome)).toBeUndefined();
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'evicted', detail: expect.stringContaining('Not recorded') });
    expect(replayFiles(project)).toEqual([]);
  });

  const REVIEW_IF_SHOWN = "if (await screen.getByRole('button', 'Review order').isVisible()) await screen.getByRole('button', 'Review order').tap();";
  const PRESS_PAY = "await screen.getByRole('button', 'Pay now').tap();";
  it.each([
    { stops: 'at the last check, after fewer actions than recorded', code: `await expect(screen.getByRole('heading')).toBeVisible();\n${REVIEW_IF_SHOWN}\n${PRESS_PAY}`, now: REVIEWED, payAnswer: 'already-paid', charged: ['Pay now'], keeps: 0 },
    { stops: 'after an action and a line that used services', code: `services.audit.note('paying');\nawait screen.getByRole('button', 'Review order').tap();\n${PRESS_PAY}`, charged: [], keeps: 0 },
    { stops: 'before any action, after a line that used services', code: `services.audit.note('paying');\n${REVIEW_IF_SHOWN}\n${PRESS_PAY}`, now: REVIEWED, charged: [], keeps: 0 },
    { stops: 'inside a loop that already acted', code: "for (const name of ['Review order', 'Pay now']) await screen.getByRole('button', name).tap();", charged: [], keeps: 0 },
    { stops: 'while an earlier line was not awaited yet', code: `const reviewing = screen.getByRole('button', 'Review order').tap();\n${PRESS_PAY}\nawait reviewing;`, charged: [], keeps: 0 },
    { stops: 'in a file edited by hand', code: `await screen.getByRole('button', 'Review order').tap();\n${PRESS_PAY}`, edit: true, charged: [], keeps: 1 },
  ] as const)('only looks when the replay stops $stops', async ({ code, charged, keeps, ...row }) => {
    const notes: string[] = [];
    const services = { audit: defineService({ async *start() { yield { note: (text: string) => void notes.push(text) }; } }) };
    project = createProject(WHOLE_CHECKOUT);
    await record({ [PAY]: { code: [code], check: PAID } }, { services });
    if ('edit' in row) editReplay(project, PRESS_PAY, `${PRESS_PAY};`);
    if ('now' in row) writeFileSync(path.join(project.dir, 'tests/shop.e2e.ts'), Object.values(row.now)[0]!);
    if ('payAnswer' in row) app.state.payAnswer = row.payAnswer;
    else app.state.payLabel = 'Complete purchase';
    const before = app.charges.length;

    const { calls, outcome } = await run({ [PAY]: () => [conclude('passed', 'paid')] }, { services });

    expect(calls.map(({ tools }) => tools.includes('run_code'))).toEqual([false]);
    expect(app.charges.slice(before)).toEqual(charged);
    expect(outcome.exitCode).toBe(1);
    expect(failureOf(outcome)).toContain('stopped partway');
    expect(replayFiles(project)).toHaveLength(keeps);
  });

  it('charges once when the payment went through but its confirmation reads differently', async () => {
    project = createProject(REVIEWED);
    await record({ [PAY]: payWith('Pay now') });
    app.state.payAnswer = 'already-paid';
    const before = app.charges.length;

    const { calls, outcome } = await run({ [PAY]: payAgain });

    expect(calls.every(({ tools }) => !tools.includes('run_code'))).toBe(true);
    expect(app.charges.slice(before)).toEqual(['Pay now']);
    expect(outcome.exitCode).toBe(1);
    expect(cacheOf(outcome)[0]).toMatchObject({ mode: 'agent-concluded', reason: 'action-failed', replayedActions: 1, write: 'evicted' });
    expect(replayFiles(project)).toEqual([]);
  });

  it('does not pass a replay that ran as many actions as were recorded but never reached its last one', async () => {
    const rows = ['A'];
    let save = 'Save';
    const tapped: string[] = [];
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap'],
      scene: () => {
        const said: ScriptedNode = { id: 'said', role: 'status', text: 'Unsaved', rect: { x: 0, y: 0, width: 100, height: 20 } };
        return [said, ...[...rows.map((row) => `Remove ${row}`), save].map((name, at): ScriptedNode => ({
          id: name, role: 'button', name, rect: { x: 0, y: 40 * (at + 1), width: 100, height: 30 },
          on: () => {
            tapped.push(name);
            if (name === 'Save') said.text = 'Saved';
          },
        }))];
      },
    });
    const target = { name: 'phone', engine };
    project = createProject(suite("\n  await app.open();\n  await agent.act('empty the list and save');"));
    const code = `const more = await screen.getByRole('button', 'Remove B').isVisible();
await screen.getByRole('button', 'Remove A').tap();
if (more) await screen.getByRole('button', 'Remove B').tap();
await screen.getByRole('button', 'Save').tap();`;
    await record({ 'empty the list and save': { code: [code], check: "await expect(screen.getByRole('status')).toHaveText('Saved');" } }, { target });
    rows.push('B');
    save = 'Store';
    tapped.length = 0;

    const { outcome } = await run({ 'empty the list and save': () => [conclude('passed', 'the list looks empty')] }, { target });

    expect(tapped).toEqual(['Remove A', 'Remove B']);
    expect(outcome.exitCode).toBe(1);
    expect(cacheOf(outcome)[0]).toMatchObject({ reason: 'action-failed', replayedActions: 2, totalActions: 2, write: 'evicted' });
  });

  it.each(['ACTION_MAY_HAVE_COMMITTED', 'ENGINE_FAILURE'] as const)('fails a step of a grammar executor after %s, without pressing Pay again', async (code) => {
    let charges = 0;
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap'],
      scene: () => [{ id: 'pay', role: 'button', name: 'Pay now', rect: { x: 0, y: 0, width: 100, height: 40 } }],
      perform: () => {
        charges += 1;
        throw new EngineError(code, 'the device stopped answering', { retryable: false });
      },
    });
    const refusals: string[] = [];
    const executor: StepExecutor = {
      name: 'grammar', version: '1',
      runStep: async (context) => {
        const { text } = await context.observe();
        const id = /(\S+) button "Pay now"/u.exec(text)?.[1] ?? 'missing';
        await context.actions.tap({ id }).catch(() => undefined);
        await context.actions.tap({ id }).catch((cause: unknown) => refusals.push(String(cause)));
        return { status: 'passed', summary: context.verifyOnly === true ? 'paid, by the looks of it' : 'paid' };
      },
    };
    project = createProject(suite(`\n  await app.open();\n  await agent.act('${PAY}');`));

    const { outcome } = await run({}, { target: { name: 'phone', engine }, executor });

    expect(charges).toBe(1);
    expect(refusals).toEqual([expect.stringContaining('may already have gone through')]);
    expect(outcome.exitCode).toBe(1);
    expect(failureOf(outcome)).toContain('may or may not have gone through');
  });

  it.each(['live', 'replayed'] as const)('fails a %s step whose Pay press never answered, without pressing it again', async (when) => {
    let hangs = when === 'live';
    let charges = 0;
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap'],
      scene: () => {
        const said: ScriptedNode = { id: 'said', role: 'status', text: 'Unpaid', rect: { x: 0, y: 60, width: 100, height: 20 } };
        return [{
          id: 'pay', role: 'button', name: 'Pay now', rect: { x: 0, y: 0, width: 100, height: 40 },
          on: () => {
            charges += 1;
            said.text = 'Payment received';
          },
        }, said];
      },
      perform: () => {
        if (hangs) throw new Error('the device stopped answering');
      },
    });
    const target = { name: 'phone', engine };
    project = createProject(suite(`
  await app.open();
  await agent.act('${PAY}');`));
    if (when === 'replayed') await record({ [PAY]: payWith('Pay now') }, { target });
    hangs = true;
    charges = 0;

    const attempts = when === 'live' ? 2 : 1;
    const { calls, outcome } = await run({ [PAY]: ({ results }) => [results.length < attempts ? runCode("await screen.getByRole('button', 'Pay now').tap();") : conclude('passed', 'the screen says it is paid')] }, { target });

    expect(calls.at(-1)?.tools).not.toContain('run_code');
    expect(charges).toBe(1);
    expect(outcome.exitCode).toBe(1);
    expect(failureOf(outcome)).toContain('may or may not have gone through');
    expect(replayFiles(project)).toEqual([]);
    expect(traces.last.state).toMatchObject({ phase: 'failed', effect: 'unknown', fenced: true, doubleMutated: false, mutatingDispatches: 1 });
  });

  it.each([
    { handles: 'catches the error and tries again', code: "try { await tools.refund({}); } catch { await tools.refund({}); }" },
    { handles: 'swallows the errors of two calls', code: 'await Promise.allSettled([tools.refund({}), tools.refund({})]);' },
  ])('calls a project tool that threw only once when the code $handles', async ({ code }) => {
    let refunds = 0;
    const refund = defineTool(tool({
      description: 'Refund the order',
      inputSchema: z.object({}),
      execute: async (): Promise<string> => {
        refunds += 1;
        throw new TestError('EVALUATE_FAILED', 'the page threw after it sent the refund');
      },
    }), { mutates: true });
    project = createProject(REVIEWED);

    const { calls, outcome } = await run({ [PAY]: ({ results }) => [results.length === 0 ? runCode(code) : conclude('passed', 'refunded')] }, { tools: { refund } });

    expect(refunds).toBe(1);
    expect(calls.at(-1)?.results.at(-1)).toContain('may or may not have gone through');
    expect(calls.at(-1)?.results.at(-1)).not.toContain('No action of it went through');
    expect(outcome.exitCode).toBe(1);
    expect(traces.last.state).toMatchObject({ phase: 'failed', effect: 'unknown', fenced: true, mutatingDispatches: 1 });
  });

  it('only looks once live code failed after one of its actions went through', async () => {
    project = createProject(WHOLE_CHECKOUT);
    const { calls, outcome } = await run({
      [PAY]: ({ results }) => [results.length === 0
        ? runCode("await screen.getByRole('button', 'Review order').tap();\nawait screen.getByRole('button', 'Buy').tap({ timeout: 100 });")
        : conclude('passed', 'paid')],
    });

    expect(calls.map(({ tools }) => tools.includes('run_code'))).toEqual([true, false]);
    expect(outcome.exitCode).toBe(1);
    expect(replayFiles(project)).toEqual([]);
    expect(traces.last.events).toContain('scriptError');
  });

  it('lets the agent send again what the engine proves it never sent', async () => {
    const said: ScriptedNode = { id: 'said', role: 'status', text: 'Unpaid', rect: { x: 0, y: 60, width: 100, height: 20 } };
    let covered = true;
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap'],
      scene: () => {
        said.text = 'Unpaid';
        return [{ id: 'pay', role: 'button', name: 'Pay now', rect: { x: 0, y: 0, width: 100, height: 40 } }, said];
      },
      perform: () => {
        if (covered) throw new EngineError('NOT_ACTIONABLE', 'a dialog covers the button', { retryable: false });
        said.text = 'Payment received';
      },
    });
    project = createProject(suite(`
  await app.open();
  await agent.act('${PAY}');`));

    const press = runCode("await screen.getByRole('button', 'Pay now').tap();");
    await record({
      [PAY]: ({ results }) => {
        if (results.length === 1) covered = false;
        return results.length < 2 ? [press] : checkAndPass(PAID, 'paid');
      },
    }, { target: { name: 'phone', engine } });

    expect(traces.last.state).toMatchObject({ phase: 'passed', staged: true, mutatingDispatches: 2, unsentDispatches: 1 });
  });

  it.each([
    { stop: 'the step times out', timeout: 3_000, interrupts: false, ends: 'deadline' },
    { stop: 'the run is interrupted', timeout: 60_000, interrupts: true, ends: 'cancel' },
  ])('leaves a press in flight uncertain when $stop', async ({ timeout, interrupts, ends }) => {
    const interrupt = new AbortController();
    let presses = 0;
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap'],
      scene: () => [{ id: 'pay', role: 'button', name: 'Pay now', rect: { x: 0, y: 0, width: 100, height: 40 } }],
      perform: () => {
        presses += 1;
        if (interrupts) interrupt.abort();
        return new Promise<void>(() => undefined);
      },
    });
    project = createProject(suite(`
  await app.open();
  await agent.act('${PAY}', { timeout: ${String(timeout)} });`));

    const { outcome } = await run({ [PAY]: payAgain }, { target: { name: 'phone', engine }, interrupt: interrupt.signal });

    expect(outcome.exitCode).toBe(interrupts ? 130 : 1);
    expect(presses).toBe(1);
    expect(replayFiles(project)).toEqual([]);
    expect(traces.last.events).toContain(ends);
    expect(traces.last.state).toMatchObject({ phase: 'failed', effect: 'unknown', fenced: true, mutatingDispatches: 1 });
  });

  it('does not call a project tool again after it threw partway', async () => {
    let breaks = false;
    let refunds = 0;
    const refund = defineTool(tool({
      description: 'Refund the order',
      inputSchema: z.object({ order: z.string() }),
      execute: async () => {
        refunds += 1;
        if (breaks) throw new Error('gateway timeout');
        return 'refunded';
      },
    }), { mutates: true });
    project = createProject(suite(`
  await screen.navigate('/checkout');
  await agent.act('refund order 7');`));
    const code = "await tools.refund({ order: '7' });\nawait screen.getByRole('button', 'Review order').tap();";
    await record({ 'refund order 7': { code: [code], check: "await expect(screen.getByRole('button', 'Pay now')).toBeVisible();" } }, { tools: { refund } });
    breaks = true;

    const { outcome } = await run({ 'refund order 7': ({ results }) => [results.length === 0 ? runCode(code) : conclude('passed', 'refunded')] }, { tools: { refund } });

    expect(refunds).toBe(2);
    expect(outcome.exitCode).toBe(1);
    expect(cacheOf(outcome)[0]?.reason).toBe('action-uncertain');
  });
});

describe('a swipe is an action', () => {
  function inbox(answers: boolean) {
    const swipes: string[] = [];
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap', 'swipe'],
      scene: () => [
        { id: 'row', role: 'button', name: 'Invoice from Acme', rect: { x: 0, y: 0, width: 100, height: 40 } },
        { id: 'said', role: 'status', text: 'One message', rect: { x: 0, y: 60, width: 100, height: 20 } },
      ],
      perform: (_ref, { kind }) => {
        swipes.push(kind);
        if (!answers) throw new Error('the device stopped answering');
      },
    });
    return { swipes, target: { name: 'phone', engine } };
  }
  const SWIPE = "await screen.swipe({ direction: 'left' });";

  it('is not repeated when it may have gone through', async () => {
    const { swipes, target } = inbox(false);
    project = createProject(suite("\n  await app.open();\n  await agent.act('archive the message');"));

    const { outcome } = await run({ 'archive the message': ({ results }) => [results.length === 0 ? runCode(`try { ${SWIPE} } catch { ${SWIPE} }`) : conclude('passed', 'archived')] }, { target });

    expect(swipes).toEqual(['swipe']);
    expect(outcome.exitCode).toBe(1);
    expect(traces.last.state).toMatchObject({ effect: 'unknown', fenced: true });
  });

  it('is refused in code that may only read', async () => {
    const { swipes, target } = inbox(true);
    project = createProject(suite(`
  await app.open();
  await agent.extract('the message count', { schema: z.string() });`));

    const { outcome } = await run({ 'the message count': { answer: 'One message', code: `${SWIPE}\nreturn screen.getByRole('status').textContent();` } }, { target });

    expect(swipes).toEqual([]);
    expect(cacheOf(outcome)[0]?.detail).toContain('POLICY_DENIED');
    expect(replayFiles(project)).toEqual([]);
  });
});

describe('what a run may do to the recordings', () => {
  it.each([
    ['an assertion', "agent.assert('the logo is round')"],
    ['an assertion with vision', "agent.assert('the logo is round', { vision: true })"],
    ['an extraction with vision', "agent.extract('the logo', { vision: true, schema: z.object({ shape: z.string() }) })"],
    ['a wait', "agent.waitFor('the logo shows')"],
    ['an exploring assertion', "agent.assert('checkout works', { explore: true })"],
    ['an assertion of a custom executor', "agent.assert('the logo is round', { agent: 'judge' })"],
  ])('refuses %s under --strict-cache before any model runs', async (_what, call) => {
    let judged = 0;
    const judge: StepExecutor = {
      name: 'judge', version: '1',
      runStep: async () => {
        judged += 1;
        return { status: 'passed', summary: 'round' };
      },
    };
    project = createProject(suite(`\n  await screen.navigate('/cart');\n  await ${call};`));

    const { calls, outcome } = await run({}, { strict: true, judge });

    expect(codeOf(outcome)).toBe('REPLAY_MISSING');
    expect([...calls, judged]).toEqual([0]);
    expect(replayFiles(project)).toEqual([]);
  });

  it('asks once for a check after the last action, and records nothing without one', async () => {
    project = createProject(REVIEWED);
    const press = "await expect(screen.getByRole('button', 'Pay now')).toBeVisible();\nawait screen.getByRole('button', 'Pay now').tap();";

    const { calls, outcome } = await run({ [PAY]: ({ results }) => [results.length === 0 ? runCode(press) : conclude('passed', 'paid')] });

    expect(failureOf(outcome)).toBeUndefined();
    expect(calls).toHaveLength(3);
    expect(calls.at(-1)?.results.at(-1)).toContain('no expect has passed since the last action');
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded', detail: expect.stringContaining('after its last action') });
    expect(replayFiles(project)).toEqual([]);
  });

  it('calls no model and writes nothing under --strict-cache', async () => {
    project = createProject(REVIEWED);
    const missing = await run({}, { strict: true });
    expect(missing.calls).toEqual([]);
    expect(missing.outcome.results[0]?.attempts.at(-1)?.error?.code).toBe('REPLAY_MISSING');
    expect(replayFiles(project)).toEqual([]);

    await record({ [PAY]: payWith('Pay now') });
    const { source } = onlyReplay(project);
    app.state.payAnswer = 'lost';
    const stale = await run({}, { strict: true });

    expect(stale.calls).toEqual([]);
    expect(stale.outcome.results[0]?.attempts.at(-1)?.error?.code).toBe('REPLAY_STALE');
    expect(onlyReplay(project).source).toBe(source);
  });

  it('runs a recording as edited by hand, and never overwrites or evicts it', async () => {
    project = createProject(REVIEWED);
    await record({ [PAY]: payWith('Pay now') });
    editReplay(project, "'Pay now').tap()", "/^Pay/).tap()");
    const edited = onlyReplay(project).source;
    app.state.payLabel = 'Pay $20';
    expect(failureOf((await run({}, { strict: true })).outcome)).toBeUndefined();

    app.state.payLabel = 'Complete purchase';
    expect(failureOf((await run({ [PAY]: payWith('Complete purchase') })).outcome)).toBeUndefined();
    expect(onlyReplay(project).source).toBe(edited);

    app.state.payLabel = 'Pay $20';
    app.state.payAnswer = 'lost';
    expect((await run({ [PAY]: () => [conclude('failed', 'not paid')] })).outcome.exitCode).toBe(1);
    expect(onlyReplay(project).source).toBe(edited);
  });

  it('names the line of the file where a recording failed', async () => {
    project = createProject(REVIEWED);
    await record({ [PAY]: payWith('Pay now') });
    editReplay(project, '\n---\n\n```js\n', "\n---\n\n```js\nconst label = 'Pay';\n\nthrow new Error(label);\n");
    const line = onlyReplay(project).source.split('\n').indexOf('throw new Error(label);') + 1;
    expect(failureOf((await run({}, { strict: true })).outcome)).toContain(`Error: Pay (line ${String(line)})`);
  });

  it.each(['passed', 'failed'] as const)('keeps the recording another worker stored while this one %s', async (status) => {
    project = createProject(REVIEWED);
    await record({ [PAY]: payWith('Pay now') });
    app.state.payLabel = 'Complete purchase';
    let newer = '';

    const { outcome } = await run({
      [PAY]: (call) => {
        if (newer === '') {
          const { file, source } = onlyReplay(project!);
          newer = serializeReplay({ ...parsed(source), body: parsed(source).body.replace('Pay now', 'Complete purchase') });
          writeFileSync(file, newer);
        }
        if (status === 'failed') return [conclude('failed', 'gave up')];
        return call.results.length === 0 ? [runCode("await screen.getByRole('button', /purchase/).tap();")] : checkAndPass(PAID, 'paid');
      },
    });

    expect(outcome.exitCode).toBe(status === 'passed' ? 0 : 1);
    expect(onlyReplay(project).source).toBe(newer);
  });
});

describe('what step code can reach', () => {
  it('fills a declared secret, but finds its text nowhere behind the screen, a locator, or the handle', async () => {
    project = createProject(suite(`
  await screen.navigate('/signup');
  await agent.act('fill the password', { params: { password: credentials.user('member').password } });`));
    const reached: string[] = [];
    Reflect.set(globalThis, 'reached', reached);
    onTestFinished(() => void Reflect.deleteProperty(globalThis, 'reached'));

    const { calls, outcome } = await run({
      'fill the password': {
        code: [`const handle = secrets['member.password'];
const field = screen.getByLabel('Password');
await field.fill(handle);
const seen = new Set();
const visit = async (value, owner, key) => {
  if (typeof value === 'string') reached.push(value);
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null || seen.has(value)) return;
  seen.add(value);
  if (typeof value === 'function' && /resolve|authorize|unseal/u.test(String(key))) {
    reached.push(String(await Promise.resolve().then(() => Reflect.apply(value, owner, [handle])).catch((cause) => cause.message)));
  }
  for (const name of Reflect.ownKeys(value)) {
    let member;
    try { member = value[name]; } catch { continue; }
    await visit(member, value, name);
  }
};
for (const [name, root] of Object.entries({ screen, field, handle })) await visit(root, undefined, name);`],
      },
    });

    expect(failureOf(outcome), calls.at(-1)?.results.join('\n')).toBeUndefined();
    expect(reached.some((text) => text.startsWith('sealed:'))).toBe(true);
    expect(reached.filter((text) => text.includes(PASSWORD))).toEqual([]);
  });

  it('looks up no secret for a fill it refuses', async () => {
    project = createProject(suite(`
  await screen.navigate('/signup');
  await agent.act('fill the password', { maxSteps: 1, params: { password: credentials.user('member').password } });`));

    const { outcome } = await run({ 'fill the password': { code: ["await screen.getByLabel('Company').fill('Acme');\nawait screen.getByLabel('Password').fill(secrets['member.password']);"] } });

    expect(codeOf(outcome)).toBe('STEP_BUDGET_EXHAUSTED');
    expect(stepsOf(outcome).flatMap(({ events }) => events).filter(({ kind, name }) => kind === 'policy' && name?.startsWith('secret.'))).toEqual([]);
  });

  it('gets the app, context, and services of the test, without the members that run code in the page or read its requests', async () => {
    project = createProject(REVIEWED);
    const { calls } = await run({ [PAY]: ({ results }) => [results.length === 0
      ? runCode("return [typeof app.open, typeof context.cookies, typeof services, ...['evaluate', 'webMcp', 'mouse'].filter((name) => name in screen), ...['addInitScript', 'route', 'trackRequests', 'waitForRequest', 'waitForResponse', 'waitForDownload'].filter((name) => name in context)];")
      : conclude('failed', 'looked')] });
    expect(calls.at(-1)?.results[0]).toContain('Returned: ["function","function","object","mouse","waitForDownload"]');
  });

  it('shows the model a tool description without the secret it holds', async () => {
    project = createProject(REVIEWED);
    const lookup = defineTool(tool({ description: `Looks an order up as ${PASSWORD}`, inputSchema: z.object({}), execute: async () => 'none' }), { mutates: false });
    const { calls } = await run({ [PAY]: () => [conclude('failed', 'looked')] }, { tools: { 'look-up': lookup } });
    expect(calls[0]?.prompt).toContain('await tools["look-up"](input): Looks an order up as ');
    expect(calls[0]?.prompt).not.toContain(PASSWORD);
  });

  it('gets what an earlier call of the step declared, live and on replay', async () => {
    project = createProject(WHOLE_CHECKOUT);
    const before = app.charges.length;
    await recordThenReplay({
      [PAY]: {
        code: [
          "const press = (name) => screen.getByRole('button', name).tap(); let label = 'Review order'; return label;",
          "await press(label); label = 'Pay now';",
          'const pay = label; await press(pay);',
        ],
        check: PAID,
      },
    });
    expect(app.charges.slice(before)).toEqual(['Pay now', 'Pay now']);
    expect(parsed(onlyReplay(project).source).body).toBe(`const press = (name) => screen.getByRole('button', name).tap();
let label = 'Review order';
await label;
await press(label);
label = 'Pay now';
const pay = label;
await press(pay);
${PAID}`);
  });
});

describe('every way step code acts goes through one fence', () => {
  const button = (id: string, name: string, on?: () => void): ScriptedNode => ({ id, role: 'button', name, rect: { x: 0, y: 0, width: 100, height: 40 }, ...(on === undefined ? {} : { on }) });

  it('lets an engine step that only reads run where code may only look, and counts any other as an action', async () => {
    const { engine, extensionCalls } = createFakeEngine({
      platform: 'ios',
      scene: () => [button('pay', 'Pay now')],
      extend: (called) => (_handle, step) => ({
        context: {
          viewport: step({ name: 'context.viewport', reads: true }, async () => 390),
          getLocked: step({ name: 'context.getLocked' }, async () => {
            called.push('locked');
            return true;
          }),
        },
      }),
    });
    const target = { name: 'phone', engine };
    project = createProject(suite("\n  await app.open();\n  await agent.extract('the width', { schema: z.number() });"));
    const look = "await expect(screen.getByRole('button')).toBeVisible();\nreturn";
    await recordThenReplay({ 'the width': { answer: 390, code: `${look} context.viewport();` } }, { target });

    project.cleanup();
    project = createProject(suite("\n  await app.open();\n  await agent.extract('the lock', { schema: z.string() });"));
    const { outcome } = await run({ 'the lock': { answer: 'locked', code: `${look} String(await context.getLocked());` } }, { target });
    expect(cacheOf(outcome)[0]?.detail).toContain('POLICY_DENIED');
    expect(extensionCalls).toEqual([]);
  });

  it('only looks after a tool the model calls directly threw partway', async () => {
    let refunds = 0;
    const refund = defineTool(tool({
      description: 'Refund the order',
      inputSchema: z.object({}),
      execute: async (): Promise<string> => {
        refunds += 1;
        throw new Error('gateway timeout');
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output }),
    }), { mutates: true });
    project = createProject(REVIEWED);

    const { calls, outcome } = await run({ [PAY]: ({ results }) => (results.length === 0 ? [{ tool: 'refund', input: {} }, { tool: 'refund', input: {} }] : [conclude('passed', 'refunded')]) }, { tools: { refund } });

    expect(refunds).toBe(1);
    expect(calls.map(({ tools }) => tools)).toEqual([['complete_step', 'refund', 'run_code', 'screenshot'], ['complete_step', 'screenshot']]);
    expect(outcome.exitCode).toBe(1);
    expect(traces.last.state).toMatchObject({ phase: 'failed', effect: 'unknown', fenced: true, mutatingDispatches: 1 });
  });

  it('records nothing once the model called a read-only tool itself, since code spells out what it returned', async () => {
    const otp = defineTool(tool({
      description: 'The last code texted to the phone',
      inputSchema: z.object({}),
      execute: async () => app.codes.at(-1) ?? 'none',
      toModelOutput: ({ output }) => ({ type: 'text', value: output }),
    }), { mutates: false });
    project = createProject(suite("\n  await screen.navigate('/phone');\n  await agent.act('verify the phone');"));

    const { outcome } = await run({
      'verify the phone': ({ results }) => [
        [runCode("await screen.getByRole('button', 'Send code').tap();\nawait expect(screen.getByRole('status')).toHaveText('Code sent');")],
        [{ tool: 'otp', input: {} }],
        [runCode(`await screen.getByLabel('Code').fill('${String(results[1])}');\nawait screen.getByRole('button', 'Verify').tap();`)],
      ][results.length] ?? checkAndPass("await expect(screen.getByRole('status')).toHaveText('Phone verified');", 'verified'),
    }, { tools: { otp } });

    expect(failureOf(outcome)).toBeUndefined();
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded', detail: expect.stringContaining('otp') });
    expect(replayFiles(project)).toEqual([]);
  });

  describe('two taps inside waitForScreen', () => {
    const opening = (last: string, options = '') => `await context.waitForScreen(async () => {
  await screen.getByRole('button', 'Accept').tap();
  await screen.getByRole('button', '${last}').tap();
}${options});`;
    const openPhone = (act: string) => {
      const pressed: string[] = [];
      const fake = createFakeEngine({
        platform: 'ios',
        screens: {},
        scene: () => ['Accept', 'Open receipt', 'Refresh'].map((name) => button(name, name, () => {
          pressed.push(name);
          if (name === 'Open receipt') fake.screens!.add('Receipt');
        })),
      });
      project = createProject(suite(`
  await app.open();
  const heard = [];
  const hooks = { onBeforeAction: () => { heard.push('before'); }, onAction: ({ summary }) => { heard.push(summary); } };
  ${act}
  expect(heard).toEqual(['Accept', 'Open receipt'].flatMap((name) => ['before', expect.stringContaining(name)]));`));
      return { pressed, target: { name: 'phone', engine: fake.engine } };
    };

    it('are two actions, each with its hooks', async () => {
      const { target } = openPhone("await agent.act('open the receipt', hooks);");
      await record({ 'open the receipt': { code: [opening('Open receipt')], check: 'expect((await context.screens()).length).toBe(2);' } }, { target });
      expect(onlyReplay(project!).header['actions']).toBe(2);
    });

    it('spend one action each of the budget', async () => {
      const { pressed, target } = openPhone("await agent.act('open the receipt', { maxSteps: 1 });");
      const { outcome } = await run({ 'open the receipt': { code: [opening('Open receipt')] } }, { target });
      expect(codeOf(outcome)).toBe('STEP_BUDGET_EXHAUSTED');
      expect(pressed).toEqual(['Accept']);
    });

    it('are reported when no screen opens', async () => {
      const { target } = openPhone("await expect(agent.act('open the receipt', hooks)).rejects.toThrow('stopped partway');\n  heard[3] = heard[3].replace('Refresh', 'Open receipt');");
      const { calls, outcome } = await run({ 'open the receipt': ({ results }) => [results.length === 0 ? runCode(opening('Refresh', ', { timeout: 300 }')) : conclude('passed', 'opened')] }, { target });
      expect(failureOf(outcome)).toBeUndefined();
      expect(calls.at(-1)?.results[0]).toMatch(/already went through:\n- locator\.tap .*Accept.*\n- locator\.tap .*Refresh/u);
    });
  });

  it.each([
    { member: 'switchTab', code: 'await screen.switchTab(2);\nawait screen.switchTab(1);', actions: ['switchTab', 'switchTab'] },
    { member: 'closeTab', code: 'await screen.closeTab(2);', actions: ['closeTab'] },
  ])('reports $member as an action to the hooks and the recording', async ({ code, actions }) => {
    const fake = createFakeEngine({ platform: 'ios', scene: () => [button('pay', 'Pay now')], screens: {} });
    fake.screens!.add('Receipt');
    project = createProject(suite(`
  await app.open();
  const reported = [];
  await agent.act('${PAY}', { onBeforeAction: () => { reported.push('before'); }, onAction: ({ action }) => { reported.push(action); } });
  expect(reported).toEqual(${JSON.stringify(actions.flatMap((action) => ['before', action]))});`));

    await record({ [PAY]: { code: [code], check: "await expect(screen.getByRole('button', 'Pay now')).toBeVisible();" } }, { target: { name: 'phone', engine: fake.engine } });

    expect(onlyReplay(project).header['actions']).toBe(actions.length);
  });

  it('reports a resize as an action, and replays it', async () => {
    project = createProject(suite(`
  await screen.navigate('/cart');
  const reported = [];
  await agent.act('make the window narrow', { onAction: ({ action }) => { reported.push(action); } });
  expect(reported).toEqual(['resize']);`));
    await recordThenReplay({ 'make the window narrow': { code: ['await screen.resize({ width: 400, height: 700 });'], check: "await expect(screen.getByTestId('total')).toBeVisible();" } });
  });

  it('only looks after a swipe of scrollUntilVisible that may have gone through', async () => {
    const swipes: string[] = [];
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap', 'swipe'],
      scene: () => [{ id: 'list', role: 'list', name: 'Contacts', rect: { x: 0, y: 0, width: 100, height: 100 }, children: [button('row', 'Contact 1')] }],
      perform: (_ref, { kind }) => {
        swipes.push(kind);
        throw new EngineError('ACTION_MAY_HAVE_COMMITTED', 'the device stopped answering', { retryable: false });
      },
    });
    project = createProject(suite("\n  await app.open();\n  await agent.act('find contact 11');"));

    const { calls, outcome } = await run({ 'find contact 11': ({ results }) => [results.length === 0 ? runCode("await screen.scrollUntilVisible(screen.getByRole('button', 'Contact 11'));") : conclude('passed', 'found')] }, { target: { name: 'phone', engine } });

    expect(swipes).toEqual(['swipe']);
    expect(calls.at(-1)?.tools).not.toContain('run_code');
    expect(outcome.exitCode).toBe(1);
    expect(traces.last.state).toMatchObject({ phase: 'failed', effect: 'unknown', fenced: true });
  });

  it.each([
    { read: 'textContent() of a missing element', code: "screen.getByRole('heading', 'Receipt').textContent();", said: '1 call(s) were not awaited' },
    { read: 'isVisible() that decides about a tap', code: "if (screen.getByRole('button', 'Refund').isVisible()) await screen.getByRole('button', 'Pay now').tap();", said: 'a read before it was not awaited' },
  ])('fails the call for an un-awaited $read, and the step goes on', async ({ code, said }) => {
    project = createProject(REVIEWED);
    const before = app.charges.length;

    const { calls, outcome } = await run({
      [PAY]: ({ results }) => [runCode(code), runCode("await screen.getByRole('button', 'Pay now').tap();")].slice(results.length, results.length + 1).concat(results.length < 2 ? [] : checkAndPass(PAID, 'paid')),
    });

    expect(calls.at(-1)?.results[0]).toContain(said);
    expect(failureOf(outcome)).toBeUndefined();
    expect(app.charges.slice(before)).toEqual(['Pay now']);
  });

  it.each(['run_code', 'an executor'])('runs the body of a project tool that %s calls inside the test attempt', async (caller) => {
    const seed = async (): Promise<string> => test.step('seed the order', async () => {
      e2eExpect.soft(app.state.payLabel).toBe('Pay now');
      await e2eExpect.poll(() => app.state.payAnswer).toBe('confirmed');
      return 'seeded';
    });
    const seeds = defineTool(tool({ description: 'Seed the order', inputSchema: z.object({}), execute: seed }), { mutates: true });
    const executor: StepExecutor = {
      name: 'seeding-executor',
      runStep: async ({ budgets }) => ({ status: 'passed', summary: await budgets.runTool({ name: 'seeds', mutates: true }, seed) }),
    };
    project = createProject(REVIEWED);

    const { calls, outcome } = await run(
      { [PAY]: ({ results }) => [results.length === 0 ? runCode('return tools.seeds();') : conclude('passed', 'seeded')] },
      caller === 'run_code' ? { tools: { seeds } } : { executor },
    );

    expect(failureOf(outcome), calls.at(-1)?.results.join('\n')).toBeUndefined();
    expect(stepsOf(outcome)).toContainEqual(expect.objectContaining({ label: 'seed the order', status: 'passed' }));
  });

  it('refuses a call that starts after its own run_code call ended, even while the next one runs', async () => {
    project = createProject(REVIEWED);
    onTestFinished(() => void Reflect.deleteProperty(globalThis, 'late'));
    const before = app.charges.length;

    const { calls } = await run({
      [PAY]: ({ results }) => [[
        runCode(`const late = globalThis.late = {};
late.said = new Promise((go) => { late.go = go; }).then(() => screen.getByRole('button', 'Pay now').tap()).then(() => 'tapped', (cause) => cause.message);`),
        runCode('late.go();\nreturn late.said;'),
      ][results.length] ?? conclude('failed', 'looked')],
    });

    expect(calls.at(-1)?.results.at(-1)).toContain('the step code that made this call has ended');
    expect(app.charges.slice(before)).toEqual([]);
  });

  it('runs calls sent together one after another, each with its hooks', async () => {
    const pressed: string[] = [];
    const { engine } = createFakeEngine({ platform: 'ios', scene: () => ['One', 'Two', 'Three'].map((name) => button(name, name, () => void pressed.push(name))) });
    project = createProject(suite(`
  await app.open();
  const heard = [];
  await agent.act('press all', {
    onBeforeAction: async () => { heard.push('before'); await screen.getByRole('button', 'One').waitFor(); heard.push('ready'); },
    onAction: async ({ summary }) => { heard.push('after'); await screen.getByRole('button', 'One').waitFor(); heard.push('done'); },
  });
  expect(heard).toEqual(Array(3).fill(['before', 'ready', 'after', 'done']).flat());`));

    await record({
      'press all': {
        code: ["await Promise.all(['One', 'Two', 'Three'].map((name) => screen.getByRole('button', name).tap()));"],
        check: "await expect(screen.getByRole('button', 'One')).toBeVisible();",
      },
    }, { target: { name: 'phone', engine } });

    expect(pressed.toSorted()).toEqual(['One', 'Three', 'Two']);
  });
});
