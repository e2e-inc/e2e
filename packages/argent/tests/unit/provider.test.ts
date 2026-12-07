import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import type { DeviceRequest } from '@e2e-dev/mobile';
import { agentDevice, startDaemon, stopDaemon } from '../../src/daemon.ts';
import { argent } from '../../src/provider.ts';

// The pinned sim-remote, which a test points at the fake below for this machine.
const pin = vi.hoisted(() => ({ version: '', assets: {} as Record<string, { name: string; sha256: string } | undefined> }));
vi.mock('../../src/sim-remote.ts', async (importActual) => {
  const { SIM_REMOTE } = await importActual<typeof import('../../src/sim-remote.ts')>();
  Object.assign(pin, structuredClone(SIM_REMOTE));
  return { SIM_REMOTE: pin };
});

// The lease's agent-device daemon, which a successful acquire starts and release stops: stand-ins
// that note the stop in sim-remote's calls, to show its order against the logout.
vi.mock('../../src/daemon.ts', async (importActual) => ({
  ...await importActual<typeof import('../../src/daemon.ts')>(),
  startDaemon: vi.fn(async () => {}),
  stopDaemon: vi.fn(async () => { await appendFile(calls, 'agent-device daemon stop\n'); }),
}));

let root: string;
let simRemote: string;
let calls: string;

// A sim-remote that records its arguments and answers like one whose machine has a booted iPhone.
const FAKE = `#!/bin/sh
echo "$*" >>"$FAKE_CALLS"
# The session and key sim-remote 1.2.0 would use: the ARGENT_CLOUD_ names first.
echo "\${ARGENT_CLOUD_SESSION:-$SIM_REMOTE_SESSION} \${ARGENT_CLOUD_API_KEY:-$SIM_ROUTER_API_KEY}" >>"$FAKE_CALLS.env"
case "$1 $2" in
  "login "*) echo "Acquired machine m1." ;;
  "install-shims --dir") echo "install-shims ran" >>"\${3%/*}/shims.log"
    # Its plutil, which the lease's plutil runs off macOS: plists here are JSON already.
    mkdir -p "$3" && printf '#!/bin/sh\nexec cat "$5"\n' >"$3/plutil" && chmod +x "$3/plutil" ;;
  "reverse start") [ -n "$FAKE_REVERSE_OK" ] || { echo "error: reverse refused" >&2; exit 1; } ;;
  "simctl list") [ -z "$FAKE_TRUNCATED_STATE" ] || { d=$(echo "$FAKE_TRUNCATED_STATE"/e2e-argent-*)/argent-xcodebuild-x; mkdir "$d" && printf '{"pid":' >"$d/state.json"; }
    echo '{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-26-0":[{"udid":"U1","name":"'"$FAKE_SIMULATOR"'","state":"Booted"}]}}' ;;
esac
`;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'argent-provider-'));
  simRemote = path.join(root, 'bin', 'sim-remote');
  calls = path.join(root, 'calls');
  await mkdir(path.dirname(simRemote));
  await writeFile(simRemote, FAKE);
  await chmod(simRemote, 0o755);
  await writeFile(calls, '');
  // Lease directories, the cache and sim-remote's socket all land under `root`.
  vi.stubEnv('TMPDIR', root);
  vi.stubEnv('HOME', root);
  vi.stubEnv('XDG_CACHE_HOME', '');
  // agent-device's runner, as a previous run left it in the cache: no test downloads it unless it removes this.
  await mkdir(path.join(cache(), `runner-${agentDevice().version}`, 'Runner.app'), { recursive: true });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

const request = (overrides: Partial<DeviceRequest> = {}, env: DeviceRequest['env'] = {}): DeviceRequest => ({
  platform: 'ios', runId: 'run-a', targetName: 'ios', slot: 0, slots: 1, agentDeviceVersion: agentDevice().version,
  projectRoot: root, signal: new AbortController().signal, log: vi.fn(),
  env: { ARGENT_CLOUD_API_KEY: 'key', PATH: process.env['PATH'], SIM_REMOTE_BIN: simRemote, FAKE_CALLS: calls, FAKE_SIMULATOR: 'iPhone 17', ...env },
  ...overrides,
});

