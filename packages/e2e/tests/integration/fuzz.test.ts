import { execFile } from 'node:child_process';
import { copyFileSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { extracted, fakeCalls, installFakeModel } from '../helpers/fake-model.ts';
import { startFixtureApp } from '../helpers/fixture-app.ts';
import { createProject, type FixtureProject, runExisting, webTarget } from '../helpers/run-project.ts';
import { createScriptedInstance, scriptedResult } from '../helpers/scripted-model.ts';

function runDirectory(project: FixtureProject): string {
  const root = path.join(project.dir, '.e2e', 'fuzz');
  return path.join(root, readdirSync(root)[0]!);
}

const suite = `import { test } from 'e2e/experimental/fuzz';

const limit = '1';
test.fuzz('counter stays below its limit', {
  seed: 42, steps: 2, guide: 'Try the form and increment the counter',
  start: async ({ screen }) => { await screen.navigate('/'); },
  allow: [{ url: '/' }],
  avoid: process.env.SKIP_INCREMENT ? [{ name: 'Increment' }] : [],
  inputs: { Email: fc => fc.constantFrom('guest@example.test') },
  invariants: {
    custom: async ({ screen }) => {
      if (process.env.OTHER_ERROR) throw new Error('Unrelated startup failure');
      if (await screen.getByRole('status', 'Counter').textContent() === limit) throw new Error('Counter hit the limit');
    },
  },
});`;

it('logs guided actions, then shrinks, replays and runs the generated test without a model', async () => {
  const app = await startFixtureApp();
  const project = createProject({
    'tests/counter.e2e.ts': suite,
    'e2e.config.ts': `import { web } from '@e2e-dev/web';
export default { targets: [{ name: 'web', engine: web({ app: { url: '${app.url}' } }) }] };`,
  });
  try {
    const model = installFakeModel(() => extracted({ choice: fakeCalls.length === 1 ? 2 : 1 }));
    const found = await runExisting(project, { appUrl: app.url, config: { agents: { default: { model } } } });
    expect(found.exitCode, JSON.stringify(found.report.run.results)).toBe(1);
    expect(fakeCalls.map(call => call.instruction)).toEqual([
      expect.stringContaining('Try the form'), expect.stringContaining('Try the form'),
    ]);
    const dir = runDirectory(project);
    const decisions = readFileSync(path.join(dir, 'decisions.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(decisions).toMatchObject([
      { step: 1, choice: 2, action: { kind: 'fill', value: 'guest@example.test' } },
      { step: 2, choice: 1, action: { kind: 'tap', target: { name: 'Increment' } } },
    ]);
    const replay = path.join(dir, 'replay.json');
    expect(JSON.parse(readFileSync(replay, 'utf8')).actions).toEqual([decisions[1].action]);
    const cli = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));
    const repeat = (env = {}) => promisify(execFile)(process.execPath, [cli, 'fuzz', '--replay', replay], {
      cwd: project.dir, env: { ...process.env, CI: '', NO_COLOR: '1', ...env },
    });
    await expect(repeat()).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('Counter hit the limit') });
    await expect(repeat({ SKIP_INCREMENT: '1' })).rejects.toMatchObject({ stdout: expect.stringContaining('REPLAY_STALE') });
    await expect(repeat({ OTHER_ERROR: '1' })).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('Different failure while replaying custom') });

    const file = 'tests/regression.e2e.ts';
    copyFileSync(path.join(dir, 'regression.e2e.ts'), path.join(project.dir, file));
    const rerun = await runExisting(project, {
      config: { targets: [webTarget('web', app.url), webTarget('admin', app.url)] },
      runOptions: { files: [file] },
    });
    expect(rerun.report.run.results.filter(result => result.selected)).toMatchObject([
      { targetId: 'web', status: 'failed', attempts: [{ error: { message: expect.stringContaining('Counter hit the limit') } }] },
    ]);
  } finally {
    project.cleanup();
    await app.close();
  }
}, 60_000);

