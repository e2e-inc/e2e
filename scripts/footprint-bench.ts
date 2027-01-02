import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const DEFAULT_LOCK_FILE = path.join(os.tmpdir(), 'e2e-footprint-bench.lock');
const SAMPLE_INTERVAL_MS = 20;
const MCP_IDLE_MS = 2_000;
const CASE_TIMEOUT_MS = 120_000;
const LOCK_WAIT_SECONDS = 300;
const CLK_TCK = 100;

interface TreeSample {
  readonly elapsedMs: number;
  readonly rssKb: number;
  readonly pssKb: number;
  readonly anonKb: number;
  readonly procCount: number;
}

interface CaseMetrics {
  readonly wallMs: number;
  readonly cpuMs: number;
  readonly avgCpuPct: number;
  readonly peakRssMb: number;
  readonly peakPssMb?: number;
  readonly tailPssMb?: number;
  readonly memTimeMbS?: number;
  readonly peakProcs: number;
  readonly idleCpuMs?: number;
  readonly idleRssMb?: number;
  readonly idleAnonMb?: number;
  readonly heapGrowthMb?: number;
}

interface BenchCase {
  readonly name: string;
  readonly description: string;
  readonly run: (root: string, workDir: string, cpus: string) => Promise<CaseMetrics>;
}

function parseCpuList(raw: string): number[] {
  const cpus: number[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    const range = /^(\d+)-(\d+)$/u.exec(trimmed);
    if (range?.[1] !== undefined && range[2] !== undefined) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      for (let cpu = start; cpu <= end; cpu += 1) cpus.push(cpu);
    } else if (/^\d+$/u.test(trimmed)) {
      cpus.push(Number(trimmed));
    }
  }
  return cpus;
}

function resolveDefaultCpus(): string {
  const status = readTextSafe('/proc/self/status');
  const match = status === undefined ? null : /^Cpus_allowed_list:\s+(.+)$/mu.exec(status);
  const allowed = match?.[1] === undefined ? [] : parseCpuList(match[1]);
  if (allowed.length === 0) return os.cpus().length >= 8 ? '4-7' : `0-${Math.max(0, os.cpus().length - 1)}`;
  const preferred = allowed.length >= 8 ? allowed.slice(4, 8) : allowed.slice(0, Math.min(4, allowed.length));
  return preferred.join(',');
}

const defaultCpus = resolveDefaultCpus();

const { values: options } = parseArgs({
  options: {
    root: { type: 'string', default: REPO_ROOT },
    'base-root': { type: 'string' },
    trials: { type: 'string', default: '5' },
    warmup: { type: 'string', default: '1' },
    case: { type: 'string', default: '' },
    cpus: { type: 'string', default: defaultCpus },
    lock: { type: 'string', default: DEFAULT_LOCK_FILE },
    'no-lock': { type: 'boolean', default: false },
    json: { type: 'string' },
  },
});

let activeChildPid: number | undefined;
let activeWorkDir: string | undefined;

function fail(message: string): never {
  process.stderr.write(`footprint-bench: ${message}\n`);
  process.exit(2);
}

function log(message: string): void {
  process.stderr.write(`footprint-bench: ${message}\n`);
}

function parseInteger(raw: string, name: string, min: number): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) fail(`--${name} must be an integer >= ${min}`);
  return value;
}

function resolveCommand(name: string): string | undefined {
  try {
    const resolved = execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return resolved === '' ? undefined : resolved;
  } catch {
    return undefined;
  }
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      return;
    }
  }
}

function installSignalHandlers(): void {
  const onSignal = (signal: NodeJS.Signals): void => {
    killGroup(activeChildPid);
    if (activeWorkDir !== undefined) rmSync(activeWorkDir, { recursive: true, force: true });
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
}

function shaOf(root: string): string {
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'unknown';
  }
}

function loadAvgText(): string {
  return os
    .loadavg()
    .map((v) => v.toFixed(2))
    .join(', ');
}