const recorded = async () => (await readFile(calls, 'utf8')).split('\n').filter(Boolean);
const leaseDirs = async () => (await readdir(root)).filter((entry) => entry.startsWith('e2e-argent-'));

it.each<[string, Partial<DeviceRequest>, DeviceRequest['env']]>([
  ['no API key', {}, { ARGENT_CLOUD_API_KEY: '' }],
  ['an Android target', { platform: 'android' }, {}],
  ['another agent-device version', { agentDeviceVersion: '0.0.1' }, {}],
  ['a missing build', { appPath: '/nonexistent/App.app' }, {}],
  ['no sim-remote', {}, { SIM_REMOTE_BIN: '/nonexistent/sim-remote' }],
  ['a DEVELOPER_DIR without Xcode', {}, { DEVELOPER_DIR: '/nonexistent/Developer' }],
])('refuses %s as a configuration error before calling sim-remote', async (_, overrides, env) => {
  await expect(argent().acquire(request(overrides, env))).rejects.toMatchObject({ name: 'ConfigurationError', code: 'INVALID_CONFIG' });
  expect(await recorded()).toEqual([]);
  expect(await leaseDirs()).toEqual([]);
});

it.each([
  { acquireTimeout: 0 }, { acquireTimeout: Number.NaN }, { reversePorts: [70_000] }, { reversePorts: '8081' as unknown as number[] },
  { device: 123 as unknown as string }, { device: ' ' }, { simRemote: true as unknown as string },
])('refuses option %o as a configuration error', (options) => {
  expect(() => argent(options)).toThrow(expect.objectContaining({ name: 'ConfigurationError', code: 'INVALID_CONFIG' }));
});

const keptLogs = (log: ReturnType<typeof vi.fn>) => log.mock.calls.map(([line]) => /diagnostic logs in (\S+)/.exec(String(line))?.[1]).find(Boolean);

it('logs out, stops the session daemon and removes the lease when acquire fails after login, with no logs to keep before the shims ran', async () => {
  const log = vi.fn();
  await expect(argent({ device: 'iPhone 99' }).acquire(request({ log }))).rejects.toThrow(/no simulator named "iPhone 99"/);
  const made = await recorded();
  expect(made[0]).toMatch(/^login /);
  expect(made.slice(-2)).toEqual(['logout', 'daemon stop']);
  expect(await leaseDirs()).toEqual([]);
  expect(keptLogs(log)).toBeUndefined();
});

it('logs out when a runner shim left a truncated state file in the lease', async () => {
  await expect(argent({ device: 'iPhone 99' }).acquire(request({}, { FAKE_TRUNCATED_STATE: root }))).rejects.toThrow(/no simulator named "iPhone 99"/);
  expect((await recorded()).slice(-2)).toEqual(['logout', 'daemon stop']);
});

it('runs a SIM_REMOTE_BIN path relative to the project root', async () => {
  await expect(argent({ device: 'iPhone 99' }).acquire(request({}, { SIM_REMOTE_BIN: 'bin/sim-remote' }))).rejects.toThrow(/no simulator/);
  expect((await recorded())[0]).toMatch(/^login /);
});

const cache = () => path.join(root, ...(process.platform === 'darwin' ? ['Library', 'Caches'] : ['.cache']), 'e2e-argent');
const here = `${process.platform}-${process.arch}`;
/** Pins the fake as this machine's sim-remote and serves `body` for it; returns the fetch mock. */
const serveSimRemote = (body: string) => {
  const real = pin.assets[here];
  pin.assets[here] = { name: 'sim-remote-test', sha256: createHash('sha256').update(FAKE).digest('hex') };
  onTestFinished(() => { pin.assets[here] = real; });
  const fetch = vi.fn(async () => new Response(body));
  vi.stubGlobal('fetch', fetch);
  return fetch;
};

