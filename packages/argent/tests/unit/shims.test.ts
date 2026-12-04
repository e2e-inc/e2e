import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { agentDevice } from '../../src/daemon.ts';
import { fakeDaemon, running } from './fake-daemon.ts';

const shims = fileURLToPath(new URL('../../shims/', import.meta.url));
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

// On a Mac the platform is darwin already.
it.runIf(process.platform === 'linux')('tells agent-device and the lease driver they run on a Mac, and no other node script', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'argent-preload-'));
  roots.push(root);
  const printer = path.join(root, 'print-platform.cjs');
  await writeFile(printer, 'console.log(process.platform); process.exit(0);\n');
  // The printer exits before the entry runs, so the entry is only named.
  const platform = (entry: string) => execFileSync(process.execPath, ['--require', path.join(shims, 'agent-device-host.cjs'), '--require', printer, entry], { encoding: 'utf8' }).trim();
  expect(platform(agentDevice().bin)).toBe('darwin');
  expect(platform(fileURLToPath(new URL('../../src/driver.ts', import.meta.url)))).toBe('darwin');
  expect(platform(printer)).toBe('linux');
});

// Only Linux has /proc to read a process group from without `ps`.
it.runIf(process.platform === 'linux')('stops the lease\'s agent-device daemon after the owner died, without `ps`', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'argent-watchdog-'));
  roots.push(root);
  const lease = path.join(root, 'lease');
  await mkdir(path.join(lease, 'state'), { recursive: true });
  const simRemote = path.join(root, 'sim-remote');
  await writeFile(simRemote, '#!/bin/sh\nexit 0\n');
  await chmod(simRemote, 0o755);
  // Named like the daemon, leading its own process group as agent-device's does.
  const daemon = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'agent-device'], { detached: true, stdio: 'ignore' });
  const daemonExit = new Promise((resolve) => daemon.once('exit', resolve));
  try {
    await writeFile(path.join(lease, 'state', 'daemon.json'), JSON.stringify({ pid: daemon.pid }));
    const owner = spawnSync(process.execPath, ['-e', '']).pid;
    const watchdog = spawn(process.execPath, [path.join(shims, 'lease-watchdog.mjs')], {
      stdio: 'ignore',
      // No `ps` on PATH, as in a slim container.
      env: { PATH: root, HOME: root, ARGENT_LEASE_DIR: lease, ARGENT_LEASE_OWNER: String(owner), SIM_REMOTE_BIN: simRemote, SIM_REMOTE_SESSION: 'test' },
    });
    await new Promise((resolve) => watchdog.once('exit', resolve));
    expect(await Promise.race([daemonExit.then(() => 'stopped'), new Promise((resolve) => setTimeout(resolve, 1000, 'running'))])).toBe('stopped');
    expect(existsSync(lease)).toBe(false);
  } finally {
    daemon.kill('SIGKILL');
  }
});

/**
 * Runs the lease watchdog for the stand-in daemon `pid`, if any, once its owner has died, until it
 * exits, failing after 10 s; `env` adds to its environment. Returns the lease directory.
 */
async function runWatchdog(root: string, pid?: number, env: Record<string, string> = {}, logout = 'exit 0'): Promise<string> {
  const lease = path.join(root, 'lease');
  await mkdir(path.join(lease, 'state'), { recursive: true });
  const simRemote = path.join(root, 'sim-remote');
  await writeFile(simRemote, `#!/bin/sh\n[ "$1" = logout ] && ${logout}\nexit 0\n`);
  await chmod(simRemote, 0o755);
  if (pid !== undefined) await writeFile(path.join(lease, 'state', 'daemon.json'), JSON.stringify({ pid }));
  const owner = spawnSync(process.execPath, ['-e', '']).pid;
  const child = spawn(process.execPath, [path.join(shims, 'lease-watchdog.mjs')], {
    stdio: 'ignore',
    env: { PATH: process.env.PATH, HOME: root, ARGENT_LEASE_DIR: lease, ARGENT_LEASE_OWNER: String(owner), SIM_REMOTE_BIN: simRemote, SIM_REMOTE_SESSION: 'test', ...env },
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  let timer: NodeJS.Timeout | undefined;
  const done = await Promise.race([exited.then(() => true), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 10_000); })]);
  clearTimeout(timer);
  if (!done) {
    child.kill('SIGKILL');
    await exited;
    throw new Error('the watchdog did not exit within 10 s');
  }
  return lease;
}

it('releases the lease once its owner\'s pid is another process\'s', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'argent-watchdog-'));
  roots.push(root);
  // Runs under the owner's pid, but started at another time than the owner did.
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    const lease = await runWatchdog(root, undefined, { ARGENT_LEASE_OWNER: String(other.pid), ARGENT_LEASE_OWNER_START: 'Thu Jan  1 00:00:00 1970' });
    expect(existsSync(lease)).toBe(false);
  } finally {
    other.kill('SIGKILL');
  }
});

it('keeps the lease directory when logout fails', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'argent-watchdog-'));
  roots.push(root);
  const lease = await runWatchdog(root, undefined, { ARGENT_SHIM_LOG: path.join(root, 'watchdog.log') }, 'exit 1');
  expect(existsSync(lease)).toBe(true);
  expect(readFileSync(path.join(root, 'watchdog.log'), 'utf8')).toContain('logout failed 3 times');
});

it('stops a process left in the daemon\'s group once its owner died', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'argent-watchdog-'));
  roots.push(root);
  const { daemon, child } = await fakeDaemon(root, 'now');
  const recorder = await child();
  try {
    await runWatchdog(root, daemon.pid!);
    expect(running(recorder)).toBe(false);
  } finally {
    daemon.kill('SIGKILL');
    try { process.kill(recorder, 'SIGKILL'); } catch { /* stopped */ }
  }
});

it('signals no leaderless group that has none of the processes it had while the daemon ran, after its owner died', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'argent-watchdog-'));
  roots.push(root);
  // The process the daemon starts as it exits stands for one of another group that took over its id.
  const { daemon, child } = await fakeDaemon(root, 'on-sigterm');
  try {
    await runWatchdog(root, daemon.pid!);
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