function readTextSafe(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function parseStatusKb(status: string, field: string): number {
  const match = new RegExp(`^${field}:\\s+(\\d+)\\s+kB$`, 'm').exec(status);
  return match?.[1] === undefined ? 0 : Number(match[1]);
}

function readProcessMemoryKb(pid: number): { rssKb: number; pssKb: number; anonKb: number } | undefined {
  const status = readTextSafe(`/proc/${pid}/status`);
  if (status === undefined) return undefined;
  const rssKb = parseStatusKb(status, 'VmRSS');
  const anonKb = parseStatusKb(status, 'RssAnon');
  const smaps = readTextSafe(`/proc/${pid}/smaps_rollup`);
  const pssKb = smaps === undefined ? rssKb : parseStatusKb(smaps, 'Pss') || rssKb;
  return { rssKb, pssKb, anonKb };
}

function readProcessCpuNs(pid: number): number | undefined {
  let tasks: string[] | undefined;
  try {
    tasks = readdirSync(`/proc/${pid}/task`);
  } catch {
    tasks = undefined;
  }
  if (tasks !== undefined && tasks.length > 0) {
    let totalNs = 0;
    let counted = 0;
    for (const tid of tasks) {
      const schedstat = readTextSafe(`/proc/${pid}/task/${tid}/schedstat`);
      if (schedstat === undefined) continue;
      const first = Number(schedstat.trim().split(/\s+/u)[0]);
      if (Number.isFinite(first) && first >= 0) {
        totalNs += first;
        counted += 1;
      }
    }
    if (counted > 0) return totalNs;
  }
  const stat = readTextSafe(`/proc/${pid}/stat`);
  if (stat === undefined) return undefined;
  const closeParen = stat.lastIndexOf(')');
  if (closeParen === -1) return undefined;
  const fields = stat.slice(closeParen + 2).split(' ');
  const utime = Number(fields[11] ?? 0);
  const stime = Number(fields[12] ?? 0);
  return Number.isFinite(utime) && Number.isFinite(stime) ? ((utime + stime) / CLK_TCK) * 1e9 : undefined;
}

function readDirectChildren(pid: number): number[] {
  let tasks: string[];
  try {
    tasks = readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  const result: number[] = [];
  for (const tid of tasks) {
    const raw = readTextSafe(`/proc/${pid}/task/${tid}/children`);
    if (raw === undefined || raw.trim() === '') continue;
    for (const token of raw.trim().split(/\s+/u)) {
      const childPid = Number(token);
      if (Number.isInteger(childPid) && childPid > 0) result.push(childPid);
    }
  }
  return result;
}

function collectDescendants(rootPid: number): number[] {
  const visited = new Set<number>();
  const queue = [rootPid];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || visited.has(current)) continue;
    visited.add(current);
    for (const child of readDirectChildren(current)) {
      if (!visited.has(child)) queue.push(child);
    }
  }
  return [...visited];
}

function readComm(pid: number): string {
  const stat = readTextSafe(`/proc/${pid}/stat`);
  if (stat === undefined) return '';
  const open = stat.indexOf('(');
  const close = stat.lastIndexOf(')');
  return open === -1 || close === -1 ? '' : stat.slice(open + 1, close);
}

function sampleProcessTree(rootPid: number, elapsedMs: number, skipWrapper: boolean): TreeSample {
  const pids = collectDescendants(rootPid);
  let rssKb = 0;
  let pssKb = 0;
  let anonKb = 0;
  let alive = 0;
  for (const pid of pids) {
    if (skipWrapper && pid === rootPid && readComm(pid) === 'time') continue;
    const mem = readProcessMemoryKb(pid);
    if (mem === undefined) continue;
    rssKb += mem.rssKb;
    pssKb += mem.pssKb;
    anonKb += mem.anonKb;
    alive += 1;
  }
  return { elapsedMs, rssKb, pssKb, anonKb, procCount: alive };
}

function parseTimeFile(filePath: string): { cpuMs: number; maxRssKb: number } {
  const raw = readTextSafe(filePath)?.trim();
  if (raw === undefined || raw === '') return { cpuMs: 0, maxRssKb: 0 };
  const lastLine = raw.split('\n').at(-1)?.trim() ?? '';
  const [userRaw, sysRaw, rssRaw] = lastLine.split(/\s+/u);
  const userS = Number(userRaw ?? 0);
  const sysS = Number(sysRaw ?? 0);
  const maxRssKb = Number(rssRaw ?? 0);
  return {
    cpuMs: (Number.isFinite(userS) ? userS : 0) * 1_000 + (Number.isFinite(sysS) ? sysS : 0) * 1_000,
    maxRssKb: Number.isFinite(maxRssKb) ? maxRssKb : 0,
  };
}

