import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { DEFAULT_SHUTDOWN_TIMEOUT_MS, DEFAULT_STARTUP_TIMEOUT_MS, type SpawnedCommand } from '../config/command.ts';
import type { NoticeLevel } from './events.ts';
import { ConfigurationError, errorMessage, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { bound } from '@e2e-dev/core/lib/internal/text';
import { sleep, waitAtMost } from '@e2e-dev/core/lib/internal/time';
import { printableUrl } from '@e2e-dev/core/lib/internal/urls';
import { SecretLedger, type SecretList } from '@e2e-dev/core/lib/internal/redact';
import { processSecrets, processSecretsBeside } from '@e2e-dev/core/lib/run/secrecy';
import type { Secret } from '@e2e-dev/core/lib/types';

const INHERITED_ENV = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'COMSPEC'] as const;

const REDACTED_ENV_MIN_LENGTH = 4;
const PLAIN_SERVER_SETTING = /^(?:PORT=\d{1,5}|NODE_ENV=(?:test|development|production)|DEBUG=(?:true|false)|HOST=(?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1|::))$/;
const READY_POLL_MIN_MS = 25;
const READY_POLL_MAX_MS = 250;
const READY_PROBE_TIMEOUT_MS = 2_000;
const PROGRESS_NOTICE_MIN_MS = 5_000;
const OUTPUT_TAIL_LINES = 20;
const OUTPUT_TAIL_CHARS = 4_096;
const OUTPUT_READ_BYTES = 65_536;

async function childEnv(command: SpawnedCommand, { env: source = process.env, resolveSecret }: ManagedProcessHooks) {
  const fold = process.platform === 'win32' ? (name: string) => name.toUpperCase() : (name: string) => name;
  const patterns = (command.inheritEnv ?? []).map(fold);
  const names = new Set(patterns.filter((pattern) => !pattern.endsWith('*')));
  const prefixes = patterns.filter((pattern) => pattern.endsWith('*')).map((pattern) => pattern.slice(0, -1));
  const inherited = Object.entries(source).filter((entry): entry is [string, string] => {
    const name = fold(entry[0]);
    return entry[1] !== undefined && (names.has(name) || prefixes.some((prefix) => name.startsWith(prefix)));
  });
  const defaults = INHERITED_ENV.flatMap((key) => {
    const value = process.env[key];
    return value === undefined ? [] : [[key, value] as const];
  });
  const byName = new Map<string, readonly [string, string | Secret]>();
  for (const entry of [...inherited, ...Object.entries(command.env ?? {})]) byName.set(fold(entry[0]), entry);
  const forwarded: [string, string][] = [];
  for (const [name, value] of byName.values()) {
    if (typeof value === 'string') {
      forwarded.push([name, value]);
    } else {
      if (resolveSecret === undefined) throw new ConfigurationError('SECRET_UNAVAILABLE', 'server() needs a secret resolver');
      forwarded.push([name, await resolveSecret(value)]);
    }
  }
  const automatic = defaults.filter(([name]) => !byName.has(fold(name)));
  return { env: Object.fromEntries([...automatic, ...forwarded]), forwarded };
}

const live = new Set<ChildProcess>();
const TASKKILL = path.win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'taskkill.exe');
const TASKKILL_OPTIONS = { windowsHide: true, timeout: 4_000 } as const;

function taskkillArgs(pid: number): string[] {
  return ['/PID', String(pid), '/T', '/F'];
}

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    if (process.platform !== 'win32') process.kill(-pid, signal);
    else child.kill(signal);
  } catch {
  }
}

