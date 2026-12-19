/**
 * What an app command a run with the result cache starts notes through
 * `runtime-reads-preload.ts`: each Node process it runs writes its local
 * requests and listening ports to the run's log directory, and removes the
 * sentinel once it cannot note all of them. A test worker notes the env
 * keys the project reads as well.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { useTempDirs } from '../helpers/git-repo.ts';

const PRELOAD = new URL('../../src/run/runtime-reads-preload.ts', import.meta.url).href;

const RUNTIME_READS = new URL('../../src/run/runtime-reads.ts', import.meta.url).href;

const tempDir = useTempDirs();

/**
 * Runs `script` from the project at `<checkout>/apps/web` under the
 * preload, after the `before` preload when given, and returns each
 * `[kind, path]` the process noted, with whether the sentinel is still there.
 */
function observe(script: string, before?: string) {
  const checkout = tempDir();
  const root = path.join(checkout, 'apps', 'web');
  const logs = tempDir();
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(logs, 'observing'), '[]');
  writeFileSync(path.join(root, 'script.mjs'), script);
  writeFileSync(path.join(checkout, 'shared.txt'), 'shared\n');

  const preloads = before === undefined ? [PRELOAD] : [`data:text/javascript,${encodeURIComponent(before)}`, PRELOAD];
  const run = spawnSync(process.execPath, [...preloads.flatMap((preload) => ['--import', preload]), 'script.mjs'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, E2E_RUNTIME_READS_DIR: logs },
  });
  expect(run.stderr).toBe('');

  const noted = readdirSync(logs)
    .filter((name) => name.endsWith('.jsonl'))
    .flatMap((name) => readFileSync(path.join(logs, name), 'utf8').trim().split('\n'))
    .map((line): unknown[] => JSON.parse(line))
    .map(([, kind, file]) => [kind, file]);

  return { noted, observing: existsSync(path.join(logs, 'observing')) };
}

describe('runtime reads preload', () => {
  it('notes each loopback request by its origin and pathname, on an IPv6 address or another port too', () => {
    const { noted } = observe(`import { get } from 'node:http';

await new Promise((resolve) => get('http://[::1]:2/v6').on('error', resolve));
await new Promise((resolve) => get('http://127.0.0.1:2/other').on('error', resolve));
await fetch('http://localhost:2/fetched').catch(() => undefined);
`);

    expect(noted.filter(([kind]) => kind === 'request').toSorted()).toEqual([
      ['request', 'http://127.0.0.1:2/other'],
      ['request', 'http://[::1]:2/v6'],
      ['request', 'http://localhost:2/fetched'],
    ]);
  });

  it('notes a request to the unspecified IPv6 address or an IPv4-mapped loopback address, which reach a server on this computer', () => {
    const { noted } = observe(`import { get } from 'node:http';

await new Promise((resolve) => get('http://[::]:2/any').on('error', resolve));
await fetch('http://[::ffff:127.0.0.1]:2/mapped').catch(() => undefined);
`);

    expect(noted.filter(([kind]) => kind === 'request').toSorted()).toEqual([
      ['request', 'http://[::]:2/any'],
      ['request', 'http://[::ffff:7f00:1]:2/mapped'],
    ]);
  });

  it('notes a request at the port it connects to, whatever port or host its Host header names', () => {
    const { noted } = observe(`import { createServer, get } from 'node:http';

const server = createServer((request, response) => response.end()).listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const { port } = server.address();

for (const [path, host] of [['/portless', '127.0.0.1'], ['/other-port', '127.0.0.1:1'], ['/named', 'example.com']]) {
  await new Promise((resolve) => get({ host: '127.0.0.1', port, path, headers: { host } }, (response) => response.resume().on('end', resolve)));
}

server.close();
`);
    const port = noted.find(([kind]) => kind === 'listen')?.[1];

    expect(noted.filter(([kind]) => kind === 'request')).toEqual([
      ['request', `http://127.0.0.1:${port}/portless`],
      ['request', `http://127.0.0.1:${port}/other-port`],
      ['request', `http://127.0.0.1:${port}/named`],
    ]);
  });

  it('notes the port each server of the process listens on', () => {
    const { noted } = observe(`import { createServer } from 'node:http';

const server = createServer().listen(0, '127.0.0.1', () => server.close());
`);

    expect(noted).toContainEqual(['listen', expect.stringMatching(/^[1-9]\d*$/u)]);
  });

  it('notes no file the process reads and no module it loads', () => {
    const { noted } = observe(`import { readFileSync } from 'node:fs';

readFileSync('../../shared.txt');
await import('node:path');
`);

    expect(noted).toEqual([]);
  });

  it('removes the sentinel when it cannot observe the ports the process listens on', () => {
    const { observing } = observe("import { readFileSync } from 'node:fs';\n\nreadFileSync('../../shared.txt');\n", "import net from 'node:net'; net.Server.prototype.listen = undefined;");

    expect(observing).toBe(false);
  });

  it('keeps the sentinel while it notes all the process used', () => {
    const { observing } = observe("import { readFileSync } from 'node:fs';\n\nreadFileSync('../../shared.txt');\n");

    expect(observing).toBe(true);
  });
});

