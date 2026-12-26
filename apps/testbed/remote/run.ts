/**
 * `pnpm test:remote`: the default suite with the runner on this machine and
 * the browser on another one. Packs @e2e-dev/core, dom, web, electron, and
 * remote as they would publish, builds the host image from the tarballs
 * (remote/Dockerfile), starts it, and runs each scenario below against it
 * through `e2e.remote.config.ts`. The Electron scenarios run the Electron
 * testbed's suite the same way, through its own `e2e.remote.config.ts`.
 * Needs Docker and built packages.
 *
 *   node remote/run.ts                    every scenario
 *   node remote/run.ts --only busy,cut    some of them, by name
 *
 * Runner output and container logs land in `.e2e-remote/logs/`. Exits 1 when
 * a scenario fails. Containers are named `e2e-remote-<pid>-...` and removed
 * on the way out; local ports come from 4500-4549.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, createWriteStream, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { electronKnownFailures, knownFailures, type KnownFailure } from './known-failures.ts';
import { relay, slowProxy } from './proxies.ts';

const testbed = path.join(import.meta.dirname, '..');
const repo = path.join(testbed, '../..');
const electronTestbed = path.join(repo, 'apps/electron-testbed');
/** Where the Electron testbed's runs write their reports, under that project. */
const electronResults = '.e2e/remote';
const work = path.join(testbed, '.e2e-remote');
const logs = path.join(work, 'logs');
const context = path.join(work, 'context');
const image = 'e2e-remote-testbed:local';
const prefix = `e2e-remote-${process.pid}-${randomBytes(3).toString('hex')}`;
const token = randomBytes(16).toString('hex');
const packed = ['core', 'dom', 'web', 'electron', 'remote'] as const;
/** A file small enough to answer in a second, for the scenarios that only need one run to start. */
const probe = 'tests/smoke.e2e.ts';
/**
 * One retry for the runs that must pass. Now and then one of close to 700
 * browser tests on shared workers fails for a reason that does not repeat; a
 * test that passes its retry is printed as flaky, not hidden.
 */
const retry = ['--retries', '1'];
/** Test files by their name in `tests/`. */
const files = (...names: string[]) => names.map((name) => `tests/${name}.e2e.ts`);
/**
 * What runs across the 5 s connection cut: files whose tests set no deadline
 * of their own and watch nothing the page shows only briefly, since a
 * deadline counts on the runner's clock and the outage uses it up. For the
 * same reason the default 5 s expect deadline is raised.
 */
const cutArgs = [
  ...retry,
  '--assertion-timeout',
  '30000',
  ...files(
    'auth.setup',
    'board',
    'check',
    'dashboard',
    'dialog',
    'download',
    'forms',
    'keyboard',
    'locator-query',
    'request-continue',
    'request-fallback',
    'request-fulfill',
    'route',
    'selectors-role',
    'set-input-files',
    'todos',
  ),
];
/** Fewer tests than this across the cut means the selection broke. */
const cutFloor = 200;
/**
 * What runs across the 100 ms round trip: navigation, dialogs, uploads,
 * downloads, and route handlers, in files with no deadline shorter than a
 * few round trips. Every request waits out the delay, so the list is short.
 */
const latencyArgs = [...retry, ...files('auth.setup', 'board', 'dashboard', 'dialog', 'download', 'forms', 'request-fulfill', 'set-input-files', 'todos')];
const latencyFloor = 80;
/**
 * What runs when the host goes away. Each file still to start then waits out
 * a 30 s engine start before it fails, so few files, and two workers so the
 * run is still going when the host is taken away.
 */
const goneArgs = ['--workers', '2', ...files('keyboard', 'check', 'locator-query', 'selectors-role')];
/** Fewer tests than this in a full run means the selection broke, not that the suite passed. */
const fullSuiteFloor = 600;
/** The same floor for the Electron testbed's suite. */
const electronFloor = 60;
/**
 * What runs through nginx: the latency selection, which covers navigation,
 * dialogs, uploads, downloads, and route handlers, and one body too large
 * for a stock proxy to pass in one request.
 */