function integrateMemoryMbS(samples: readonly TreeSample[]): number {
  if (samples.length < 2) return 0;
  let areaKbMs = 0;
  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1];
    const curr = samples[i];
    if (prev === undefined || curr === undefined) continue;
    const dt = curr.elapsedMs - prev.elapsedMs;
    if (dt > 0) areaKbMs += ((prev.pssKb + curr.pssKb) / 2) * dt;
  }
  return areaKbMs / (1024 * 1_000);
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function cleanEnv(extra: Readonly<Record<string, string | undefined>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    HOME: os.homedir(),
    LANG: 'C',
    TZ: 'UTC',
    CI: '1',
    NO_COLOR: '1',
    E2E_TELEMETRY_DISABLED: '1',
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

const TASKSET_BIN = process.platform === 'linux' ? resolveCommand('taskset') : undefined;
const FLOCK_BIN = process.platform === 'linux' ? resolveCommand('flock') : undefined;
const GNU_TIME_BIN = process.platform === 'linux' && existsSync('/usr/bin/time') ? '/usr/bin/time' : undefined;

function validateEnvironment(): void {
  if (process.platform !== 'linux') fail('footprint-bench requires Linux (/proc and GNU time)');
  if (GNU_TIME_BIN === undefined) fail('footprint-bench requires /usr/bin/time (GNU time)');
  if (TASKSET_BIN === undefined) {
    log('warning: taskset not found; running without CPU pinning');
  } else if (options.cpus !== '') {
    const check = spawnSync(TASKSET_BIN, ['-c', options.cpus, 'true'], { stdio: 'pipe', encoding: 'utf8' });
    if (check.status !== 0) fail(`invalid --cpus ${JSON.stringify(options.cpus)}: ${check.stderr.trim()}`);
  }
  if (!options['no-lock'] && FLOCK_BIN === undefined) {
    log('warning: flock not found; running without benchmark lock serialization');
  }
}

function wrapCommand(
  command: string,
  args: readonly string[],
  cpus: string,
  timeFile: string,
): { cmd: string; args: string[] } {
  let cmd = GNU_TIME_BIN as string;
  let wrapped = ['-o', timeFile, '-f', '%U %S %M', command, ...args];
  if (TASKSET_BIN !== undefined && cpus !== '') {
    wrapped = ['-c', cpus, cmd, ...wrapped];
    cmd = TASKSET_BIN;
  }
  return { cmd, args: wrapped };
}

let timeFileSeq = 0;

function spawnMeasured(
  command: string,
  args: readonly string[],
  spawnOptions: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly cpus: string;
    readonly tailWindowMs?: number;
  },
): Promise<{ metrics: CaseMetrics; stdout: string; stderr: string; exitCode: number }> {
  mkdirSync(spawnOptions.cwd, { recursive: true });
  timeFileSeq += 1;
  const timeFile = path.join(spawnOptions.cwd, `.rusage-${process.pid}-${timeFileSeq}.txt`);
  const wrapped = wrapCommand(command, args, spawnOptions.cpus, timeFile);
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(wrapped.cmd, wrapped.args, {
      cwd: spawnOptions.cwd,
      env: spawnOptions.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChildPid = child.pid;
    const samples: TreeSample[] = [];
    const rootPid = child.pid;
    const poll = (): void => {
      if (rootPid === undefined) return;
      samples.push(sampleProcessTree(rootPid, performance.now() - started, true));
    };
    const timer = setInterval(poll, SAMPLE_INTERVAL_MS);
    poll();

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, CASE_TIMEOUT_MS);

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', (error) => {
      clearInterval(timer);
      clearTimeout(timeout);
      activeChildPid = undefined;
      rmSync(timeFile, { force: true });
      reject(error);
    });
    child.on('close', (code) => {
      clearInterval(timer);
      clearTimeout(timeout);
      activeChildPid = undefined;
      const wallMs = performance.now() - started;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const rusage = parseTimeFile(timeFile);
      rmSync(timeFile, { force: true });

      if (timedOut) {
        reject(new Error(`command timed out after ${CASE_TIMEOUT_MS} ms\n${stderr}`));
        return;
      }

      let peakRssKb = rusage.maxRssKb;
      let peakPssKb = 0;
      let peakProcs = 1;
      for (const sample of samples) {
        if (sample.rssKb > peakRssKb) peakRssKb = sample.rssKb;
        if (sample.pssKb > peakPssKb) peakPssKb = sample.pssKb;
        if (sample.procCount > peakProcs) peakProcs = sample.procCount;
      }

      const tailWindowMs = spawnOptions.tailWindowMs;
      let tailPssMb: number | undefined;
      if (tailWindowMs !== undefined && samples.length > 0) {
        const cutoff = Math.max(0, wallMs - tailWindowMs);
        const tailValues = samples.filter((s) => s.elapsedMs >= cutoff && s.pssKb > 0).map((s) => s.pssKb / 1024);
        if (tailValues.length > 0) tailPssMb = median(tailValues);
      }

      const validSamples = samples.filter((s) => s.pssKb > 0);
      const memTimeMbS = validSamples.length >= 2 ? integrateMemoryMbS(validSamples) : undefined;
      const metrics: CaseMetrics = {
        wallMs,
        cpuMs: rusage.cpuMs,
        avgCpuPct: wallMs > 0 ? (rusage.cpuMs / wallMs) * 100 : 0,
        peakRssMb: peakRssKb / 1024,
        peakProcs,
        ...(peakPssKb > 0 ? { peakPssMb: peakPssKb / 1024 } : {}),
        ...(tailPssMb === undefined ? {} : { tailPssMb }),
        ...(memTimeMbS === undefined ? {} : { memTimeMbS }),
      };
      resolve({ metrics, stdout, stderr, exitCode: code ?? 1 });
    });
  });
}

function linkWorkspacePackages(root: string, projectDir: string): void {
  const nm = path.join(projectDir, 'node_modules');
  const scope = path.join(nm, '@e2e-dev');
  mkdirSync(scope, { recursive: true });
  symlinkSync(path.join(root, 'packages', 'e2e'), path.join(nm, 'e2e'), 'dir');
  symlinkSync(path.join(root, 'packages', 'core'), path.join(scope, 'core'), 'dir');
  writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'footprint-fixture', type: 'module' }));
}

