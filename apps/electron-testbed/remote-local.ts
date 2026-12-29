import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { electron } from '@e2e-dev/electron';
import { serveEngine } from '@e2e-dev/remote';

const project = import.meta.dirname;
const token = randomBytes(16).toString('hex');
const host = await serveEngine({ engine: electron, port: 0, token, projectRoot: project });

function run(label: string, args: readonly string[], env: Record<string, string> = {}): Promise<number | null> {
  const child = spawn(
    process.execPath,
    ['node_modules/e2e/dist/cli/bin.js', 'run', '--config', 'e2e.remote.config.ts', '--output', `.e2e/remote/${label}`, ...args],
    { cwd: project, stdio: 'inherit', env: { ...process.env, E2E_REMOTE_ENDPOINT: host.endpoint, E2E_REMOTE_TOKEN: token, ...env } },
  );
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
}

function stamped(directory: string, stamp: string): string {
  const { main } = JSON.parse(readFileSync(path.join(project, 'package.json'), 'utf8')) as { main: string };
  const build = path.join(directory, 'build');
  cpSync(path.join(project, 'app'), path.join(build, 'app'), { recursive: true });
  writeFileSync(path.join(build, 'package.json'), `${JSON.stringify({ name: 'electron-testbed', private: true, main }, null, 2)}\n`);
  const page = path.join(build, 'app/index.html');
  writeFileSync(page, readFileSync(page, 'utf8').replace('</body>', `<p data-testid="build">build ${stamp}</p></body>`));
  return build;
}

const scratch = mkdtempSync(path.join(tmpdir(), 'e2e-remote-local-'));
const failed: string[] = [];
try {
  if ((await run('suite', ['--retries', '1'])) !== 0) failed.push('the testbed suite through a remote host');
  const stamp = randomBytes(8).toString('hex');
  const upload = { E2E_REMOTE_UPLOAD: stamped(scratch, stamp), E2E_REMOTE_STAMP: stamp };
  if ((await run('upload', [], upload)) !== 0) failed.push('a build uploaded from the runner');
} finally {
  await host.close();
  rmSync(scratch, { recursive: true, force: true });
}
if (failed.length > 0) {
  console.error(`Failed: ${failed.join('; ')}`);
  process.exit(1);
}
