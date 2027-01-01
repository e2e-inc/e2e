import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = fileURLToPath(new URL('./bin/oxlint', import.meta.resolve('oxlint/package.json')));

it('loads the published Oxlint presets and scopes diagnostics to e2e files', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'e2e-oxlint-'));
  try {
    const directory = join(cwd, 'node_modules', '@e2e-dev', 'eslint-plugin');
    mkdirSync(directory, { recursive: true });
    for (const file of ['package.json', 'dist', 'oxlint.json', 'oxlint-strict.json']) {
      cpSync(join(root, file), join(directory, file), { recursive: true });
    }
    writeFileSync(join(cwd, 'fixture.e2e.ts'), `import { test as base } from '@e2e-dev/web';
      import type { Agent } from 'e2e';
      const test = base.extend<{ cart: string }>({ cart: async ({}, use) => { await use('x'); } });
      test('checkout', ({ agent }) => complete(agent));
      function complete(agent: Agent) { return agent.assert('finished'); }
    `);
    const source = `import { test as base } from '@e2e-dev/web';
      const test = base.extend<{ cart: string }>({ cart: async ({ screen }, use) => use(screen.title) });
      test.only('checkout', async ({ screen }) => { await screen.pause(); screen.getByText('Buy').tap(); });
      test.skip('refund', () => {});
    `;
    writeFileSync(join(cwd, 'cart.e2e.ts'), source);
    writeFileSync(join(cwd, 'cart.ts'), source);
    for (const strict of [false, true]) {
      const json = strict ? 'oxlint-strict.json' : 'oxlint.json';
      const preset = strict ? 'oxlintStrict' : 'oxlint';
      const expectedSeverity = strict ? 'error' : 'warning';
      writeFileSync(join(cwd, '.oxlintrc.json'), JSON.stringify({ extends: ['./node_modules/@e2e-dev/eslint-plugin/' + json] }));
      writeFileSync(join(cwd, 'oxlint.config.ts'), `import e2e from '@e2e-dev/eslint-plugin'; export default { extends: [e2e.configs.${preset}] };`);
      for (const config of ['.oxlintrc.json', 'oxlint.config.ts']) {
        const result = spawnSync(process.execPath, [cli, '-c', config, '-f', 'json', 'cart.ts', 'cart.e2e.ts', 'fixture.e2e.ts'], { cwd, encoding: 'utf8' });
        expect(result.status, result.stderr || result.stdout).toBe(1);
        const { diagnostics } = JSON.parse(result.stdout) as { diagnostics: { code: string; filename: string; severity: string }[] };
        expect(diagnostics.filter(({ filename }) => filename === 'fixture.e2e.ts')).toEqual([]);
        const errors = diagnostics.filter(({ code }) => code.startsWith('e2e('));
        expect(errors.map(({ filename, severity, code }) => [filename, severity, code])).toEqual(expect.arrayContaining([
          ['cart.e2e.ts', 'error', 'e2e(no-focused-tests)'],
          ['cart.e2e.ts', 'error', 'e2e(missing-await)'],
          ['cart.e2e.ts', 'error', 'e2e(no-screen-pause)'],
          ['cart.e2e.ts', expectedSeverity, 'e2e(expect-expect)'],
          ['cart.e2e.ts', expectedSeverity, 'e2e(no-skipped-tests)'],
        ]));
        expect(errors).toHaveLength(5);
      }
    }
    const fixes = `import { test, unique, type Locator } from 'e2e';
      async function submit(button: Locator) { button.click(); }
      function removeCredentials(request: URLSearchParams) { request.delete('token'); }
      test('save', async ({ screen, users, agent }) => {
        await users.getByRole('admin');
        const frame = await screen.frameLocator('#cart');
        const save = await frame.getByText('Save');
        await submit(save);
        removeCredentials(new URLSearchParams());
        await agent.act('enter {id}', { params: { id: unique('abc').value } });
        await agent.assert('saved');
      });
    `;
    const file = join(cwd, 'save.e2e.ts');
    writeFileSync(file, fixes);
    const result = spawnSync(process.execPath, [cli, '-c', '.oxlintrc.json', '--fix', '-f', 'json', 'save.e2e.ts'], { cwd, encoding: 'utf8' });
    expect(result.status, result.stderr || result.stdout).toBe(1);
    expect(JSON.parse(result.stdout).diagnostics).toMatchObject([
      { code: 'e2e(missing-await)' },
      { code: 'e2e(valid-agent-params)' },
    ]);
    expect(readFileSync(file, 'utf8')).toBe(fixes.replace('await screen.', 'screen.').replace('await frame.', 'frame.'));
    const customLocator = `interface Locator { first(): Promise<string>; }
      export async function load(locator: Locator) { return await locator.first(); }
    `;
    const customFile = join(cwd, 'custom.e2e.ts');
    writeFileSync(customFile, customLocator);
    const customResult = spawnSync(process.execPath, [cli, '-c', '.oxlintrc.json', '--fix', '-f', 'json', 'custom.e2e.ts'], { cwd, encoding: 'utf8' });
    expect(customResult.status, customResult.stderr || customResult.stdout).toBe(0);
    expect(readFileSync(customFile, 'utf8')).toBe(customLocator);
    const typedHelpers = `import type { APIRequest, SetupSession } from 'e2e';
      import type { WebApp, WebScreen } from '@e2e-dev/web/engine';
      export async function start(app: WebApp, request: APIRequest, session: SetupSession, screen: WebScreen) {
        app.open();
        request.post('/seed');
        session.save('auth');
        screen.pause();
      }
    `;
    const typedFile = join(cwd, 'typed.e2e.ts');
    writeFileSync(typedFile, typedHelpers);
    const typedResult = spawnSync(process.execPath, [cli, '-c', '.oxlintrc.json', '-f', 'json', 'typed.e2e.ts'], { cwd, encoding: 'utf8' });
    expect(typedResult.status, typedResult.stderr || typedResult.stdout).toBe(1);
    expect((JSON.parse(typedResult.stdout) as { diagnostics: { code: string }[] }).diagnostics.map((d) => d.code)).toEqual([
      'e2e(missing-await)',
      'e2e(missing-await)',
      'e2e(missing-await)',
      'e2e(missing-await)',
      'e2e(no-screen-pause)',
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