it('downloads the pinned sim-remote when SIM_REMOTE_BIN is blank, runs it from the cache, and downloads it only once', async () => {
  const fetch = serveSimRemote(FAKE);
  // No sim-remote on PATH counts: only the download can run the fake.
  for (let run = 0; run < 2; run++) {
    await expect(argent({ device: 'iPhone 99' }).acquire(request({}, { SIM_REMOTE_BIN: ' ', PATH: '/usr/bin:/bin' }))).rejects.toThrow(/no simulator/);
  }
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]).toEqual([`https://github.com/software-mansion/sim-remote-releases/releases/download/v${pin.version}/sim-remote-test`, expect.anything()]);
  expect((await recorded()).filter((call) => call.startsWith('login '))).toHaveLength(2);
  const bin = path.join(cache(), `sim-remote-${pin.version}`);
  expect(await readdir(bin)).toEqual(['sim-remote']);
  expect((await stat(path.join(bin, 'sim-remote'))).mode & 0o777).toBe(0o755);
});

it('shares one sim-remote download between acquires in parallel', async () => {
  const fetch = serveSimRemote(FAKE);
  // Answered late, so the second acquire looks for sim-remote while the first is still downloading it.
  fetch.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(new Response(FAKE)), 200)));
  const acquire = () => argent({ device: 'iPhone 99' }).acquire(request({}, { SIM_REMOTE_BIN: undefined, PATH: '/usr/bin:/bin' }));
  const results = await Promise.allSettled([acquire(), acquire()]);
  expect(results).toEqual([
    { status: 'rejected', reason: expect.objectContaining({ message: expect.stringMatching(/no simulator/) }) },
    { status: 'rejected', reason: expect.objectContaining({ message: expect.stringMatching(/no simulator/) }) },
  ]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect((await recorded()).filter((call) => call.startsWith('login '))).toHaveLength(2);
});

it('refuses a downloaded sim-remote that does not match the pinned sha256, before leasing, and does not cache it', async () => {
  serveSimRemote(`${FAKE}# swapped\n`);
  await expect(argent().acquire(request({}, { SIM_REMOTE_BIN: undefined }))).rejects.toThrow(/does not match the sha256/);
  expect(await recorded()).toEqual([]);
  expect(await leaseDirs()).toEqual([]);
  expect((await readdir(cache(), { recursive: true }).catch(() => [])).filter((entry) => entry.includes('sim-remote'))).toEqual([]);
});

it('says how to get past a first run that cannot reach github.com, before leasing', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
  await expect(argent().acquire(request({}, { SIM_REMOTE_BIN: undefined }))).rejects.toThrow(/fetch failed\. .*release-assets\.githubusercontent\.com.*#troubleshooting/);
  expect(await recorded()).toEqual([]);
  expect(await leaseDirs()).toEqual([]);
});

it('refuses a machine sim-remote ships no build for as a configuration error, without a download', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const { platform, arch } = process;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  Object.defineProperty(process, 'arch', { value: 'x64' });
  try {
    await expect(argent().acquire(request({}, { SIM_REMOTE_BIN: undefined }))).rejects.toMatchObject({ name: 'ConfigurationError', code: 'INVALID_CONFIG', message: expect.stringMatching(/Apple silicon Macs and Linux/) });
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
    Object.defineProperty(process, 'arch', { value: arch });
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(await recorded()).toEqual([]);
  expect(await leaseDirs()).toEqual([]);
});

it('runs sim-remote in the lease session with the resolved key, over ARGENT_CLOUD_ names in the run environment', async () => {
  await expect(argent({ device: 'iPhone 99' }).acquire(request({}, { ARGENT_CLOUD_SESSION: 'shared', ARGENT_CLOUD_API_KEY: ' key ' }))).rejects.toThrow(/no simulator/);
  const used = new Set((await readFile(`${calls}.env`, 'utf8')).split('\n').filter(Boolean));
  expect([...used]).toEqual([expect.stringMatching(/^e2e-[0-9a-f]{12} key$/)]);
});

it('rejects a runner archive that does not match the release sha256 before leasing, and does not cache it', async () => {
  await rm(path.join(cache(), `runner-${agentDevice().version}`), { recursive: true });
  const fetch = vi.fn(async (url: string) => (url.endsWith('.manifest.json')
    ? Response.json({ sha256: 'a'.repeat(64), platform_target: 'iphonesimulator' })
    : new Response('not the runner')));
  vi.stubGlobal('fetch', fetch);
  await expect(argent().acquire(request())).rejects.toThrow(/does not match its release sha256/);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(await recorded()).toEqual([]);
  expect(await leaseDirs()).toEqual([]);
  expect((await readdir(cache())).filter((entry) => entry.includes('runner-'))).toEqual([]);
});

