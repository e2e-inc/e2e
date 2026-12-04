import { type ChildProcess, fork, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { startDaemon, stopDaemon } from '../../src/daemon.ts';
import { fakeDaemon, running } from './fake-daemon.ts';

vi.mock('node:child_process', async (actual) => ({ ...await actual<typeof import('node:child_process')>(), fork: vi.fn() }));
vi.mock('node:fs/promises', async (actual) => {
  const fs = await actual<typeof import('node:fs/promises')>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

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

it('signals no process that took over the daemon\'s pid after the daemon was identified', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'argent-daemon-'));
  roots.push(root);
  // Leads its own group, as the daemon does, so a signal to the group would reach it too.
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  const pid = bystander.pid!;
  // Read from /proc, as on Linux: the agent-device daemon at first, then a process started later.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  let starts = 0;
  vi.mocked(readFile).mockImplementation(async (file) => {
    if (file === `/proc/${pid}/stat`) return `${pid} (node) S 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${starts++ === 0 ? 100 : 200} 0`;
    if (file === `/proc/${pid}/cmdline`) return 'node\0agent-device\0';
    throw new Error(`unexpected read of ${String(file)}`);
  });
  try {
    await mkdir(path.join(root, 'state'));
    await writeFile(path.join(root, 'state', 'daemon.json'), JSON.stringify({ pid }));
    await stopDaemon(path.join(root, 'state'), { ...process.env, HOME: root }, new AbortController().signal).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(bystander.exitCode ?? bystander.signalCode).toBeNull();
  } finally {
    Object.defineProperty(process, 'platform', platform);
    vi.mocked(readFile).mockReset();
    bystander.kill('SIGKILL');
  }
});

it('stops a process left in the daemon\'s group once the daemon is gone', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'argent-daemon-'));
  roots.push(root);
  const { daemon, child } = await fakeDaemon(root, 'now');
  const recorder = await child();
  try {
    await mkdir(path.join(root, 'state'));
    await writeFile(path.join(root, 'state', 'daemon.json'), JSON.stringify({ pid: daemon.pid }));
    await stopDaemon(path.join(root, 'state'), { ...process.env, HOME: root }, new AbortController().signal).catch(() => {});
    expect(running(recorder)).toBe(false);
  } finally {
    daemon.kill('SIGKILL');
    try { process.kill(recorder, 'SIGKILL'); } catch { /* stopped */ }
  }
});

it('signals no leaderless group that has none of the processes it had while the daemon ran', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'argent-daemon-'));
  roots.push(root);
  // The process the daemon starts as it exits stands for one of another group that took over its id.
  const { daemon, child } = await fakeDaemon(root, 'on-sigterm');
  try {
    await mkdir(path.join(root, 'state'));
    await writeFile(path.join(root, 'state', 'daemon.json'), JSON.stringify({ pid: daemon.pid }));
    await stopDaemon(path.join(root, 'state'), { ...process.env, HOME: root }, new AbortController().signal).catch(() => {});
    const bystander = await child();
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      expect(running(bystander)).toBe(true);
    } finally {
      try { process.kill(bystander, 'SIGKILL'); } catch { /* gone */ }
    }
  } finally {
    daemon.kill('SIGKILL');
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
