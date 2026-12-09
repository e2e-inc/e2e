// Lease watchdog: started detached, in its own process group, for every Argent
// lease. All of a lease's teardown runs in the e2e process, so a SIGKILL or
// crash of that process would leave the cloud machine held, the argent-cloud and
// agent-device daemons running and the lease directory behind (or let a pending
// `argent-cloud acquire` take a machine for a dead run). When the owner dies before
// releasing, this does what release() does. A released lease has no directory,
// and then this exits without doing anything. The API key comes in the
// environment, as for every argent-cloud call.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const env = process.env;
const dir = env.ARGENT_LEASE_DIR;
const owner = Number(env.ARGENT_LEASE_OWNER);
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
// As daemon.ts identify(): /proc on Linux, where `ps` may be missing.
const identify = (pid) => {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return { group: Number(fields[2]), start: fields[19] ?? '', command: readFileSync(`/proc/${pid}/cmdline`, 'utf8') };
    }
    const stdout = spawnSync('ps', ['-o', 'pgid=,lstart=,command=', '-p', String(pid)], { encoding: 'utf8', env: { ...env, LC_ALL: 'C' } }).stdout ?? '';
    const match = /^\s*(\d+)\s+(.{24})\s+(.*)$/s.exec(stdout);
    return match ? { group: Number(match[1]), start: match[2], command: match[3] } : undefined;
  } catch { return undefined; }
};
// The owner's start time, as the provider read it: a process that later gets its pid has another one.
// One that cannot be read now (no `ps`) is no sign that the owner exited.
const ownerStart = env.ARGENT_LEASE_OWNER_START;
const ownerAlive = () => alive(owner) && (!ownerStart || (identify(owner)?.start ?? ownerStart) === ownerStart);

while (existsSync(dir) && ownerAlive()) await sleep(1000);
if (existsSync(dir)) {
  let daemon;
  try { daemon = JSON.parse(readFileSync(path.join(dir, 'state', 'daemon.json'), 'utf8')).pid; } catch { /* never started */ }
  // As daemon.ts reap(): the daemon, then its process group (a recorder it left), only if that pid
  // is still the agent-device daemon, and the group only if the daemon leads it. The pid is checked
  // again, by its start time, right before each signal, as it may be reused meanwhile.
  const first = typeof daemon === 'number' ? identify(daemon) : undefined;
  const same = (pid = daemon, then = first) => {
    const now = identify(pid);
    return now?.start === then.start && now.group === then.group;
  };
  // As daemon.ts members(): the group's other processes (a recorder the daemon left), while it runs.
  const members = () => {
    try {
      if (process.platform === 'linux') {
        return readdirSync('/proc').map(Number).filter((pid) => Number.isInteger(pid) && pid !== daemon).flatMap((pid) => {
          const now = identify(pid);
          return now?.group === daemon ? [[pid, now]] : [];
        });
      }
      const stdout = spawnSync('ps', ['-A', '-o', 'pid=,pgid=,lstart='], { encoding: 'utf8', env: { ...env, LC_ALL: 'C' } }).stdout ?? '';
      return stdout.split('\n').flatMap((line) => {
        const match = /^\s*(\d+)\s+(\d+)\s+(.{24})/.exec(line);
        return match && Number(match[2]) === daemon && Number(match[1]) !== daemon ? [[Number(match[1]), { group: daemon, start: match[3] }]] : [];
      });
    } catch { return []; }
  };
  const read = first !== undefined && first.group === daemon ? members() : [];
  // Trusted only if the daemon is still the same after: else they may be of a group that took over its id.
  const others = read.length > 0 && same() ? read : [];
  // The group is the daemon's while its leader or one of those still runs: its id is not reused
  // before all of them exit. A leaderless group with none of them left may be another one.
  const ours = () => same() || others.some(([pid, then]) => same(pid, then));
  if (first?.command.includes('agent-device')) {
    // The daemon never idles out in a lease; the runner it started exits with it.
    if (same()) try { process.kill(daemon, 'SIGTERM'); } catch { /* gone */ }
    for (let waited = 0; waited < 5000 && alive(daemon); waited += 200) await sleep(200);
    if (alive(daemon) && same()) try { process.kill(daemon, 'SIGKILL'); } catch { /* gone */ }
    if (first.group === daemon && alive(-daemon) && ours()) {
      try { process.kill(-daemon, 'SIGINT'); } catch { /* gone */ }
      for (let waited = 0; waited < 5000 && alive(-daemon); waited += 200) await sleep(200);
      if (alive(-daemon) && ours()) try { process.kill(-daemon, 'SIGKILL'); } catch { /* gone */ }
    }
  }
  // The runner's xcodebuild shim tears its tunnel down through the session's daemon, and an argent-cloud
  // call after `daemon stop` would start another one: wait while the shim or its janitor still runs.
  const shimRunning = () => (existsSync(dir) ? readdirSync(dir) : []).filter((entry) => entry.startsWith('argent-xcodebuild-')).some((entry) => {
    try {
      const state = JSON.parse(readFileSync(path.join(dir, entry, 'state.json'), 'utf8'));
      return [state.pid, state.janitor].some((pid) => typeof pid === 'number' && alive(pid));
    } catch { return false; }
  });
  for (let waited = 0; waited < 10_000 && shimRunning(); waited += 250) await sleep(250);
  // As release(): from here on the shim's teardown makes no argent-cloud call.
  try { writeFileSync(path.join(dir, 'released'), ''); } catch { /* removed meanwhile */ }
  // Releases the machine, and makes a `login` still waiting for one fail.
  let loggedOut = false;
  for (let attempt = 1; attempt <= 3 && !loggedOut; attempt++) {
    if (attempt > 1) await sleep(2000);
    loggedOut = spawnSync(env.ARGENT_CLOUD_BIN, ['logout'], { argv0: 'argent-cloud', stdio: 'ignore', timeout: 60_000 }).status === 0;
  }
  if (!loggedOut && env.ARGENT_SHIM_LOG) {
    try { appendFileSync(env.ARGENT_SHIM_LOG, `${new Date().toISOString()} lease-watchdog: argent-cloud logout failed 3 times; session ${env.ARGENT_CLOUD_SESSION} may still hold a machine; lease directory ${dir} kept\n`); } catch { /* no log */ }
  }
  spawnSync(env.ARGENT_CLOUD_BIN, ['daemon', 'stop'], { argv0: 'argent-cloud', stdio: 'ignore', timeout: 30_000 });
  rmSync(path.join(env.HOME || '/tmp', `.sim-remote-daemon-${env.ARGENT_CLOUD_SESSION}.sock`), { force: true });
  // As release(): kept when logout failed, as a sign that the session may still hold a machine.
  if (loggedOut) rmSync(dir, { recursive: true, force: true });
}