const proxyArgs = [...latencyArgs, 'tests-remote/large-body.e2e.ts'];
/** The stock image, by the digest of its multi-arch index. Only `remote/nginx.conf` is added. */
const nginx = 'nginx:1.29@sha256:1881968aff6f7cdcc4b888c00a11f4ce241ad7ec957e0cb4a9e19e93a3ff87ea';
/** The name nginx reaches the host container by, as `remote/nginx.conf` spells it. */
const upstream = 'e2e-remote-host';

/** A scenario failed an expectation. The message is the whole report. */
class Failed extends Error {}

/** Throw `Failed` unless `condition` holds. */
function must(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Failed(message);
}

interface Output {
  code: number | null;
  text: string;
}

/** Run a command to its end and collect what it printed. */
async function sh(command: string, args: readonly string[], cwd = testbed): Promise<Output> {
  const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  child.stdout.on('data', (chunk: Buffer) => (text += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (text += chunk.toString()));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  return { code, text };
}

/** Run a command that has to succeed. */
async function ok(command: string, args: readonly string[], cwd = testbed): Promise<string> {
  const result = await sh(command, args, cwd);
  if (result.code !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${result.code}\n${result.text}`);
  return result.text;
}

const taken = new Set<number>();

/** A port in 4500-4549 nothing listens on, tried from a random start so parallel runs spread out. */
async function freePort(): Promise<number> {
  const start = randomBytes(1)[0]! % 50;
  for (let offset = 0; offset < 50; offset += 1) {
    const port = 4500 + ((start + offset) % 50);
    if (taken.has(port)) continue;
    const free = await new Promise<boolean>((resolve) => {
      const server = net.createServer();
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
    if (free) {
      taken.add(port);
      return port;
    }
  }
  throw new Error('No free port in 4500-4549');
}

/** Pack the packages a host installs and lay out the image's build context. */
async function stage(): Promise<void> {
  const playwright = (JSON.parse(readFileSync(path.join(repo, 'packages/web/package.json'), 'utf8')) as { dependencies: Record<string, string> })
    .dependencies['playwright-core'];
  const dockerfile = readFileSync(path.join(import.meta.dirname, 'Dockerfile'), 'utf8');
  if (!dockerfile.includes(`playwright:v${playwright}-`)) {
    throw new Error(`remote/Dockerfile must start from the Playwright ${playwright} image that @e2e-dev/web pins; update its tag and digest`);
  }
  rmSync(context, { recursive: true, force: true });
  const tarballs = path.join(context, 'pkgs');
  mkdirSync(tarballs, { recursive: true });
  for (const name of packed) {
    const before = new Set(readdirSync(tarballs));
    await ok('pnpm', ['pack', '--pack-destination', tarballs], path.join(repo, 'packages', name));
    const tarball = readdirSync(tarballs).find((file) => !before.has(file));
    if (tarball === undefined) throw new Error(`pnpm pack wrote no tarball for packages/${name}`);
    renameSync(path.join(tarballs, tarball), path.join(tarballs, `${name}.tgz`));
  }
  const local = Object.fromEntries(packed.map((name) => [`@e2e-dev/${name}`, `file:./pkgs/${name}.tgz`]));
  const electronApp = JSON.parse(readFileSync(path.join(electronTestbed, 'package.json'), 'utf8')) as { main: string; devDependencies: Record<string, string> };
  // The Electron the testbed app is developed against, which the hosted engine finds from the host's project.
  const dependencies = { ...local, electron: electronApp.devDependencies['electron'] };
  // The overrides make the engine's own dependencies on core and dom resolve to these tarballs too, not to npm.
  writeFileSync(
    path.join(context, 'package.json'),
    `${JSON.stringify({ name: 'remote-host', private: true, type: 'module', dependencies, overrides: local }, null, 2)}\n`,
  );
  cpSync(path.join(testbed, 'app'), path.join(context, 'app'), { recursive: true });
  stageElectronApp(path.join(context, 'electron-testbed'), electronApp.main);
  cpSync(path.join(import.meta.dirname, 'host.mjs'), path.join(context, 'host.mjs'));
}

/** Lay out the Electron testbed app as a project: its sources and a manifest that names its main script. */
function stageElectronApp(directory: string, main: string, stamp?: string): void {
  mkdirSync(directory, { recursive: true });
  cpSync(path.join(electronTestbed, 'app'), path.join(directory, 'app'), { recursive: true });
  writeFileSync(path.join(directory, 'package.json'), `${JSON.stringify({ name: 'electron-testbed', private: true, main }, null, 2)}\n`);
  if (stamp === undefined) return;
  const page = path.join(directory, 'app/index.html');
  const html = readFileSync(page, 'utf8');
  if (!html.includes('</body>')) throw new Error(`${page} has no </body> to stamp the build before`);
  writeFileSync(page, html.replace('</body>', `<p data-testid="build">build ${stamp}</p></body>`));
}

/**
 * What a host container serves: the web engine, the Electron engine on the
 * app in the image, or the Electron engine that also takes a runner's build.
 */
type HostKind = 'web' | 'electron' | 'electron-uploads';

interface Host {
  name: string;
  port: number;
  endpoint: string;
}

const containers = new Set<string>();
let hosts = 0;
const running = new Map<HostKind, Host>();

/** Save a container's log and remove it. */
async function removeHost(name: string): Promise<void> {
  const log = await sh('docker', ['logs', name]);
  writeFileSync(path.join(logs, `${name.slice(prefix.length + 1)}.log`), log.text);
  await sh('docker', ['rm', '-f', name]);
  containers.delete(name);
  for (const [kind, host] of running) if (host.name === name) running.delete(kind);
}

/** Wait until the host answers at `endpoint`, directly or through the proxy container `name`. */
async function listening(endpoint: string, name: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const up = await fetch(`${endpoint}/health`).then(
      (response) => response.ok,
      () => false,
    );
    if (up) return;
    if (attempt === 240) throw new Error(`${name} did not start answering in 60 s\n${(await sh('docker', ['logs', name])).text}`);
    await sleep(250);
  }
}

/** The running host container of `kind`, started if no scenario has yet or the last one took it down. */
async function ensureHost(kind: HostKind = 'web'): Promise<Host> {
  const up = running.get(kind);
  if (up) return up;
  hosts += 1;
  const name = `${prefix}-host-${hosts}`;
  const port = await freePort();
  containers.add(name);
  const served =
    kind === 'web'
      ? { env: [], command: [] }
      : {
          env: ['--env', 'E2E_REMOTE_ENGINE=electron', ...(kind === 'electron-uploads' ? ['--env', 'E2E_REMOTE_ALLOW_UPLOADS=1'] : [])],
          // Electron has no headless mode, so its host runs under a virtual display.
          command: ['xvfb-run', '--auto-servernum', 'node', 'host.mjs'],
        };
  // --init reaps the browsers a killed run leaves behind (docs/remote-engines.mdx, Limits).
  await ok('docker', [
    'run',
    '--detach',
    '--init',
    '--name',
    name,
    '--env',
    `E2E_REMOTE_TOKEN=${token}`,
    ...served.env,
    '--publish',
    `127.0.0.1:${port}:4310`,
    image,
    ...served.command,
  ]);
  const endpoint = `http://127.0.0.1:${port}`;
  await listening(endpoint, name);
  const host = { name, port, endpoint };
  running.set(kind, host);
  return host;
}

/** The command lines of the processes in a container. */
async function processes(name: string): Promise<string[]> {
  const table = await ok('docker', ['top', name, '-eo', 'pid,args']);
  return table.trim().split('\n').slice(1);
}

interface Runner {
  /** Resolves once `count` tests have passed, or when the run ends before that. */
  passed(count: number): Promise<void>;
  /** Resolves when the process is gone, with its exit code (null when a signal ended it). */
  done: Promise<Output & { ms: number }>;
  /** SIGKILL the runner and its workers, as a machine that loses power would. */
  kill(): void;
  /** Where the run writes its report. */
  output: string;
}

const live = new Set<ChildProcess>();
let scenario = 'setup';
let runs = 0;

/**
 * Start `e2e run` on the remote config of `project` against `endpoint`, with
 * `args` (files, flags) after the fixed ones.
 */
function runner(endpoint: string, args: readonly string[], env: Record<string, string> = {}, project = testbed): Runner {
  runs += 1;
  const label = `${scenario}-${runs}`;
  // A run's output has to be inside its project.
  const output = path.join(project === testbed ? path.join(work, 'results') : path.join(project, electronResults), label);
  rmSync(output, { recursive: true, force: true });
  const started = Date.now();
  const child = spawn(
    process.execPath,
    ['node_modules/e2e/dist/cli/bin.js', 'run', '--config', 'e2e.remote.config.ts', '--output', output, '--trace', 'off', ...args],
    {
      cwd: project,
      // Its own process group, so kill() takes the workers with it.
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, E2E_TELEMETRY_DISABLED: '1', NO_COLOR: '1', E2E_REMOTE_ENDPOINT: endpoint, E2E_REMOTE_TOKEN: token, ...env },
    },
  );
  live.add(child);
  const log = createWriteStream(path.join(logs, `${label}.log`));
  let text = '';
  let ended = false;
  const waiting: { count: number; resolve: () => void }[] = [];
  const settle = () => {
    const seen = text.split('\n').filter((line) => /^\s+✓ \|\w+\| \S+ > /u.test(line)).length;
    for (const entry of waiting.splice(0)) {
      if (ended || seen >= entry.count) entry.resolve();
      else waiting.push(entry);
    }
  };
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk: Buffer) => {
      text += chunk.toString();
      log.write(chunk);
      settle();
    });
  }
  const done = new Promise<Output & { ms: number }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      ended = true;
      live.delete(child);
      log.end();
      settle();
      resolve({ code, text, ms: Date.now() - started });
    });
  });
  return {
    passed: (count) =>
      new Promise((resolve) => {
        waiting.push({ count, resolve });
        settle();
      }),
    done,
    kill: () => {
      if (child.pid !== undefined && !ended) process.kill(-child.pid, 'SIGKILL');
    },
    output,
  };
}