it('downloads the runner into a cache that does not exist yet, with SIM_REMOTE_BIN set', async () => {
  const version = agentDevice().version;
  await rm(cache(), { recursive: true });
  const staged = path.join(root, 'staged');
  await mkdir(path.join(staged, `agent-device-ios-runner-${version}.app`), { recursive: true });
  await promisify(execFile)('tar', ['-czf', path.join(root, 'runner.tar.gz'), '-C', staged, '.']);
  const archive = await readFile(path.join(root, 'runner.tar.gz'));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.endsWith('.manifest.json')
    ? Response.json({ sha256: createHash('sha256').update(archive).digest('hex'), platform_target: 'iphonesimulator' })
    : new Response(archive))));
  await expect(argent({ device: 'iPhone 99' }).acquire(request())).rejects.toThrow(/no simulator named "iPhone 99"/);
  expect((await stat(path.join(cache(), `runner-${version}`, 'Runner.app'))).isDirectory()).toBe(true);
});

it('keeps the logs of a lease that failed after its shims ran, readable by this user only', async () => {
  const log = vi.fn();
  await expect(argent({ reversePorts: [8081] }).acquire(request({ log }))).rejects.toThrow(/reverse refused/);
  const kept = keptLogs(log);
  expect(await readFile(path.join(kept!, 'shims.log'), 'utf8')).toContain('install-shims ran');
  expect((await stat(path.dirname(kept!))).mode & 0o777).toBe(0o700);
  expect((await recorded()).slice(-2)).toEqual(['logout', 'daemon stop']);
});

it('installs the build on the leased simulator, opens the reverse ports, and on release stops the daemon, logs out and removes the lease', async () => {
  const app = path.join(root, 'HelloApp.app');
  await mkdir(app);
  await writeFile(path.join(app, 'Info.plist'), JSON.stringify({ CFBundleIdentifier: 'dev.e2e.hello' }));
  const provider = argent({ reversePorts: [8081] });
  const lease = await provider.acquire(request({ appPath: app }, { FAKE_REVERSE_OK: '1' }));
  const [dir] = await leaseDirs();
  expect(lease).toEqual({ id: expect.stringMatching(/^e2e-/), client: { stateDir: path.join(root, dir!, 'state') }, deviceId: 'U1', installedApp: 'dev.e2e.hello' });
  expect(await recorded()).toEqual(expect.arrayContaining(['reverse start U1 8081', `simctl install U1 ${app}`]));
  expect(vi.mocked(startDaemon)).toHaveBeenCalledWith({ stateDir: path.join(root, dir!, 'state'), udid: 'U1' }, expect.objectContaining({ SIM_REMOTE_BIN: simRemote }), expect.anything());

  await provider.release(lease, { runId: 'run-a', targetName: 'ios', env: {}, signal: new AbortController().signal, log: vi.fn() });
  expect(vi.mocked(stopDaemon)).toHaveBeenCalledWith(path.join(root, dir!, 'state'), expect.anything(), expect.anything());
  expect((await recorded()).slice(-3)).toEqual(['agent-device daemon stop', 'logout', 'daemon stop']);
  expect(await leaseDirs()).toEqual([]);
});

// On a Mac the cache is in ~/Library/Caches, whatever XDG_CACHE_HOME says.
it.runIf(process.platform === 'linux')('keeps its downloads in the run environment\'s XDG_CACHE_HOME', async () => {
  serveSimRemote(FAKE);
  vi.stubEnv('XDG_CACHE_HOME', path.join(root, 'not-the-run'));
  const xdg = path.join(root, 'xdg');
  await mkdir(path.join(xdg, 'e2e-argent', `runner-${agentDevice().version}`, 'Runner.app'), { recursive: true });
  await expect(argent({ device: 'iPhone 99' }).acquire(request({}, { SIM_REMOTE_BIN: undefined, XDG_CACHE_HOME: xdg }))).rejects.toThrow(/no simulator/);
  expect((await stat(path.join(xdg, 'e2e-argent', `sim-remote-${pin.version}`, 'sim-remote'))).isFile()).toBe(true);
});