/**
 * The env keys a test worker notes as the project at `<checkout>/apps/web`,
 * with `files` in it, runs `test.mjs`.
 */
function workerEnv(files: Readonly<Record<string, string>>): string[] {
  const checkout = tempDir();
  const root = path.join(checkout, 'apps', 'web');

  for (const [relative, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    writeFileSync(path.join(root, relative), content);
  }

  writeFileSync(
    path.join(root, 'worker.mjs'),
    `import { notedReads, observeReads } from '${RUNTIME_READS}';\n\nobserveReads({ env: { root: ${JSON.stringify(root)}, top: ${JSON.stringify(checkout)} }, origins: [] });\nawait import('./test.mjs');\nprocess.stdout.write(JSON.stringify(notedReads()));\n`,
  );

  const run = spawnSync(process.execPath, ['worker.mjs'], { cwd: root, encoding: 'utf8', env: { ...process.env, APP_FLAG: 'on' } });
  expect(run.stderr).toBe('');
  const noted: unknown = JSON.parse(run.stdout);

  return Array.isArray(noted) ? noted.filter((key) => typeof key === 'string' && key.startsWith('env:')) : [];
}

describe('test worker env keys', () => {
  it('notes the env keys a project whose package is named e2e reads', () => {
    const noted = workerEnv({ 'package.json': JSON.stringify({ name: 'e2e' }), 'test.mjs': 'export const flag = process.env.APP_FLAG;\n' });

    expect(noted).toContain('env:APP_FLAG');
  });

  it('counts the whole env for a test that lists it through an installed package', () => {
    const noted = workerEnv({
      'node_modules/settings/package.json': JSON.stringify({ name: 'settings', type: 'module', exports: './index.js' }),
      'node_modules/settings/index.js': 'export const settings = () => ({ ...process.env, flag: process.env.APP_FLAG });\n',
      'test.mjs': "import { settings } from 'settings';\n\nexport const flag = settings().flag;\n",
    });

    expect(noted).toContain('env:*');
  });

  it('counts no env key a package reads as an e2e package loads it during a test, and still the keys the test and its packages read', () => {
    const noted = workerEnv({
      'node_modules/@e2e-dev/engine/package.json': JSON.stringify({ name: '@e2e-dev/engine', type: 'module', exports: './index.js' }),
      'node_modules/@e2e-dev/engine/index.js': "export const start = () => import('driver');\n",
      'node_modules/driver/package.json': JSON.stringify({ name: 'driver', main: 'index.js' }),
      'node_modules/driver/index.js': 'module.exports = { keys: Object.keys(process.env), flag: process.env.DRIVER_FLAG };\n',
      'node_modules/settings/package.json': JSON.stringify({ name: 'settings', type: 'module', exports: './index.js' }),
      'node_modules/settings/index.js': 'export const flag = process.env.SETTINGS_FLAG;\n',
      'test.mjs': "import { start } from '@e2e-dev/engine';\nimport { flag } from 'settings';\n\nawait start();\n\nexport const read = [flag, process.env.APP_FLAG];\n",
    });

    expect(noted).toEqual(expect.arrayContaining(['env:APP_FLAG', 'env:SETTINGS_FLAG']));
    expect(noted).not.toContain('env:*');
    expect(noted).not.toContain('env:DRIVER_FLAG');
  });

  it('notes the env key a package an e2e package loaded reads when the test calls it', () => {
    const noted = workerEnv({
      'node_modules/@e2e-dev/engine/package.json': JSON.stringify({ name: '@e2e-dev/engine', type: 'module', exports: './index.js' }),
      'node_modules/@e2e-dev/engine/index.js': "export const start = () => import('driver');\n",
      'node_modules/driver/package.json': JSON.stringify({ name: 'driver', main: 'index.js' }),
      'node_modules/driver/index.js': 'module.exports = { flag: process.env.DRIVER_FLAG, read: () => process.env.CALLED_FLAG };\n',
      'test.mjs': "import { start } from '@e2e-dev/engine';\n\nconst driver = await start();\n\nexport const called = driver.default.read();\n",
    });

    expect(noted).toContain('env:CALLED_FLAG');
    expect(noted).not.toContain('env:DRIVER_FLAG');
  });
});