/** The last lines a runner printed, for a failure message. */
function tail(text: string, lines = 25): string {
  return text.trimEnd().split('\n').slice(-lines).join('\n');
}

interface Report {
  run: {
    summary: { executed: number; passed: number; failed: number; skipped: number };
    results: { file: string; titlePath: string[]; status: string }[];
  };
}

/**
 * Hold a finished run to `known`, a list from known-failures.ts: every
 * failure is listed there, and every listed test that ran failed. Returns the
 * counts, then a line for each test that needed its retry.
 */
function verdict(run: Runner, result: Output, floor = 1, known: readonly KnownFailure[] = knownFailures): string {
  let report: Report;
  try {
    report = JSON.parse(readFileSync(path.join(run.output, 'report.json'), 'utf8')) as Report;
  } catch {
    throw new Failed(`The run wrote no report (exit ${result.code}):\n${tail(result.text)}`);
  }
  const id = (file: string, title: string) => `${file} > ${title}`;
  const expected = new Set(known.filter((entry) => !entry.crossPlatform || process.platform !== 'linux').map((entry) => id(entry.file, entry.title)));
  const racy = new Set(known.filter((entry) => entry.racy).map((entry) => id(entry.file, entry.title)));
  const problems: string[] = [];
  const flaky: string[] = [];
  for (const test of report.run.results) {
    const name = id(test.file, test.titlePath.join(' > '));
    const listed = expected.has(name);
    if (racy.has(name)) continue;
    if (test.status === 'flaky') flaky.push(name);
    else if (test.status === 'passed' && listed) problems.push(`passes now, remove it from remote/known-failures.ts: ${name}`);
    else if (test.status !== 'passed' && test.status !== 'skipped' && !listed) problems.push(`${test.status}: ${name}`);
  }
  const { executed, passed, failed, skipped } = report.run.summary;
  if (executed < floor) problems.push(`only ${executed} tests ran, expected at least ${floor}`);
  must(problems.length === 0, `${problems.join('\n')}\n${tail(result.text, 40)}`);
  return [`${passed} passed, ${failed} known failures, ${skipped} skipped`, ...flaky.map((name) => `flaky, passed on its retry: ${name}`)].join('\n');
}

