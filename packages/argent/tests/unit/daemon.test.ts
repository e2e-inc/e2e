import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { stopDaemon } from '../../src/daemon.ts';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it('leaves alone a process that took over the pid of a daemon.json, which is not an agent-device daemon', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'argent-daemon-'));
  roots.push(root);
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    await mkdir(path.join(root, 'state'));
    await writeFile(path.join(root, 'state', 'daemon.json'), JSON.stringify({ pid: bystander.pid }));
    await stopDaemon(path.join(root, 'state'), { ...process.env, HOME: root }, new AbortController().signal).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(bystander.exitCode ?? bystander.signalCode).toBeNull();
  } finally {
    bystander.kill('SIGKILL');
  }
});