function stubConfigSource(workers: number | undefined): string {
  const workersLine = workers === undefined ? '' : `  workers: ${workers},\n`;
  return `import { defineEngine } from 'e2e/engine';

const engine = defineEngine({
  name: 'stub',
  version: '1.0.0',
  platform: 'web',
  appIdentity: () => 'stub',
  async start() {
    return {
      async launch() {
        return {
          async observe() {
            return {
              tree: {
                ref: { id: 'root', revision: 'r1' },
                role: 'main',
                name: 'App',
                children: [
                  { ref: { id: 'btn', revision: 'r1' }, role: 'button', name: 'Continue', text: 'Continue' },
                  { ref: { id: 'msg', revision: 'r1' }, role: 'status', name: 'Status', text: 'ready' },
                ],
              },
            };
          },
          async locate(expression) {
            if (expression.kind === 'query' && expression.query.kind === 'role' && expression.query.value.value === 'status') {
              return [{ ref: { id: 'msg', revision: 'r1' }, role: 'status', name: 'Status', text: 'ready' }];
            }
            return [{ ref: { id: 'btn', revision: 'r1' }, role: 'button', name: 'Continue', text: 'Continue' }];
          },
          actions: { kinds: ['tap'] },
          async perform() {},
          async dispose() {},
        };
      },
      async dispose() {},
    };
  },
});

export default {
  targets: [{ name: 'stub', engine }],
${workersLine}};
`;
}

function createStubProject(root: string, dir: string, files: Readonly<Record<string, string>>, workers?: number): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  linkWorkspacePackages(root, dir);
  writeFileSync(path.join(dir, 'e2e.config.ts'), stubConfigSource(workers));
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(dir, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function binPath(root: string): string {
  return path.join(root, 'packages', 'e2e', 'dist', 'cli', 'bin.js');
}

function singleCpuOf(cpus: string): string {
  if (cpus === '') return '';
  const first = /^(\d+)/u.exec(cpus)?.[1];
  return first ?? '';
}

function runMcpIdle(root: string, workDir: string, cpus: string): Promise<CaseMetrics> {
  mkdirSync(workDir, { recursive: true });
  const args = [binPath(root), 'mcp'];
  const pinnedCpu = singleCpuOf(cpus);
  const cmd = TASKSET_BIN !== undefined && pinnedCpu !== '' ? TASKSET_BIN : process.execPath;
  const cmdArgs = TASKSET_BIN !== undefined && pinnedCpu !== '' ? ['-c', pinnedCpu, process.execPath, ...args] : args;

  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child: ChildProcess = spawn(cmd, cmdArgs, {
      cwd: workDir,
      env: cleanEnv({ XDG_RUNTIME_DIR: workDir, TMPDIR: workDir }),
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    activeChildPid = child.pid;
    let buffer = '';
    let stderr = '';
    let initMs = 0;
    let settled = false;
    let shuttingDown = false;
    let forcedShutdown = false;
    let idleTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const failMcp = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      activeChildPid = undefined;
      killGroup(child.pid);
      reject(error);
    };

    const timeout = setTimeout(() => failMcp(new Error(`mcp initialize timed out\n${stderr}`)), 15_000);

    child.stdin?.on('error', () => undefined);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-8_000);
    });
    child.on('error', (error) => {
      failMcp(error);
    });
    child.on('close', (code, signal) => {
      if (initMs === 0) {
        failMcp(new Error(`mcp exited ${String(code)} (signal ${String(signal)}) before initialize\n${stderr}`));
      } else if (!shuttingDown) {
        failMcp(new Error(`mcp exited ${String(code)} (signal ${String(signal)}) during idle window\n${stderr}`));
      }
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      while (initMs === 0) {
        const newline = buffer.indexOf('\n');
        if (newline === -1) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line === '') continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof parsed !== 'object' || parsed === null || (parsed as { id?: unknown }).id !== 1) continue;

        initMs = performance.now() - started;
        const pid = child.pid;
        const cpuBeforeNs = pid === undefined ? 0 : (readProcessCpuNs(pid) ?? 0);
        const initialized = `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`;
        child.stdin?.write(initialized);

        idleTimer = setTimeout(() => {
          const cpuAfterNs = pid === undefined ? cpuBeforeNs : (readProcessCpuNs(pid) ?? cpuBeforeNs);
          const tree = pid === undefined ? { rssKb: 0, pssKb: 0, anonKb: 0, procCount: 1 } : sampleProcessTree(pid, initMs + MCP_IDLE_MS, false);
          const initCpuMs = cpuBeforeNs / 1e6;
          const idleCpuMs = Math.max(0, cpuAfterNs - cpuBeforeNs) / 1e6;
          shuttingDown = true;
          child.stdin?.end();
          killTimer = setTimeout(() => {
            forcedShutdown = true;
            killGroup(child.pid);
          }, 3_000);
          child.once('close', (code, signal) => {
            clearTimeout(timeout);
            if (killTimer !== undefined) clearTimeout(killTimer);
            activeChildPid = undefined;
            if (settled) return;
            settled = true;
            if (forcedShutdown || code !== 0 || signal !== null) {
              reject(new Error(`mcp shutdown failed (code=${String(code)}, signal=${String(signal)}, forced=${String(forcedShutdown)})\n${stderr}`));
              return;
            }
            resolve({
              wallMs: initMs,
              cpuMs: initCpuMs,
              avgCpuPct: initMs > 0 ? (initCpuMs / initMs) * 100 : 0,
              peakRssMb: tree.rssKb / 1024,
              peakPssMb: tree.pssKb / 1024,
              peakProcs: Math.max(1, tree.procCount),
              idleCpuMs,
              idleRssMb: tree.rssKb / 1024,
              idleAnonMb: tree.anonKb / 1024,
            });
          });
        }, MCP_IDLE_MS);
      }
    });

    const initReq = `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'footprint-bench', version: '1.0.0' },
      },
    })}\n`;
    child.stdin?.write(initReq);
  });
}