/** Run to the end and hold the result to `known`, a list from known-failures.ts. */
async function passes(run: Runner, floor?: number, known?: readonly KnownFailure[]): Promise<string> {
  const result = await run.done;
  const [counts, ...flaky] = verdict(run, result, floor, known).split('\n');
  return [`${counts} in ${(result.ms / 1000).toFixed(1)} s`, ...flaky].join('\n');
}

/** A run that must be refused before any test starts, with `message` in what it prints. */
async function refused(run: Runner, message: string): Promise<number> {
  const result = await run.done;
  must(result.code !== null && result.code !== 0, `Expected the run to be refused, but it exited with ${result.code}:\n${tail(result.text)}`);
  must(result.text.includes(message), `Expected the refusal to say "${message}":\n${tail(result.text)}`);
  must(!/✓ \|\w+\|/u.test(result.text), `A refused run still ran tests:\n${tail(result.text)}`);
  return result.ms;
}

/** Wait until a full run is well under way, and fail if it ended first. */
async function midRun(run: Runner, tests = 150): Promise<void> {
  await run.passed(tests);
  const ended = await Promise.race([run.done, sleep(0, undefined)]);
  must(ended === undefined, `The run ended before ${tests} tests had passed:\n${tail(ended?.text ?? '')}`);
}

