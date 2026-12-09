import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, expect, it } from 'vitest';

const coreRoot = fileURLToPath(new URL('../../../core', import.meta.url));
const { version } = JSON.parse(readFileSync(path.join(coreRoot, 'package.json'), 'utf8')) as { version: string };
const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'e2e-version-skew-')));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Installs a copy of the built `@e2e-dev/core` as `version` and returns the URL of its `realm-slot` module. */
function install(name: string, copied: string): string {
  cpSync(path.join(coreRoot, 'dist'), path.join(dir, name, 'dist'), { recursive: true });
  writeFileSync(path.join(dir, name, 'package.json'), JSON.stringify({ name: '@e2e-dev/core', version: copied, type: 'module' }));
  return pathToFileURL(path.join(dir, name, 'dist', 'internal', 'realm-slot.js')).href;
}

/** Imports each URL in order in one fresh Node.js process and returns what it printed. */
function run(first: string, second: string): string {
  const script = `
const a = await import(${JSON.stringify(first)});
try {
  const b = await import(${JSON.stringify(second)});
  a.realmSlot('e2e.version-skew-test').set(globalThis, 'shared');
  console.log(b.realmSlot('e2e.version-skew-test').get(globalThis));
} catch (error) {
  console.log(error.code + ': ' + error.message);
}`;
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }).trim();
}

it('lets two copies of one version share their slots', () => {
  expect(run(install('a', version), install('b', version))).toBe('shared');
});

it('refuses a copy of another version, naming both', () => {
  const output = run(install('first', version), install('other', '0.0.0-other'));
  expect(output).toContain('INVALID_CONFIG: @e2e-dev/core 0.0.0-other');
  expect(output).toContain(path.join(dir, 'other'));
  expect(output).toContain(`@e2e-dev/core ${version} (${path.join(dir, 'first')})`);
  expect(output).toContain('npm ls e2e @e2e-dev/core');
});