it('saves completed actions when the remaining budget expires while waiting for the guide', async () => {
  const app = await startFixtureApp();
  const project = createProject({
    'tests/budget.e2e.ts': `import { test } from 'e2e/experimental/fuzz';
      test.fuzz('counter', { url: '/', allow: [{ url: '/' }], steps: 2, budget: '3s', guide: 'Increment the counter' });`,
  });
  let first = true;
  const model = createScriptedInstance('fake', 'slow', async ({ abortSignal }: { abortSignal: AbortSignal }) => {
    if (first) {
      first = false;
      return scriptedResult([{ type: 'text', text: JSON.stringify(extracted({ choice: 1 })) }], 'stop');
    }
    return new Promise<never>((_, reject) => {
      abortSignal.addEventListener('abort', () => reject(new DOMException('Time expired', 'AbortError')), { once: true });
    });
  });
  try {
    const outcome = await runExisting(project, { appUrl: app.url, config: { agents: { default: { model } } } });
    expect(outcome.exitCode, JSON.stringify(outcome.report.run.results)).toBe(0);
    const dir = runDirectory(project);
    expect(JSON.parse(readFileSync(path.join(dir, 'summary.json'), 'utf8'))).toMatchObject({ actions: 1, decisions: 1 });
    expect(JSON.parse(readFileSync(path.join(dir, 'run-1.json'), 'utf8')).actions).toMatchObject([
      { kind: 'tap', target: { name: 'Increment' } },
    ]);
  } finally {
    project.cleanup();
    await app.close();
  }
}, 60_000);

it.each([
  { url: '/delivery', issue: 'Express quote unavailable' },
  { url: '/shipping-redirect', issue: '#wrong' },
])('reproduces a delayed failure on $url in the generated regression test', async ({ url, issue }) => {
  const app = await startFixtureApp();
  const project = createProject({
    'tests/delivery.e2e.ts': `import { test } from 'e2e/experimental/fuzz';
      test.fuzz('delivery', { url: '${url}', steps: 2, seed: 2, invariants: { backGoesBack: true } });`,
  });
  const options = { appUrl: app.url, config: { assertionTimeout: 1_000 } };
  try {
    const found = await runExisting(project, options);
    expect(found.report.run.results[0]?.attempts[0]?.error?.message).toContain(issue);
    const dir = runDirectory(project);
    const file = 'tests/regression.e2e.ts';
    copyFileSync(path.join(dir, 'regression.e2e.ts'), path.join(project.dir, file));
    const regression = await runExisting(project, { ...options, runOptions: { files: [file] } });
    const result = regression.report.run.results.find(test => test.selected);
    expect(result?.attempts[0]?.error?.message, JSON.stringify(result)).toContain(issue);
  } finally {
    project.cleanup();
    await app.close();
  }
}, 60_000);

it('fails the run when every fuzz run stops on blocked clicks', async () => {
  const app = await startFixtureApp();
  const project = createProject({
    'tests/covered.e2e.ts': `import { test } from 'e2e/experimental/fuzz';
      test.fuzz('covered', { url: '/covered-control', runs: 2, steps: 4, seed: 1 });`,
  });
  try {
    const found = await runExisting(project, { appUrl: app.url });
    expect(found.exitCode).toBe(1);
    const message = found.report.run.results[0]?.attempts[0]?.error?.message;
    expect(message).toContain('All 2 fuzz runs stopped');
    expect(message).toContain('another element (header) would receive the click');
    const dir = runDirectory(project);
    expect(JSON.parse(readFileSync(path.join(dir, 'summary.json'), 'utf8'))).toMatchObject({
      runs: 2, stoppedRuns: 2,
    });
  } finally {
    project.cleanup();
    await app.close();
  }
}, 60_000);

it('ignores replaced history entries and waits for visible busy wrappers missing from the semantic tree', async () => {
  const app = await startFixtureApp();
  const project = createProject({
    'tests/cart.e2e.ts': `import { test } from 'e2e/experimental/fuzz';
      test.fuzz('updating cart', {
        url: '/recalculate', steps: 2, seed: 1,
        invariants: { noStuckLoading: '200ms', backGoesBack: true },
      });`,
  });
  try {
    const found = await runExisting(project, { appUrl: app.url });
    expect(found.report.run.results[0]?.attempts[0]?.error?.message).toContain('aria-busy persisted for 200 ms');
    const dir = runDirectory(project);
    expect(JSON.parse(readFileSync(path.join(dir, 'summary.json'), 'utf8'))).toMatchObject({
      originalSteps: 2, shrunkSteps: 2, generated: true,
    });
  } finally {
    project.cleanup();
    await app.close();
  }
}, 60_000);