/** Fail unless `run` ends within `ms`. A runner that hangs is killed. */
async function within(run: Runner, ms: number, what: string): Promise<Output & { ms: number }> {
  const result = await Promise.race([run.done, sleep(ms, undefined, { ref: false })]);
  if (result === undefined) {
    run.kill();
    const killed = await run.done;
    throw new Failed(`${what}: the runner was still going after ${ms / 1000} s\n${tail(killed.text)}`);
  }
  return result;
}

/** Take the host away mid-run with `docker <command>` and hold the runner to a failing exit that says why. */
async function hostGone(command: readonly string[]): Promise<string> {
  const { endpoint, name } = await ensureHost();
  const run = runner(endpoint, goneArgs);
  try {
    await midRun(run, 20);
    await ok('docker', [...command, name]);
    const gone = Date.now();
    const result = await within(run, 180_000, 'After the host went away');
    must(result.code !== null && result.code !== 0, `Expected a failing exit after the host went away, got ${result.code}:\n${tail(result.text)}`);
    must(/Remote connection lost|Remote host closed|is unreachable|no longer holds this run|did not answer for/u.test(result.text), `No readable error after the host went away:\n${tail(result.text, 40)}`);
    return `runner exited ${result.code} ${((Date.now() - gone) / 1000).toFixed(1)} s after the host went away`;
  } finally {
    await removeHost(name);
  }
}

