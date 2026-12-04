import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DeviceRequest } from '@e2e-dev/mobile';
import { agentDevice } from '../../src/daemon.ts';
import { argent } from '../../src/provider.ts';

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
  "install-shims --dir") echo "install-shims ran" >>"\${3%/*}/shims.log" ;;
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

it.each([{ acquireTimeout: 0 }, { acquireTimeout: Number.NaN }, { reversePorts: [70_000] }, { reversePorts: '8081' as unknown as number[] }])('refuses option %o as a configuration error', (options) => {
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

it('runs sim-remote from PATH when SIM_REMOTE_BIN is blank', async () => {
  await expect(argent({ device: 'iPhone 99' }).acquire(request({}, { SIM_REMOTE_BIN: ' ', PATH: `${path.dirname(simRemote)}:${process.env['PATH']}` }))).rejects.toThrow(/no simulator/);
  expect((await recorded())[0]).toMatch(/^login /);
});

it('runs sim-remote in the lease session with the resolved key, over ARGENT_CLOUD_ names in the run environment', async () => {
  await expect(argent({ device: 'iPhone 99' }).acquire(request({}, { ARGENT_CLOUD_SESSION: 'shared', ARGENT_CLOUD_API_KEY: ' key ' }))).rejects.toThrow(/no simulator/);
  const used = new Set((await readFile(`${calls}.env`, 'utf8')).split('\n').filter(Boolean));
  expect([...used]).toEqual([expect.stringMatching(/^e2e-[0-9a-f]{12} key$/)]);
});

it('rejects a runner archive that does not match the release sha256, and does not cache it', async () => {
  const fetch = vi.fn(async (url: string) => (url.endsWith('.manifest.json')
    ? Response.json({ sha256: 'a'.repeat(64), platform_target: 'iphonesimulator' })
    : new Response('not the runner')));
  vi.stubGlobal('fetch', fetch);
  const log = vi.fn();
  await expect(argent().acquire(request({ log }))).rejects.toThrow(/does not match its release sha256/);
  // The lease failed after its shims ran, so their log is kept, readable by this user only.
  const kept = keptLogs(log);
  expect(await readFile(path.join(kept!, 'shims.log'), 'utf8')).toContain('install-shims ran');
  expect((await stat(path.dirname(kept!))).mode & 0o777).toBe(0o700);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect((await recorded()).slice(-2)).toEqual(['logout', 'daemon stop']);
  const caches = path.join(root, ...(process.platform === 'darwin' ? ['Library', 'Caches'] : ['.cache']), 'e2e-argent');
  expect((await readdir(caches)).filter((entry) => entry.includes('runner-'))).toEqual([]);
});
