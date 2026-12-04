import { execFile, fork } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DriverRequest } from './driver.ts';

const exec = promisify(execFile);

/** The installed agent-device package: its version and CLI entry, found without importing its private modules. */
export function agentDevice(): { version: string; bin: string } {
  let directory = path.dirname(fileURLToPath(import.meta.resolve('agent-device')));
  while (true) {
    const file = path.join(directory, 'package.json');
    let manifest: unknown;
    try {
      manifest = JSON.parse(readFileSync(file, 'utf8'));
    } catch { /* the entry may be several directories below its package */ }
    if (isRecord(manifest) && manifest['name'] === 'agent-device') {
      const version = manifest['version'];
      const bin = isRecord(manifest['bin']) ? manifest['bin']['agent-device'] : undefined;
      if (typeof version !== 'string' || typeof bin !== 'string') throw new Error(`${file} declares no version or agent-device bin`);
      return { version, bin: path.join(directory, bin) };
    }
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error('Cannot find the installed agent-device package');
    directory = parent;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Starts the agent-device daemon in `request.stateDir` with `env`, from a separate process so the runner's own environment is untouched. */
export function startDaemon(request: DriverRequest, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const entry = new URL(import.meta.url.endsWith('.ts') ? './driver.ts' : './driver.js', import.meta.url);
  return new Promise((resolve, reject) => {
    const child = fork(entry, [], { env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const abort = () => child.kill();
    signal.addEventListener('abort', abort, { once: true });
    let answered = false;
    child.once('error', reject);
    child.once('message', (reply: { ok?: boolean; error?: string }) => {
      answered = true;
      if (reply.ok) resolve();
      else reject(new Error(reply.error ?? 'the Argent driver returned no answer'));
    });
    // 'close', not 'exit': it waits for the IPC channel to end, so a reply sent just before exiting is in.
    child.once('close', (code, exitSignal) => {
      signal.removeEventListener('abort', abort);
      if (!answered) reject(signal.aborted ? signal.reason : new Error(`the Argent driver exited (${exitSignal ?? `code ${code}`}) before the daemon started`));
    });
    child.send(request);
  });
}

/**
 * Stops the daemon in `stateDir`, and with it the runner it keeps on the leased simulator. A lease's
 * daemon never idles out, so one that is still alive a few seconds after `daemon stop` is killed.
 */
export async function stopDaemon(stateDir: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<void> {
  // A daemon whose start was interrupted registers a moment later: wait for it, else it outlives the lease.
  for (const deadline = Date.now() + 5000; !signal.aborted && daemonPid(stateDir) === undefined && existsSync(stateDir) && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const pid = daemonPid(stateDir);
  // agent-device starts its daemon detached, so it leads its own process group, and a shim child it
  // left running (a recorder) is still in that group. The pid is signalled only while it is still that
  // agent-device daemon, and the group only when the daemon leads it; checked while the daemon still runs,
  // with the other processes of its group then, by which a group whose leader is gone is still known.
  const daemon = pid === undefined ? undefined : await identify(pid);
  const read = pid !== undefined && daemon?.group === pid ? await members(pid) : [];
  // Trusted only if the daemon is still the same after: else they may be of a group that took over its id.
  const again = read.length > 0 ? await identify(pid!) : undefined;
  const others = again?.start === daemon?.start && again?.group === daemon?.group ? read : [];
  try {
    await exec(process.execPath, [agentDevice().bin, 'daemon', 'stop', '--state-dir', stateDir, '--clean', '--json'], { env, signal });
  } finally {
    if (pid !== undefined && daemon?.command.includes('agent-device')) await reap(pid, daemon, others);
  }
}

type Identity = { group: number; start: string; command: string };
type Member = [pid: number, Pick<Identity, 'group' | 'start'>];

/** The processes of `group` other than its leader, with their start times: from /proc on Linux, else from `ps`. */
async function members(group: number): Promise<Member[]> {
  try {
    if (process.platform === 'linux') {
      const found: Member[] = [];
      for (const entry of await readdir('/proc')) {
        const pid = Number(entry);
        if (!Number.isInteger(pid) || pid === group) continue;
        try {
          const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
          const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          if (Number(fields[2]) === group) found.push([pid, { group, start: fields[19] ?? '' }]);
        } catch { /* exited meanwhile */ }
      }
      return found;
    }
    const { stdout } = await exec('ps', ['-A', '-o', 'pid=,pgid=,lstart='], { env: { ...process.env, LC_ALL: 'C' } });
    return stdout.split('\n').flatMap((line): Member[] => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.{24})/.exec(line);
      return match && Number(match[2]) === group && Number(match[1]) !== group ? [[Number(match[1]), { group, start: match[3]! }]] : [];
    });
  } catch {
    return [];
  }
}

/**
 * The process group, start time and command line of `pid`: from /proc on Linux, where `ps` may be
 * missing, else from `ps`. A process that later has the same pid has another start time.
 */
async function identify(pid: number): Promise<Identity | undefined> {
  try {
    if (process.platform === 'linux') {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      // pid (comm) state ppid pgrp ... starttime (field 22): comm may hold spaces and parentheses.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return { group: Number(fields[2]), start: fields[19] ?? '', command: (await readFile(`/proc/${pid}/cmdline`, 'utf8')).replaceAll('\0', ' ') };
    }
    // In the C locale, lstart is always 24 characters: "Fri Dec  4 12:39:54 2026".
    const { stdout } = await exec('ps', ['-o', 'pgid=,lstart=,command=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' } });
    const match = /^\s*(\d+)\s+(.{24})\s+(.*)$/s.exec(stdout);
    return match ? { group: Number(match[1]), start: match[2]!, command: match[3]! } : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `pid` is still the process `daemon` identified: checked right before each signal, as the pid may be reused meanwhile. */
async function same(pid: number, daemon: Pick<Identity, 'group' | 'start'>): Promise<boolean> {
  const now = await identify(pid);
  return now?.start === daemon.start && now.group === daemon.group;
}

function daemonPid(stateDir: string): number | undefined {
  try {
    const info: unknown = JSON.parse(readFileSync(path.join(stateDir, 'daemon.json'), 'utf8'));
    return isRecord(info) && typeof info['pid'] === 'number' ? info['pid'] : undefined;
  } catch {
    return undefined;
  }
}

async function reap(pid: number, daemon: Identity, others: Member[]): Promise<void> {
  if (!await exited(pid, 5000) && await same(pid, daemon)) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* gone meanwhile */ }
    if (!await exited(pid, 3000) && await same(pid, daemon)) try { process.kill(pid, 'SIGKILL'); } catch { /* gone meanwhile */ }
  }
  if (daemon.group !== pid) return;
  // The group is the daemon's while its leader, or a process that was in it while the daemon ran (a
  // recorder it left), still runs: its id is not reused before all of them exit. A leaderless group
  // with none of them left may be another one with the same id, so it is left alone.
  const ours = async () => (await Promise.all([[pid, daemon] as Member, ...others].map(([member, identity]) => same(member, identity)))).includes(true);
  if (!await ours()) return;
  // SIGINT first: a recorder then stops its remote recording, which would otherwise keep the simulator busy.
  try { process.kill(-pid, 'SIGINT'); } catch { return; }
  if (!await exited(-pid, 5000) && await ours()) try { process.kill(-pid, 'SIGKILL'); } catch { /* gone meanwhile */ }
}

async function exited(pid: number, withinMs: number): Promise<boolean> {
  for (const deadline = Date.now() + withinMs; ; await new Promise((resolve) => setTimeout(resolve, 200))) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    if (Date.now() >= deadline) return false;
  }
}