const scenarios: Record<string, () => Promise<string>> = {
  /** The whole default suite through remote(), held to known-failures.ts. */
  async happy() {
    const { endpoint } = await ensureHost();
    return passes(runner(endpoint, retry), fullSuiteFloor);
  },

  /** A wrong or missing token is refused, and the host serves the next runner. */
  async auth() {
    const { endpoint } = await ensureHost();
    await refused(runner(endpoint, [probe], { E2E_REMOTE_TOKEN: 'not-the-token' }), 'Remote authentication failed');
    await refused(runner(endpoint, [probe], { E2E_REMOTE_TOKEN: '' }), 'A non-empty bearer token is required');
    // What remote() cannot send: a request with no credential at all.
    const bare = await fetch(`${endpoint}/run`, { method: 'POST', body: '{}\n' });
    must(bare.status === 401, `Expected 401 for a request without a token, got ${bare.status}`);
    return `both refused, then ${await passes(runner(endpoint, [probe]))}`;
  },

  /** A second runner during a run fails at once, and the first run is not disturbed. */
  async busy() {
    const { endpoint } = await ensureHost();
    const first = runner(endpoint, retry);
    await midRun(first);
    const ms = await refused(runner(endpoint, [probe]), 'Remote host busy with another run');
    return `second runner refused in ${(ms / 1000).toFixed(1)} s; first: ${await passes(first, fullSuiteFloor)}`;
  },

  /** Every connection resets for 5 s in the middle of a run, and the run still passes. */
  async cut() {
    const { port } = await ensureHost();
    const listen = await freePort();
    const proxy = await relay(listen, port);
    try {
      const run = runner(`http://127.0.0.1:${listen}`, cutArgs);
      await midRun(run, 30);
      const open = proxy.cut(5000);
      must(open > 0, 'The relay had no open connection to cut');
      return `cut ${open} connections for 5 s; ${await passes(run, cutFloor)}`;
    } finally {
      proxy.close();
    }
  },

  /** A runner killed mid-run frees the host within its lease, with no browser left behind. */
  async 'dead-runner'() {
    const { endpoint, name } = await ensureHost();
    const idle = (await processes(name)).length;
    const dead = runner(endpoint, []);
    await midRun(dead);
    dead.kill();
    await dead.done;
    const killed = Date.now();
    // A killed runner keeps its lease for the whole 30 s leaseMs, as one behind a broken network would.
    const bound = 50_000;
    let next = runner(endpoint, [probe]);
    let result = await next.done;
    while (result.text.includes('Remote host busy with another run')) {
      must(Date.now() - killed < bound, `The host was still busy ${bound / 1000} s after the runner died:\n${tail(result.text)}`);
      await sleep(500);
      next = runner(endpoint, [probe]);
      result = await next.done;
    }
    const freed = Date.now() - killed - result.ms;
    const counts = verdict(next, result);
    let left = await processes(name);
    for (let attempt = 0; left.length > idle && attempt < 20; attempt += 1) {
      await sleep(500);
      left = await processes(name);
    }
    must(left.length <= idle, `Processes left in the container after the dead run was freed:\n${left.join('\n')}`);
    return `host free ${(freed / 1000).toFixed(1)} s after the kill; next run: ${counts}; no process left behind`;
  },

  /** A runner whose engine version differs from the host's is refused. */
  async 'version-mismatch'() {
    const { endpoint } = await ensureHost();
    await refused(runner(endpoint, [probe], { E2E_REMOTE_SKEW: '1' }), 'Remote version mismatch (host ');
    return `refused, then ${await passes(runner(endpoint, [probe]))}`;
  },

  /** A 100 ms round trip between runner and host. Time and request count are printed, not judged. */
  async latency() {
    const { port } = await ensureHost();
    const listen = await freePort();
    const proxy = await slowProxy(listen, port, 100);
    try {
      const counts = await passes(runner(`http://127.0.0.1:${listen}`, latencyArgs), latencyFloor);
      return `${counts}, ${proxy.requests()} requests at 100 ms round trip`;
    } finally {
      proxy.close();
    }
  },

  /**
   * A stock nginx reverse proxy between runner and host: the smoke selection
   * passes, the bodies over nginx's 1 MB limit included, as the runner sends those in parts.
   */
  async proxy() {
    const { name } = await ensureHost();
    const network = `${prefix}-proxy`;
    const proxy = `${prefix}-nginx`;
    const listen = await freePort();
    await ok('docker', ['network', 'create', network]);
    try {
      await ok('docker', ['network', 'connect', '--alias', upstream, network, name]);
      containers.add(proxy);
      await ok('docker', [
        'run',
        '--detach',
        '--name',
        proxy,
        '--network',
        network,
        '--volume',
        `${path.join(import.meta.dirname, 'nginx.conf')}:/etc/nginx/conf.d/default.conf:ro`,
        '--publish',
        `127.0.0.1:${listen}:80`,
        nginx,
      ]);
      const endpoint = `http://127.0.0.1:${listen}`;
      await listening(endpoint, proxy);
      const run = runner(endpoint, proxyArgs);
      const counts = await passes(run, latencyFloor);
      const log = (await sh('docker', ['logs', proxy])).text.split('\n');
      // The status, not a response that happens to be 413 bytes long.
      const refusals = log.filter((line) => /HTTP\/[\d.]+" 413 /u.test(line)).length;
      must(refusals === 0, `nginx answered 413 to ${refusals} requests, so the runner sent a body over 1 MB`);
      const parts = log.filter((line) => /"POST \/part\/\S+ HTTP\/[\d.]+" 200 /u.test(line)).length;
      must(parts > 0, 'nginx logged no part of a large body, so none went through it');
      return `${counts} through nginx, which passed ${parts} parts and answered 413 to none`;
    } finally {
      if (containers.has(proxy)) await removeHost(proxy);
      await sh('docker', ['network', 'disconnect', network, name]);
      await sh('docker', ['network', 'rm', network]);
    }
  },

  /** The host shuts down mid-run (SIGTERM): the runner fails with an error instead of hanging. */
  'host-stopped': () => hostGone(['stop', '--time', '10']),

  /** The host vanishes mid-run (SIGKILL): the runner fails with an error instead of hanging. */
  'host-killed': () => hostGone(['kill']),

  /**
   * A second engine: the Electron testbed's suite against the app in the
   * image. `appPath: '.'` passes only if the host resolves it against its
   * `projectRoot`, which is not the directory it was started in.
   */
  async electron() {
    const { endpoint } = await ensureHost('electron');
    return passes(runner(endpoint, retry, {}, electronTestbed), electronFloor, electronKnownFailures);
  },

  /**
   * `uploadApp`: a host without `allowUploads` refuses the build, and a host
   * with it runs the build it was sent, told apart by a stamp no image has.
   */
  async upload() {
    const stamp = randomBytes(8).toString('hex');
    const build = path.join(work, 'upload', 'build');
    rmSync(build, { recursive: true, force: true });
    const { main } = JSON.parse(readFileSync(path.join(electronTestbed, 'package.json'), 'utf8')) as { main: string };
    stageElectronApp(build, main, stamp);
    const env = { E2E_REMOTE_UPLOAD: build, E2E_REMOTE_STAMP: stamp };
    const closed = await ensureHost('electron');
    await refused(runner(closed.endpoint, [], env, electronTestbed), 'needs allowUploads: true on the host');
    const open = await ensureHost('electron-uploads');
    try {
      const counts = await passes(runner(open.endpoint, [], env, electronTestbed));
      // Every file under the host's temporary directory that still holds the stamp.
      const left = await ok('docker', ['exec', open.name, 'sh', '-c', 'grep -rsl "$1" /tmp || true', 'sh', stamp]);
      must(left.trim() === '', `The host kept the uploaded build after the run:\n${left}`);
      return `refused without allowUploads; with it, the stamped build ran: ${counts}; the host deleted it`;
    } finally {
      await removeHost(open.name);
    }
  },
};

/** Stop what this process started: live runners, then its containers. */
async function cleanup(): Promise<void> {
  for (const child of live) {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }
  for (const name of containers) await removeHost(name);
}

const { values } = parseArgs({ options: { only: { type: 'string' } } });
const selected = values.only === undefined ? Object.keys(scenarios) : values.only.split(',');
const unknown = selected.filter((name) => !Object.hasOwn(scenarios, name));
if (unknown.length > 0) throw new Error(`Unknown scenario ${unknown.join(', ')}. Scenarios: ${Object.keys(scenarios).join(', ')}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void cleanup().finally(() => process.exit(130));
  });
}

const results: { name: string; passed: boolean; seconds: string; detail: string }[] = [];
const began = Date.now();
try {
  rmSync(work, { recursive: true, force: true });
  rmSync(path.join(electronTestbed, electronResults), { recursive: true, force: true });
  mkdirSync(logs, { recursive: true });
  console.log(`remote suite ${prefix}: packing ${packed.join(', ')} and building ${image}`);
  await stage();
  await ok('docker', ['build', '--tag', image, '--file', path.join(import.meta.dirname, 'Dockerfile'), context]);
  for (const name of selected) {
    scenario = name;
    const started = Date.now();
    let passed = true;
    let detail: string;
    try {
      detail = await scenarios[name]!();
    } catch (error) {
      if (!(error instanceof Failed)) throw error;
      passed = false;
      detail = error.message;
    }
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    results.push({ name, passed, seconds, detail });
    console.log(`${passed ? 'PASS' : 'FAIL'} ${name} (${seconds} s)\n  ${detail.replaceAll('\n', '\n  ')}`);
  }
} finally {
  await cleanup();
}

const failed = results.filter((result) => !result.passed);
console.log(`\nremote suite: ${results.length - failed.length} of ${results.length} scenarios passed in ${((Date.now() - began) / 1000).toFixed(0)} s`);
for (const result of results) console.log(`  ${result.passed ? 'PASS' : 'FAIL'} ${result.name.padEnd(17)} ${result.seconds.padStart(6)} s`);
if (failed.length > 0) {
  console.log(`\nRunner output and container logs: ${path.relative(repo, logs)}`);
  process.exit(1);
}
