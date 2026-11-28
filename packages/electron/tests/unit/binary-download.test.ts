import { type ChildProcess, execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it, onTestFinished } from 'vitest';
import { ensureElectronBinary, resolveExecutable } from '../../src/executable.ts';

const root = mkdtempSync(path.join(tmpdir(), 'e2e-electron-download-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/**
 * A stand-in for the `electron` package's `install.js`, with the properties
 * of the real one that matter here: it leaves at once when `path.txt` and
 * the binary are in place, it writes the binary early and the framework the
 * binary loads late, and it writes `path.txt` last. It logs `extract` when
 * it starts writing and `overlap` when another one is writing already, which
 * is what truncates a real framework. The marker holds its pid, so a marker
 * left by a killed one does not count. It writes the framework once the test
 * lets it (the `finish` file), so a test decides what happens meanwhile, and
 * gives up after a while so a failed test leaves no process behind.
 */
const INSTALL_JS = `
const fs = require('node:fs');
const path = require('node:path');
const log = (line) => fs.appendFileSync(path.join(__dirname, 'install.log'), line + '\\n');
const marker = path.join(__dirname, 'extracting');
const binary = path.join(__dirname, 'dist', 'electron');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
if (fs.existsSync(path.join(__dirname, 'path.txt')) && fs.existsSync(binary)) process.exit(0);
if (fs.existsSync(marker) && alive(Number(fs.readFileSync(marker, 'utf8')))) log('overlap');
fs.writeFileSync(marker, String(process.pid));
log('extract');
fs.mkdirSync(path.dirname(binary), { recursive: true });
fs.writeFileSync(binary, '');
const started = Date.now();
const waiting = setInterval(() => {
  if (Date.now() - started > 45000) process.exit(1);
  if (!fs.existsSync(path.join(__dirname, 'finish'))) return;
  clearInterval(waiting);
  fs.writeFileSync(path.join(__dirname, 'dist', 'framework'), '');
  fs.rmSync(marker, { force: true });
  fs.writeFileSync(path.join(__dirname, 'path.txt'), 'electron');
}, 10);
`;

interface Fixture {
  /** The one `electron` package, as a package manager's store holds it. */
  readonly electron: string;
  /** Two projects that both link to it: a checkout, and a scratch project that takes its dependencies from the checkout. */
  readonly projects: readonly [string, string];
  /** What the stand-in `install.js` logged, one word per line. */
  readonly installs: () => string[];
  /** Whether a stand-in `install.js` is writing the binary. */
  readonly extracting: () => boolean;
  /** Whether the framework the binary loads is written: the last part of a download. */
  readonly framework: () => boolean;
  /** Lets the stand-in `install.js` that is writing, and any later one, finish. */
  readonly finish: () => void;
  /** Whether a process holds the package's install lock. */
  readonly locked: () => boolean;
}

function fixture(name: string): Fixture {
  const electron = path.join(root, name, 'store', 'electron');
  mkdirSync(electron, { recursive: true });
  writeFileSync(path.join(electron, 'package.json'), JSON.stringify({ name: 'electron', version: '45.5.0', main: 'index.js' }));
  writeFileSync(path.join(electron, 'index.js'), '');
  writeFileSync(path.join(electron, 'install.js'), INSTALL_JS);
  const projects = (['checkout', 'scratch'] as const).map((project) => {
    const directory = path.join(root, name, project);
    mkdirSync(path.join(directory, 'node_modules'), { recursive: true });
    writeFileSync(path.join(directory, 'package.json'), '{}');
    symlinkSync(electron, path.join(directory, 'node_modules', 'electron'), 'junction');
    return directory;
  }) as [string, string];
  const log = path.join(electron, 'install.log');
  return {
    electron,
    projects,
    installs: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []),
    extracting: () => existsSync(path.join(electron, 'extracting')),
    framework: () => existsSync(path.join(electron, 'dist', 'framework')),
    finish: () => writeFileSync(path.join(electron, 'finish'), ''),
    locked: () => existsSync(path.join(electron, '.e2e-install.lock')),
  };
}

const helper = fileURLToPath(new URL('./helpers/prepare-run.ts', import.meta.url));

/** How long a run's prepare step may take here once its download may finish: process starts on a busy machine. */
const PREPARE_MS = 20_000;

/**
 * Starts a run's prepare step for `project` in a process of its own, killed
 * when the test ends. `exited()` says how it ended, `'still running'` when
 * it has not `PREPARE_MS` after the call.
 */
function prepareRun(project: string): { readonly child: ChildProcess; readonly exited: () => Promise<'prepared' | 'still running' | Error> } {
  const run = promisify(execFile)(process.execPath, [helper, project]);
  onTestFinished(() => void run.child.kill('SIGKILL'));
  const exited = run.then(
    () => 'prepared' as const,
    (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))),
  );
  return { child: run.child, exited: () => Promise.race([exited, sleep(PREPARE_MS).then(() => 'still running' as const)]) };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether `condition` came true within ten seconds: time for two processes to start on a busy machine. */
