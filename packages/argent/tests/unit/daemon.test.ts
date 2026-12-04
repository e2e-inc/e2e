import { type ChildProcess, fork, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { startDaemon, stopDaemon } from '../../src/daemon.ts';

vi.mock('node:child_process', async (actual) => ({ ...await actual<typeof import('node:child_process')>(), fork: vi.fn() }));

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

it('takes the reply of a driver whose exit is reported before its reply', async () => {
  const child = Object.assign(new EventEmitter(), { send: vi.fn(), kill: vi.fn() });
  vi.mocked(fork).mockReturnValueOnce(child as unknown as ChildProcess);
  const started = startDaemon({ stateDir: '/state', udid: 'U1' }, {}, new AbortController().signal);
  child.emit('exit', 0, null);
  child.emit('message', { ok: true });
  child.emit('close', 0, null);
  await expect(started).resolves.toBeUndefined();
});