function processGroupRunning(child: ChildProcess): boolean {
  if (process.platform === 'win32') return child.exitCode === null && child.signalCode === null;
  if (child.pid === undefined) return false;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function killManagedProcessGroups(): void {
  const deadline = performance.now() + TASKKILL_OPTIONS.timeout;
  for (const child of live) {
    if (process.platform === 'win32') {
      if (child.pid === undefined || !processGroupRunning(child)) continue;
      const timeout = Math.floor(deadline - performance.now());
      if (timeout > 0 && spawnSync(TASKKILL, taskkillArgs(child.pid), { ...TASKKILL_OPTIONS, timeout, stdio: 'ignore' }).status === 0) continue;
      signalProcessGroup(child, 'SIGKILL');
      try {
        fs.writeSync(2, 'e2e: [warning] Could not stop a Windows process tree. Child processes may still be running.\n');
      } catch {
      }
      continue;
    }
    signalProcessGroup(child, 'SIGKILL');
  }
}

const stopping = new Set<Promise<void>>();

export function trackStop(work: Promise<void>): void {
  stopping.add(work);
  const settled = (): void => void stopping.delete(work);
  void work.then(settled, settled);
}

export async function stopsSettled(): Promise<void> {
  while (stopping.size > 0) await Promise.allSettled(stopping);
}

interface ExitStatus {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

function describeExit(exit: ExitStatus): string {
  return exit.code === null ? `was terminated by ${exit.signal}` : `exited with code ${exit.code}`;
}

type ProbeResult = number | 'refused' | 'timeout' | 'unreachable';

function isRefused(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  if ('code' in cause && cause.code === 'ECONNREFUSED') return true;
  return isRefused(cause.cause) || (cause instanceof AggregateError && cause.errors.some(isRefused));
}

async function probeUrl(url: string, timeoutMs: number, signal?: AbortSignal): Promise<ProbeResult> {
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetch(url, { redirect: 'manual', signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]) });
    void response.body?.cancel().catch(() => undefined);
    return response.status;
  } catch (cause) {
    if (cause instanceof Error && cause.name === 'TimeoutError') return 'timeout';
    return isRefused(cause) ? 'refused' : 'unreachable';
  }
}

function isReady(result: ProbeResult): boolean {
  return typeof result === 'number' && result >= 200 && result <= 499;
}

interface ManagedProcessHooks {
  readonly ci?: boolean;
  readonly resolveSecret?: (secret: Secret) => Promise<string>;
  readonly env?: NodeJS.ProcessEnv;
  readonly notice?: ((message: string, level?: NoticeLevel) => void) | undefined;
  readonly unexpectedExit?: (cause: InfrastructureError) => void;
}

export class ManagedProcess {
  private child: ChildProcess | null = null;
  private stopping: Promise<void> | undefined;
  private watching = false;
  private envSecrets: SecretList = [];

  constructor(
    private readonly label: string,
    private readonly command: SpawnedCommand,
    private readonly projectRoot: string,
    private readonly readyUrl: string,
    private readonly hooks: ManagedProcessHooks = {},
  ) {}

