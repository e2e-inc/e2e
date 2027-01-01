import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const bugs = [
  ['64', 'custom', 'NaN'],
  ['59', 'noCrash', 'Empty gift message'],
  ['23', 'noConsoleErrors', 'Could not remove gift wrap'],
  ['30', 'noStuckLoading', 'progressbar'],
];

function run(seed, args, fixed = false) {
  const result = spawnSync(process.execPath, ['node_modules/e2e/dist/cli/bin.js', ...args, '--config', 'e2e.fuzz.config.ts'], {
    env: { ...process.env, FUZZ_SEED: seed, FUZZ_FIXED: fixed ? '1' : '0', NO_COLOR: '1' },
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  assert.equal(result.status, fixed ? 0 : 1, output);
  return output;
}

const suite = mkdtempSync('tests-fuzz/generated-');
try {
  for (const [seed, kind, message] of bugs) {
    const output = run(seed, ['run', 'tests-fuzz/cart.e2e.ts']);
    const name = output.match(/(run-[\w-]+)[/\\]replay\.json/)?.[1];
    assert.ok(name, output);
    const dir = resolve('.e2e', 'fuzz', name);
    assert.ok(output.includes(resolve(dir, 'replay.json')) && output.includes(resolve('e2e.fuzz.config.ts')), output);
    const stats = JSON.parse(readFileSync(`${dir}/summary.json`, 'utf8'));
    assert.equal(stats.failure.kind, kind, output);
    assert.ok(stats.reproduced && stats.shrunkSteps < stats.originalSteps, output);
    const replay = run(seed, ['fuzz', '--replay', `${dir}/replay.json`]);
    assert.ok(replay.includes(`Fuzz ${kind}`) && replay.includes(message) && replay.includes('Reproduced after'), replay);
    const test = `${suite}/${kind}.e2e.ts`;
    copyFileSync(`${dir}/regression.e2e.ts`, test);
    run(seed, ['run', test], true);
    const broken = run(seed, ['run', test]);
    assert.ok(broken.includes(message), broken);
    console.log(`${kind} (seed ${seed}) found in ${stats.elapsedMs} ms, ${stats.originalSteps} to ${stats.shrunkSteps} steps. Replay confirmed. Regression passed fixed and failed broken. .e2e/fuzz/${name}`);
  }
} finally {
  rmSync(suite, { recursive: true, force: true });
}