async function eventually(condition: () => boolean): Promise<boolean> {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline && !condition(); ) await sleep(10);
  return condition();
}

/** Time for a second run to start and reach the package while the first one's download is held open. */
const ARRIVAL_MS = 1_500;

/** How this process's own prepare step for `project` ended within `ARRIVAL_MS`, and what it logged; cancelled after that. */
async function prepared(project: string, env: NodeJS.ProcessEnv): Promise<{ outcome: string; lines: string[] }> {
  const lines: string[] = [];
  const cancel = new AbortController();
  const step = ensureElectronBinary(project, undefined, env, (line) => lines.push(line), cancel.signal).then(
    () => 'ready',
    (cause: unknown) => `failed: ${String(cause)}`,
  );
  const outcome = await Promise.race([step, sleep(ARRIVAL_MS).then(() => 'still preparing')]);
  cancel.abort();
  await step;
  return { outcome, lines };
}

describe('downloading the Electron binary', { timeout: 60_000 }, () => {
  it('writes it once when two runs that share the electron package start together', async () => {
    const { projects, installs, extracting, finish, locked } = fixture('together');
    const runs = projects.map((project) => prepareRun(project));
    expect(await eventually(extracting)).toBe(true);
    await sleep(ARRIVAL_MS);
    finish();
    expect(await Promise.all(runs.map((run) => run.exited()))).toEqual(['prepared', 'prepared']);
    expect(installs()).toEqual(['extract']);
    expect(locked()).toBe(false);
    for (const project of projects) expect(resolveExecutable(project, undefined, {})).toMatch(/electron$/);
  });

  it('waits for a download whose run was killed, since its install.js is still writing', async () => {
    const { projects, installs, extracting, finish } = fixture('killed-run');
    const first = prepareRun(projects[0]);
    expect(await eventually(extracting)).toBe(true);
    // The run only: what a timeout or an out-of-memory kill takes, leaving the process it started.
    first.child.kill('SIGKILL');
    expect(await first.exited()).toBeInstanceOf(Error);
    const second = prepareRun(projects[1]);
    await sleep(ARRIVAL_MS);
    finish();
    expect(await second.exited()).toBe('prepared');
    expect(installs()).toEqual(['extract']);
  });

  // Passes without the lock too, which leaves nothing behind to wait for.
  it('as a guard for the lock: downloads again after a download that was killed half way and left its lock', async () => {
    const { electron, projects, installs, extracting, finish, locked } = fixture('killed-download');
    const first = prepareRun(projects[0]);
    expect(await eventually(extracting)).toBe(true);
    process.kill(Number(readFileSync(path.join(electron, 'extracting'), 'utf8')), 'SIGKILL');
    expect(await first.exited()).toBeInstanceOf(Error);
    finish();
    expect(await prepareRun(projects[1]).exited()).toBe('prepared');
    expect(installs()).toEqual(['extract', 'extract']);
    expect(locked()).toBe(false);
  });

  it('waits for the framework when a path.txt left behind makes a half-written binary look ready', async () => {
    const { electron, projects, installs, extracting, framework, finish } = fixture('left-path');
    // What deleting only `dist` leaves, or a download over an older binary.
    writeFileSync(path.join(electron, 'path.txt'), 'electron');
    const first = prepareRun(projects[0]);
    expect(await eventually(extracting)).toBe(true);
    const lines: string[] = [];
    const second = ensureElectronBinary(projects[1], undefined, process.env, (line) => lines.push(line), new AbortController().signal).then(framework);
    expect(await Promise.race([second, sleep(ARRIVAL_MS).then(() => 'waiting')])).toBe('waiting');
    finish();
    expect(await second).toBe(true);
    expect(lines).toEqual(['waiting for another run that is writing the Electron 45.5.0 binary', 'waiting for another run that is downloading the Electron binary']);
    expect(await first.exited()).toBe('prepared');
    expect(installs()).toEqual(['extract']);
  });

  it('as a guard for that wait: starts no process for a binary that is in place, with no download running', async () => {
    const { electron, projects, installs } = fixture('in-place');
    mkdirSync(path.join(electron, 'dist'));
    writeFileSync(path.join(electron, 'dist', 'electron'), '');
    writeFileSync(path.join(electron, 'path.txt'), 'electron');
    // An install.js that would fail the step if anything ran it.
    writeFileSync(path.join(electron, 'install.js'), 'process.exit(1);');
    expect(await prepared(projects[0], process.env)).toEqual({ outcome: 'ready', lines: [] });
    expect(installs()).toEqual([]);
  });

  it('as a guard for that wait: waits for no download when ELECTRON_OVERRIDE_DIST_PATH names the binary, which no download writes', async () => {
    const { electron, projects, installs } = fixture('override');
    const override = path.join(root, 'override', 'custom-dist');
    mkdirSync(override);
    writeFileSync(path.join(override, 'electron'), '');
    // Another run is downloading the package's own binary.
    writeFileSync(path.join(electron, '.e2e-install.lock'), `elsewhere.example ${process.pid} other`);
    expect(await prepared(projects[0], { ...process.env, ELECTRON_OVERRIDE_DIST_PATH: override })).toEqual({ outcome: 'ready', lines: [] });
    expect(installs()).toEqual([]);
  });

  it('releases the lock when the run that is downloading is cancelled', async () => {
    const { projects, installs, extracting, locked } = fixture('cancelled-download');
    const cancel = new AbortController();
    const downloading = ensureElectronBinary(projects[0], undefined, process.env, () => undefined, cancel.signal);
    expect(await eventually(extracting)).toBe(true);
    expect(locked()).toBe(true);
    cancel.abort();
    await expect(downloading).rejects.toMatchObject({ code: 'ELECTRON_INSTALL_FAILED' });
    expect(await eventually(() => !locked())).toBe(true);
    expect(installs()).toEqual(['extract']);
  });

  it('stops waiting for another run\'s download when its own run is cancelled', async () => {
    const { projects, installs, extracting, finish } = fixture('cancelled');
    const first = prepareRun(projects[0]);
    expect(await eventually(extracting)).toBe(true);
    const cancel = new AbortController();
    const waiting = ensureElectronBinary(projects[1], undefined, process.env, () => undefined, cancel.signal);
    setTimeout(() => cancel.abort(), ARRIVAL_MS);
    await expect(waiting).rejects.toMatchObject({ code: 'ELECTRON_INSTALL_FAILED' });
    finish();
    expect(await first.exited()).toBe('prepared');
    expect(installs()).toEqual(['extract']);
  });
});