  async start(signal?: AbortSignal, force?: AbortSignal): Promise<'reused' | void> {
    const aborted = (): boolean => signal?.aborted === true;
    if (aborted()) return;
    const { readyUrl } = this;
    const displayUrl = printableUrl(readyUrl);
    const startupTimeout = this.command.startupTimeout ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const startedAt = Date.now();
    const reuse = this.command.reuseExisting === true && this.hooks.ci !== true;
    if (this.command.reuseExisting === true && !reuse) {
      this.hooks.notice?.('reuseExisting is ignored in CI, starting the server', 'warning');
    }
    const before = await probeUrl(readyUrl, Math.min(READY_PROBE_TIMEOUT_MS, startupTimeout), signal);
    if (isReady(before)) {
      if (reuse) {
        this.hooks.notice?.(`reusing the process already serving ${displayUrl}`);
        return 'reused';
      }
      throw new InfrastructureError(
        'APP_ALREADY_RUNNING',
        `${displayUrl} already answered before ${this.label} started; ${
          this.hooks.ci === true
            ? 'stop that process (reuseExisting is ignored in CI)'
            : 'stop that process or set reuseExisting: true'
        }`,
      );
    }
    if (aborted()) return;
    const readinessBudget = startupTimeout - (Date.now() - startedAt);
    const { env, forwarded } = await childEnv(this.command, this.hooks);
    if (aborted()) return;
    const unusable = forwarded.find(([, value]) => value.includes('\0'));
    if (unusable !== undefined) {
      throw new InfrastructureError('APP_UNREACHABLE', `${this.label} failed to start "${this.command.executable}": env.${unusable[0]} contains a null byte`);
    }
    const deadline = Date.now() + readinessBudget;
    if (this.command.log !== undefined) {
      this.envSecrets = forwarded.filter(([name, value]) =>
        value.length >= REDACTED_ENV_MIN_LENGTH && !(this.command.env?.[name] === value && PLAIN_SERVER_SETTING.test(`${name}=${value}`)),
      );
    }
    const logFd = this.openLog();
    const logOffset = logFd === undefined ? undefined : fs.fstatSync(logFd).size;
    let child: ChildProcess;
    try {
      child = spawn(this.command.executable, [...(this.command.args ?? [])], {
        cwd: path.resolve(this.projectRoot, this.command.cwd ?? '.'),
        env,
        detached: process.platform !== 'win32',
        stdio: logFd === undefined ? 'ignore' : ['ignore', logFd, logFd],
      });
    } catch (cause) {
      throw new InfrastructureError(
        'APP_UNREACHABLE',
        `${this.label} failed to start "${this.command.executable}": ${errorMessage(cause)}`,
        { cause },
      );
    } finally {
      if (logFd !== undefined) fs.closeSync(logFd);
    }
    this.child = child;
    live.add(child);
    let patient: AbortController | undefined;
    let spawnError: Error | undefined;
    child.on('error', (error) => {
      spawnError = error;
      patient?.abort();
    });
    let exit: ExitStatus | undefined;
    const exited = new Promise<void>((resolve) => {
      child.once('exit', (code, exitSignal) => {
        exit = { code, signal: exitSignal };
        patient?.abort();
        resolve();
        const unexpected = this.watching;
        this.watching = false;
        if (unexpected) {
          this.hooks.unexpectedExit?.(this.unreachable(`${this.label} ${describeExit(exit)} after becoming ready`, logOffset));
        }
      });
    });

    const portWasFree = before === 'refused';
    const half = Math.floor(startupTimeout / 2);
    let noticed = half < PROGRESS_NOTICE_MIN_MS;
    let pollMs = READY_POLL_MIN_MS;
    let lastStatus: number | undefined;
    let ready = false;
    let answersSlowly = false;
    let markReady = (): void => undefined;
    const answered = new Promise<void>((resolve) => {
      markReady = () => {
        ready = true;
        resolve();
      };
    });
    const record = (result: ProbeResult): void => {
      if (isReady(result)) markReady();
      else if (result !== 'timeout') lastStatus = typeof result === 'number' ? result : undefined;
    };
    const probe = async (timeoutMs: number, remainingMs: number): Promise<void> => {
      if (!portWasFree || !answersSlowly || patient !== undefined) {
        const result = await probeUrl(readyUrl, timeoutMs, signal);
        record(result);
        if (result !== 'timeout' || timeoutMs === READY_PROBE_TIMEOUT_MS) answersSlowly = result === 'timeout';
        return;
      }
      const own = new AbortController();
      patient = own;
      const result = await probeUrl(readyUrl, remainingMs, signal === undefined ? own.signal : AbortSignal.any([signal, own.signal]));
      patient = undefined;
      answersSlowly = false;
      record(result);
    };
    for (;;) {
      if (aborted()) {
        await this.stop(force);
        return;
      }
      if (spawnError !== undefined) {
        throw new InfrastructureError(
          'APP_UNREACHABLE',
          `${this.label} failed to start: ${spawnError.message}`,
          { cause: spawnError },
        );
      }
      if (exit !== undefined) {
        throw this.unreachable(`${this.label} ${describeExit(exit)} before becoming ready`, logOffset);
      }
      if (ready) {
        patient?.abort();
        this.watching = true;
        return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        await this.stop(force);
        const message = lastStatus === undefined
          ? `${this.label} was not reachable at ${displayUrl} within ${startupTimeout} ms`
          : `${this.label} did not become ready within ${startupTimeout} ms. Last response from ${displayUrl} was HTTP ${lastStatus} (expected 200-499)`;
        throw this.unreachable(message, logOffset);
      }
      if (!noticed && remaining <= half) {
        noticed = true;
        const log = this.command.log === undefined ? '' : `; log: ${this.logDisplayPath()}`;
        this.hooks.notice?.(
          `${this.label} is still starting after ${Math.round((startupTimeout - remaining) / 1000)}s: waiting for ${displayUrl}${log}`,
        );
      }
      const untilHalf = noticed ? Number.POSITIVE_INFINITY : Math.max(READY_POLL_MIN_MS, remaining - half);
      const probeMs = Math.min(READY_PROBE_TIMEOUT_MS, remaining, untilHalf);
      await waitAtMost(Promise.race([probe(probeMs, remaining), answered]), probeMs);
      if (ready) continue;
      await Promise.race([
        sleep(Math.min(pollMs, untilHalf, Math.max(0, deadline - Date.now())), signal).catch(() => undefined),
        exited,
      ]);
      pollMs = Math.min(pollMs * 2, READY_POLL_MAX_MS);
    }
  }