async function runImportProbe(root: string, workDir: string, cpus: string, relModule: string): Promise<CaseMetrics> {
  const url = pathToFileURL(path.join(root, relModule)).href;
  const code = `await import(${JSON.stringify(url)});`;
  const result = await spawnMeasured(process.execPath, ['--input-type=module', '-e', code], {
    cwd: workDir,
    env: cleanEnv(),
    cpus: singleCpuOf(cpus),
  });
  if (result.exitCode !== 0) throw new Error(`import probe ${relModule} failed:\n${result.stderr}`);
  return result.metrics;
}

const CASES: readonly BenchCase[] = [
  {
    name: 'cli/help',
    description: 'e2e --help startup',
    async run(root, workDir, cpus) {
      const result = await spawnMeasured(process.execPath, [binPath(root), '--help'], {
        cwd: workDir,
        env: cleanEnv(),
        cpus: singleCpuOf(cpus),
      });
      if (result.exitCode !== 0) throw new Error(`e2e --help failed: ${result.stderr}`);
      return result.metrics;
    },
  },
  {
    name: 'cli/session-list',
    description: 'e2e session list (isolated empty runtime dir)',
    async run(root, workDir, cpus) {
      const runtimeDir = path.join(workDir, 'session-runtime');
      mkdirSync(runtimeDir, { recursive: true });
      const result = await spawnMeasured(process.execPath, [binPath(root), 'session', 'list'], {
        cwd: workDir,
        env: cleanEnv({ XDG_RUNTIME_DIR: runtimeDir, TMPDIR: runtimeDir }),
        cpus: singleCpuOf(cpus),
      });
      if (result.exitCode !== 0) throw new Error(`e2e session list failed: ${result.stderr}`);
      return result.metrics;
    },
  },
  {
    name: 'import/upgrade',
    description: 'Cold module import of packages/e2e/dist/cli/upgrade.js',
    run: (root, workDir, cpus) => runImportProbe(root, workDir, cpus, 'packages/e2e/dist/cli/upgrade.js'),
  },
  {
    name: 'import/oauth',
    description: 'Cold module import of packages/e2e/dist/oauth/cli.js',
    run: (root, workDir, cpus) => runImportProbe(root, workDir, cpus, 'packages/e2e/dist/oauth/cli.js'),
  },
  {
    name: 'run/tail-4w',
    description: '16 files on 4 workers with 1 slow tail test (600 ms)',
    async run(root, workDir, cpus) {
      const projectDir = path.join(workDir, 'tail-4w');
      const files: Record<string, string> = {};
      for (let i = 0; i < 16; i += 1) {
        const delayLine = i === 0 ? '  await new Promise((resolve) => setTimeout(resolve, 600));\n' : '';
        files[`tests/suite-${String(i).padStart(2, '0')}.e2e.ts`] = `import { expect, test } from 'e2e';
test('case ${i}', async ({ screen }) => {
${delayLine}  await expect(screen.getByRole('status')).toHaveText('ready');
});
`;
      }
      createStubProject(root, projectDir, files, 4);
      const outDir = path.join(projectDir, '.out');
      const result = await spawnMeasured(process.execPath, [binPath(root), 'run', '--output', outDir], {
        cwd: projectDir,
        env: cleanEnv(),
        cpus,
        tailWindowMs: 300,
      });
      if (result.exitCode !== 0) throw new Error(`run/tail-4w failed:\n${result.stderr}\n${result.stdout}`);
      return result.metrics;
    },
  },
  {
    name: 'run/filtered-grep',
    description: '40 files with --grep matching 1 test (workers: 4)',
    async run(root, workDir, cpus) {
      const projectDir = path.join(workDir, 'filtered-grep');
      const files: Record<string, string> = {};
      for (let i = 0; i < 40; i += 1) {
        const title = i === 17 ? 'target-case' : `other-case-${i}`;
        files[`tests/file-${String(i).padStart(2, '0')}.e2e.ts`] = `import { expect, test } from 'e2e';
test('${title}', async ({ screen }) => {
  await expect(screen.getByRole('status')).toHaveText('ready');
});
`;
      }
      createStubProject(root, projectDir, files, 4);
      const outDir = path.join(projectDir, '.out');
      const result = await spawnMeasured(
        process.execPath,
        [binPath(root), 'run', '--grep', 'target-case', '--output', outDir],
        {
          cwd: projectDir,
          env: cleanEnv({ CI: undefined }),
          cpus,
        },
      );
      if (result.exitCode !== 0) throw new Error(`run/filtered-grep failed:\n${result.stderr}\n${result.stdout}`);
      return result.metrics;
    },
  },
  {
    name: 'run/ci-1w',
    description: '40 files on 1 worker with non-TTY list reporter (CI default)',
    async run(root, workDir, cpus) {
      const projectDir = path.join(workDir, 'ci-1w');
      const files: Record<string, string> = {};
      for (let i = 0; i < 40; i += 1) {
        files[`tests/file-${String(i).padStart(2, '0')}.e2e.ts`] = `import { expect, test } from 'e2e';
test('ci case ${i}', async ({ screen }) => {
  await test.step('step 1', async () => {
    await screen.getByRole('button').tap();
  });
  await test.step('step 2', async () => {
    await expect(screen.getByRole('status')).toHaveText('ready');
  });
});
`;
      }
      createStubProject(root, projectDir, files, 1);
      const outDir = path.join(projectDir, '.out');
      const result = await spawnMeasured(process.execPath, [binPath(root), 'run', '--output', outDir], {
        cwd: projectDir,
        env: cleanEnv(),
        cpus: singleCpuOf(cpus),
      });
      if (result.exitCode !== 0) throw new Error(`run/ci-1w failed:\n${result.stderr}\n${result.stdout}`);
      return result.metrics;
    },
  },
  {
    name: 'run/large-500',
    description: '20 files x 25 tests (500 tests) on 2 workers with JSON reporter and heap tracking',
    async run(root, workDir, cpus) {
      const projectDir = path.join(workDir, 'large-500');
      const heapFile = path.join(projectDir, 'heap.jsonl');
      const files: Record<string, string> = {};
      for (let f = 0; f < 20; f += 1) {
        const tests: string[] = [];
        for (let t = 0; t < 25; t += 1) {
          tests.push(`test('suite ${f} case ${t}', async ({ screen }) => {
  await test.step('tap continue', async () => {
    await screen.getByRole('button').tap();
  });
  await test.step('verify status', async () => {
    await expect(screen.getByRole('status')).toHaveText('ready');
  });
  appendFileSync(${JSON.stringify(heapFile)}, JSON.stringify({ pid: process.pid, heap: process.memoryUsage().heapUsed }) + '\\n');
});`);
        }
        files[`tests/large-${String(f).padStart(2, '0')}.e2e.ts`] =
          `import { appendFileSync } from 'node:fs';\nimport { expect, test } from 'e2e';\n${tests.join('\n')}\n`;
      }
      createStubProject(root, projectDir, files, 2);
      const outDir = path.join(projectDir, '.out');
      const result = await spawnMeasured(
        process.execPath,
        [binPath(root), 'run', '--reporter', 'json', '--output', outDir],
        {
          cwd: projectDir,
          env: cleanEnv(),
          cpus,
        },
      );
      if (result.exitCode !== 0) throw new Error(`run/large-500 failed:\n${result.stderr}`);

      let heapGrowthMb: number | undefined;
      const heapRaw = readTextSafe(heapFile);
      if (heapRaw !== undefined) {
        const perPid = new Map<number, number[]>();
        for (const line of heapRaw.split('\n')) {
          if (line === '') continue;
          const parsed: unknown = JSON.parse(line);
          if (typeof parsed !== 'object' || parsed === null) continue;
          const entry = parsed as { pid?: unknown; heap?: unknown };
          if (typeof entry.pid !== 'number' || typeof entry.heap !== 'number') continue;
          const list = perPid.get(entry.pid);
          if (list === undefined) perPid.set(entry.pid, [entry.heap]);
          else list.push(entry.heap);
        }
        const deltas: number[] = [];
        for (const series of perPid.values()) {
          if (series.length < 10) continue;
          const startMed = median(series.slice(0, 5));
          const endMed = median(series.slice(-5));
          deltas.push((endMed - startMed) / (1024 * 1024));
        }
        if (deltas.length > 0) heapGrowthMb = Math.max(...deltas);
      }
      return heapGrowthMb === undefined ? result.metrics : { ...result.metrics, heapGrowthMb };
    },
  },
  {
    name: 'mcp/idle',
    description: 'MCP server startup + 2s idle RSS/anon/CPU',
    run: runMcpIdle,
  },
];

