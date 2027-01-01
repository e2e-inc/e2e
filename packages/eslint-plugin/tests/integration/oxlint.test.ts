import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
    for (const file of ['package.json', 'dist', 'oxlint.json']) {
      cpSync(join(root, file), join(directory, file), { recursive: true });
    }
    writeFileSync(join(cwd, 'clean.e2e.ts'), `import { test as base } from '@e2e-dev/web';
      import { expect } from 'e2e';
      const test = base.extend<{ cart: string }>({ cart: async ({}, use) => { await use('x'); } });
      test('checkout', async ({ screen }) => { await expect(screen.getByText('Buy')).toBeVisible(); });
    `);
    const source = `import { test } from '@e2e-dev/web';
      import { expect, unique } from 'e2e';
      test.only('checkout', async ({ agent, screen }) => {
        const id = unique('order');
        await screen.pause();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(await screen.getByText('Buy').isVisible()).toBe(true);
        await agent.act('buy {id}', { params: { id: id.value } });
      });
    `;
    writeFileSync(join(cwd, 'cart.e2e.ts'), source);
    writeFileSync(join(cwd, 'cart.ts'), source);
    writeFileSync(join(cwd, '.oxlintrc.json'), JSON.stringify({ extends: ['./node_modules/@e2e-dev/eslint-plugin/oxlint.json'] }));
    writeFileSync(join(cwd, 'oxlint.config.ts'), `import e2e from '@e2e-dev/eslint-plugin'; export default { extends: [e2e.configs.oxlint] };`);
    for (const config of ['.oxlintrc.json', 'oxlint.config.ts']) {
      const result = spawnSync(process.execPath, [cli, '-c', config, '-f', 'json', 'cart.ts', 'cart.e2e.ts', 'clean.e2e.ts'], { cwd, encoding: 'utf8' });
      expect(result.status, result.stderr || result.stdout).toBe(1);
      const { diagnostics } = JSON.parse(result.stdout) as { diagnostics: { code: string; filename: string; severity: string }[] };
      expect(diagnostics.filter(({ filename }) => filename !== 'cart.e2e.ts')).toEqual([]);
      expect(diagnostics.map(({ severity, code }) => [severity, code])).toEqual(expect.arrayContaining([
        ['error', 'e2e(no-focused-tests)'],
        ['error', 'e2e(no-screen-pause)'],
        ['error', 'e2e(no-test-sleep)'],
        ['error', 'e2e(prefer-web-first-assertions)'],
        ['error', 'e2e(valid-agent-params)'],
      ]));
      expect(diagnostics).toHaveLength(5);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