  private unreachable(message: string, logOffset: number | undefined): InfrastructureError {
    if (logOffset === undefined) {
      return new InfrastructureError('APP_UNREACHABLE', `${message}\nset log on this server() to keep its output`);
    }
    const lines = this.outputSince(logOffset);
    const detail =
      lines.length === 0
        ? `no output in ${this.logDisplayPath()}`
        : `output in ${this.logDisplayPath()} since ${this.label} started:\n${lines.map((line) => `  ${line}`).join('\n')}`;
    return new InfrastructureError('APP_UNREACHABLE', `${message}\n${detail}`);
  }

  private outputSince(offset: number): string[] {
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.logPath(), 'r');
      const { size } = fs.fstatSync(fd);
      const from = Math.max(offset, size - OUTPUT_READ_BYTES);
      const buffer = Buffer.alloc(Math.max(size - from, 0));
      const read = fs.readSync(fd, buffer, 0, buffer.length, from);
      const ledger = new SecretLedger([...processSecrets.entries(), ...this.envSecrets], processSecretsBeside);
      return outputTail(ledger.redact(stripVTControlCharacters(buffer.toString('utf8', 0, read))), from > offset);
    } catch {
      return [];
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  private logPath(): string {
    return path.resolve(this.projectRoot, this.command.log ?? '');
  }

  private logDisplayPath(): string {
    return path.relative(this.projectRoot, this.logPath());
  }

  private openLog(): number | undefined {
    if (this.command.log === undefined) return undefined;
    const logPath = this.logPath();
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      return fs.openSync(logPath, 'a');
    } catch (cause) {
      throw new InfrastructureError(
        'APP_UNREACHABLE',
        `${this.label} could not open its log file ${logPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
  }

  async stop(force?: AbortSignal): Promise<void> {
    if (this.stopping !== undefined) return this.stopping;
    this.watching = false;
    const child = this.child;
    this.child = null;
    if (child === null) return;
    const stopped = this.terminate(child, force);
    this.stopping = stopped;
    trackStop(stopped);
    try {
      await stopped;
    } finally {
      if (this.stopping === stopped) this.stopping = undefined;
    }
  }

  private async terminate(child: ChildProcess, force?: AbortSignal): Promise<void> {
    const pid = child.pid;
    if (pid === undefined) {
      live.delete(child);
      return;
    }

    const exited = child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => child.once('exit', () => resolve()));
    if (process.platform === 'win32') {
      if (processGroupRunning(child)) {
        const error = await new Promise<Error | null>((resolve) => {
          execFile(TASKKILL, taskkillArgs(pid), TASKKILL_OPTIONS, resolve);
        });
        if (error !== null) {
          signalProcessGroup(child, 'SIGKILL');
          this.hooks.notice?.(`${this.label} could not stop its Windows process tree. Child processes may still be running.`, 'warning');
        }
      }
      await exited;
      live.delete(child);
      return;
    }

    const shutdownTimeout = this.command.shutdownTimeout ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    signalProcessGroup(child, 'SIGTERM');
    const timer = new AbortController();
    const timedOut = sleep(shutdownTimeout, timer.signal).then(
      () => 'timeout' as const,
      () => 'exited' as const,
    );
    const forced = new Promise<'timeout'>((resolve) => {
      if (force === undefined) return;
      if (force.aborted) resolve('timeout');
      else force.addEventListener('abort', () => resolve('timeout'), { once: true, signal: timer.signal });
    });
    const groupExited = (async () => {
      while (processGroupRunning(child)) {
        const poll = sleep(25, timer.signal);
        await (child.exitCode === null && child.signalCode === null ? Promise.race([exited, poll]) : poll);
      }

      await exited;
    })().catch(() => undefined);
    const winner = await Promise.race([groupExited.then(() => 'exited' as const), timedOut, forced]);
    timer.abort();
    if (winner === 'timeout') {
      signalProcessGroup(child, 'SIGKILL');
      await exited.catch(() => undefined);
    }
    live.delete(child);
  }
}

function outputTail(output: string, startsMidLine: boolean): string[] {
  const lines = output.replace(/\r\n?/g, '\n').split('\n');
  if (startsMidLine && lines.length > 1) lines.shift();
  const tail: string[] = [];
  let chars = 0;
  for (const raw of lines.toReversed()) {
    const line = raw.trimEnd();
    if (line === '') continue;
    chars += line.length;
    if (tail.length > 0 && chars > OUTPUT_TAIL_CHARS) break;
    tail.push(bound(line, OUTPUT_TAIL_CHARS));
    if (tail.length === OUTPUT_TAIL_LINES) break;
  }
  return tail.toReversed();
}