function summarizeNumbers(values: readonly number[]): { med: number; min: number; max: number } {
  const sorted = values.toSorted((a, b) => a - b);
  return {
    med: median(sorted),
    min: sorted[0] ?? 0,
    max: sorted.at(-1) ?? 0,
  };
}

function formatSpread(values: readonly number[], unit: string, digits = 1): string {
  const s = summarizeNumbers(values);
  const suffix = unit === '' ? '' : ` ${unit}`;
  return `${s.med.toFixed(digits)}${suffix} (${s.min.toFixed(digits)}-${s.max.toFixed(digits)})`;
}

function formatDelta(base: readonly number[], head: readonly number[]): string {
  const b = median(base);
  const h = median(head);
  if (b === 0) return 'n/a';
  const pct = ((h - b) / b) * 100;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

function pickMetric(samples: readonly CaseMetrics[], key: keyof CaseMetrics): number[] {
  return samples.map((s) => s[key]).filter((v): v is number => typeof v === 'number');
}

function renderSingleTable(results: ReadonlyMap<string, readonly CaseMetrics[]>): string {
  const lines = [
    '| Case | Wall ms | CPU ms | Peak RSS MB | Peak PSS MB | Peak Procs | Extra |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- |',
  ];
  for (const [name, samples] of results) {
    const extras: string[] = [];
    const tail = pickMetric(samples, 'tailPssMb');
    if (tail.length > 0) extras.push(`tail PSS ${formatSpread(tail, 'MB')}`);
    const memTime = pickMetric(samples, 'memTimeMbS');
    if (memTime.length > 0) extras.push(`mem-time ${formatSpread(memTime, 'MB-s', 0)}`);
    const idleRss = pickMetric(samples, 'idleRssMb');
    if (idleRss.length > 0) extras.push(`idle RSS ${formatSpread(idleRss, 'MB')}`);
    const idleAnon = pickMetric(samples, 'idleAnonMb');
    if (idleAnon.length > 0) extras.push(`idle anon ${formatSpread(idleAnon, 'MB')}`);
    const idleCpu = pickMetric(samples, 'idleCpuMs');
    if (idleCpu.length > 0) extras.push(`idle CPU ${formatSpread(idleCpu, 'ms')}`);
    const heapGrowth = pickMetric(samples, 'heapGrowthMb');
    if (heapGrowth.length > 0) extras.push(`worker heap delta ${formatSpread(heapGrowth, 'MB')}`);

    const pss = pickMetric(samples, 'peakPssMb');
    const pssText = pss.length > 0 ? formatSpread(pss, 'MB') : '-';
    lines.push(
      `| \`${name}\` | ${formatSpread(pickMetric(samples, 'wallMs'), 'ms', 0)} | ${formatSpread(pickMetric(samples, 'cpuMs'), 'ms', 0)} | ${formatSpread(pickMetric(samples, 'peakRssMb'), 'MB')} | ${pssText} | ${formatSpread(pickMetric(samples, 'peakProcs'), '', 0)} | ${extras.join('; ') || '-'} |`,
    );
  }
  return lines.join('\n');
}

function renderCompareTable(
  baseResults: ReadonlyMap<string, readonly CaseMetrics[]>,
  headResults: ReadonlyMap<string, readonly CaseMetrics[]>,
): string {
  const lines = [
    '| Case | Metric | Base (median, min-max) | Head (median, min-max) | Delta |',
    '| --- | --- | ---: | ---: | ---: |',
  ];
  const metricSpecs: readonly { key: keyof CaseMetrics; label: string; unit: string; digits: number }[] = [
    { key: 'wallMs', label: 'wall', unit: 'ms', digits: 0 },
    { key: 'cpuMs', label: 'CPU', unit: 'ms', digits: 0 },
    { key: 'peakRssMb', label: 'peak RSS', unit: 'MB', digits: 1 },
    { key: 'peakPssMb', label: 'peak PSS', unit: 'MB', digits: 1 },
    { key: 'tailPssMb', label: 'tail PSS', unit: 'MB', digits: 1 },
    { key: 'memTimeMbS', label: 'mem-time', unit: 'MB-s', digits: 0 },
    { key: 'peakProcs', label: 'peak procs', unit: '', digits: 0 },
    { key: 'idleRssMb', label: 'idle RSS', unit: 'MB', digits: 1 },
    { key: 'idleAnonMb', label: 'idle anon', unit: 'MB', digits: 1 },
    { key: 'idleCpuMs', label: 'idle CPU', unit: 'ms', digits: 1 },
    { key: 'heapGrowthMb', label: 'worker heap delta', unit: 'MB', digits: 1 },
  ];
  for (const [name, baseSamples] of baseResults) {
    const headSamples = headResults.get(name) ?? [];
    for (const spec of metricSpecs) {
      const b = pickMetric(baseSamples, spec.key);
      const h = pickMetric(headSamples, spec.key);
      if (b.length === 0 || h.length === 0) continue;
      lines.push(
        `| \`${name}\` | ${spec.label} | ${formatSpread(b, spec.unit, spec.digits)} | ${formatSpread(h, spec.unit, spec.digits)} | ${formatDelta(b, h)} |`,
      );
    }
  }
  return lines.join('\n');
}

function acquireLockAndRun(lockPath: string): void {
  if (options['no-lock'] || process.env['E2E_FOOTPRINT_LOCKED'] === '1' || FLOCK_BIN === undefined) return;
  const fd = openSync(lockPath, 'a');
  closeSync(fd);
  const result = spawnSync(
    FLOCK_BIN,
    ['-w', String(LOCK_WAIT_SECONDS), lockPath, process.execPath, ...process.execArgv, ...process.argv.slice(1)],
    {
      stdio: 'inherit',
      env: { ...process.env, E2E_FOOTPRINT_LOCKED: '1' },
    },
  );
  if (result.error !== undefined) fail(`flock failed: ${result.error.message}`);
  process.exit(result.status ?? 1);
}

async function main(): Promise<void> {
  validateEnvironment();
  acquireLockAndRun(options.lock);
  installSignalHandlers();

  const trials = parseInteger(options.trials, 'trials', 1);
  const warmup = parseInteger(options.warmup, 'warmup', 0);
  const headRoot = path.resolve(options.root);
  const baseRoot = options['base-root'] === undefined ? undefined : path.resolve(options['base-root']);
  const selected = CASES.filter((c) => c.name.includes(options.case));
  if (selected.length === 0) {
    fail(`--case ${JSON.stringify(options.case)} matched none of: ${CASES.map((c) => c.name).join(', ')}`);
  }

  const workDir = path.join(os.tmpdir(), `e2e-footprint-work-${process.pid}`);
  mkdirSync(workDir, { recursive: true });
  activeWorkDir = workDir;

  const loadStart = loadAvgText();
  const cpuCount = os.cpus().length;
  const oneMinLoad = os.loadavg()[0] ?? 0;
  if (oneMinLoad > cpuCount) {
    log(`warning: host load average (${oneMinLoad.toFixed(2)}) exceeds ${cpuCount} CPUs; wall times may be noisy`);
  }
  log(`Node ${process.version}, cpus=${options.cpus}, trials=${trials}, warmup=${warmup}, loadavg=${loadStart}`);

  const baseResults = new Map<string, CaseMetrics[]>();
  const headResults = new Map<string, CaseMetrics[]>();

  try {
    for (const benchCase of selected) {
      log(`running ${benchCase.name} (${benchCase.description})`);
      const baseList: CaseMetrics[] = [];
      const headList: CaseMetrics[] = [];

      for (let w = 0; w < warmup; w += 1) {
        if (baseRoot !== undefined) await benchCase.run(baseRoot, path.join(workDir, 'base'), options.cpus);
        await benchCase.run(headRoot, path.join(workDir, 'head'), options.cpus);
      }

      for (let t = 0; t < trials; t += 1) {
        if (baseRoot === undefined) {
          const metrics = await benchCase.run(headRoot, path.join(workDir, 'head'), options.cpus);
          headList.push(metrics);
        } else if (t % 2 === 0) {
          baseList.push(await benchCase.run(baseRoot, path.join(workDir, 'base'), options.cpus));
          headList.push(await benchCase.run(headRoot, path.join(workDir, 'head'), options.cpus));
        } else {
          headList.push(await benchCase.run(headRoot, path.join(workDir, 'head'), options.cpus));
          baseList.push(await benchCase.run(baseRoot, path.join(workDir, 'base'), options.cpus));
        }
      }

      if (baseRoot !== undefined) baseResults.set(benchCase.name, baseList);
      headResults.set(benchCase.name, headList);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    activeWorkDir = undefined;
  }

  const loadEnd = loadAvgText();
  const header = [
    `Host: ${os.platform()} ${os.arch()}, ${cpuCount} CPUs (pinned: ${options.cpus}), Node ${process.version}`,
    `Load avg: start [${loadStart}], end [${loadEnd}]`,
    baseRoot === undefined
      ? `Head: ${shaOf(headRoot)} (${trials} trials, ${warmup} warmup)`
      : `Base: ${shaOf(baseRoot)} vs Head: ${shaOf(headRoot)} (${trials} alternating pairs, ${warmup} warmup)`,
    '',
  ].join('\n');

  const markdown =
    baseRoot === undefined ? `${header}${renderSingleTable(headResults)}\n` : `${header}${renderCompareTable(baseResults, headResults)}\n`;
  process.stdout.write(markdown);

  if (options.json !== undefined) {
    const payload = {
      host: { platform: os.platform(), arch: os.arch(), cpus: options.cpus, node: process.version },
      loadAvg: { start: loadStart, end: loadEnd },
      headSha: shaOf(headRoot),
      ...(baseRoot === undefined ? {} : { baseSha: shaOf(baseRoot), base: Object.fromEntries(baseResults) }),
      head: Object.fromEntries(headResults),
    };
    writeFileSync(options.json, `${JSON.stringify(payload, null, 2)}\n`);
  }
}

await main();
