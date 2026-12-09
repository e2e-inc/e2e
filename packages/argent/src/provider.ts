import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, chmod, constants, copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DeviceProvider, DeviceRequest } from '@e2e-dev/mobile';
import { ConfigurationError, rejectUnknownKeys } from 'e2e/engine';
import { boot, type CloudSession, installShims, login, logout, pickSimulator, reverse, simRemote, simulators } from './cloud.ts';
import { agentDevice, identify, startDaemon, stopDaemon } from './daemon.ts';
import { binaryPath } from 'argent-cloud';

/** How this package names itself to Argent Cloud, as `@e2e-dev/e2b` does to E2B: sim-remote sends it with its own version. */
const CLIENT = `e2e-argent/${(createRequire(import.meta.url)('../package.json') as { version: string }).version}`;

const exec = promisify(execFile);

export interface ArgentOptions {
  /** Simulator to lease by name, such as `'iPhone 17 Pro'`. Defaults to a booted iPhone, else the first iPhone on the newest iOS. */
  readonly device?: string;
  /** Seconds to wait for a free machine. Defaults to 600. */
  readonly acquireTimeout?: number;
  /** Local ports the simulator reaches on this machine, such as a Metro dev server's `8081`. */
  readonly reversePorts?: readonly number[];
  /** Path to the `sim-remote` executable. Defaults to `SIM_REMOTE_BIN` in the run environment, then the Argent Cloud client installed with this package. */
  readonly simRemote?: string;
}

/** What `acquire` holds for one lease until `release`. */
interface Held {
  readonly dir: string;
  /** The cache directory of the run's environment. */
  readonly cache: string;
  readonly stateDir: string;
  readonly session: CloudSession;
  readonly daemonEnv: NodeJS.ProcessEnv;
  keepalive?: NodeJS.Timeout;
  /** The keepalive call in flight, which release aborts and waits for. */
  keepaliveCall?: Promise<void> | undefined;
  readonly keepaliveAbort: AbortController;
  daemonStarted?: boolean;
}

const SHIMS = fileURLToPath(new URL('../shims/', import.meta.url));

/**
 * One Argent Cloud machine and simulator per worker slot, driven by a local
 * agent-device daemon whose `xcrun simctl` and runner launch go to the cloud
 * through `sim-remote`, the same way Argent Cloud runs Maestro.
 */
export function argent(options: ArgentOptions = {}): DeviceProvider {
  rejectUnknownKeys('argent()', options, ['device', 'acquireTimeout', 'reversePorts', 'simRemote']);
  if (options.device !== undefined && !(typeof options.device === 'string' && options.device.trim() !== '')) {
    throw new ConfigurationError('INVALID_CONFIG', `argent(): device must be a simulator name, such as 'iPhone 17 Pro', not ${JSON.stringify(options.device)}`);
  }
  if (options.simRemote !== undefined && typeof options.simRemote !== 'string') {
    throw new ConfigurationError('INVALID_CONFIG', `argent(): simRemote must be the path to a sim-remote executable, not ${JSON.stringify(options.simRemote)}`);
  }
  if (options.acquireTimeout !== undefined && !(Number.isInteger(options.acquireTimeout) && options.acquireTimeout > 0)) {
    throw new ConfigurationError('INVALID_CONFIG', `argent(): acquireTimeout must be a positive whole number of seconds, not ${String(options.acquireTimeout)}`);
  }
  if (options.reversePorts !== undefined && !(Array.isArray(options.reversePorts) && options.reversePorts.every((port) => Number.isInteger(port) && port > 0 && port < 65_536))) {
    throw new ConfigurationError('INVALID_CONFIG', `argent(): reversePorts must be an array of port numbers, not ${JSON.stringify(options.reversePorts)}`);
  }
  const held = new Map<string, Held>();

  /** `failed`: the lease's acquire failed, so its logs are kept. */
  async function release(id: string, resource: Held, signal: AbortSignal, log: (line: string) => void, failed = false): Promise<void> {
    clearInterval(resource.keepalive);
    resource.keepaliveAbort.abort();
    await resource.keepaliveCall;
    const errors: unknown[] = [];
    if (resource.daemonStarted) await stopDaemon(resource.stateDir, resource.daemonEnv, signal).catch((error: unknown) => errors.push(error));
    // The runner's xcodebuild shim tears its tunnel down through the session's daemon, and a sim-remote
    // call after `daemon stop` would start another one: wait while the shim or its janitor still runs.
    for (const deadline = Date.now() + 10_000; Date.now() < deadline && !signal.aborted && await shimRunning(resource.dir);) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    // From here on the shim's teardown makes no sim-remote call; the tunnel goes with the session's daemon.
    await writeFile(path.join(resource.dir, 'released'), '').catch(() => {});
    // Logging out releases the machine; the orchestrator erases its simulators for the next tenant.
    const loggedOut = await logout(resource.session, signal).then(() => true, (error: unknown) => { errors.push(error); return false; });
    if (failed || errors.length > 0) await keepLogs(id, resource.dir, resource.cache, log);
    // Kept when logout failed: the lease's watchdog then logs out once this process exits.
    if (loggedOut) await rm(resource.dir, { recursive: true, force: true });
    held.delete(id);
    if (errors.length > 0) throw new AggregateError(errors, `Could not fully release Argent Cloud session ${id}: ${errors.map(messageOf).join('; ')}`);
  }

  return {
    name: 'Argent Cloud',
    async acquire(request) {
      if (request.platform !== 'ios') throw new ConfigurationError('INVALID_CONFIG', 'argent() runs iOS simulators only; Argent Cloud has no Android emulators yet');
      const apiKey = request.env['ARGENT_CLOUD_API_KEY']?.trim();
      if (!apiKey) throw new ConfigurationError('INVALID_CONFIG', 'argent() requires ARGENT_CLOUD_API_KEY in the run environment');
      const installed = agentDevice().version;
      if (installed !== request.agentDeviceVersion) throw new ConfigurationError('INVALID_CONFIG', `@e2e-dev/argent uses agent-device ${installed}, but @e2e-dev/mobile uses ${request.agentDeviceVersion}. Install matching versions.`);
      if (request.appPath !== undefined && !await stat(request.appPath).then(() => true, () => false)) {
        throw new ConfigurationError('INVALID_CONFIG', `argent(): the app at appPath ${request.appPath} does not exist; build it first`);
      }
      // agent-device sends a DEVELOPER_DIR from the run with every command, over the daemon's stand-in Xcode.
      const developerDir = request.env['DEVELOPER_DIR']?.trim();
      if (developerDir && !await xcodeReadable(developerDir)) {
        throw new ConfigurationError('INVALID_CONFIG', `argent(): DEVELOPER_DIR is ${developerDir}, where agent-device finds no Xcode version files. Unset it: without an Xcode the provider uses a stand-in`);
      }
      const hostPath = request.env['PATH'] ?? '';
      const cache = cacheDir(request.env);
      // Private whatever the umask: agent-device refuses the stand-in Xcode in it if others could change it.
      await mkdir(cache, { recursive: true, mode: 0o700 });
      await chmod(cache, 0o700);
      const configured = options.simRemote ?? request.env['SIM_REMOTE_BIN']?.trim();
      // A path is relative to the project, not to this process's directory; every later process gets it absolute.
      // Worker slots acquire in parallel: they share one copy in flight; later calls find it cached.
      const bin = configured ? path.resolve(request.projectRoot, configured) : await packagedSimRemoteOnce(cache);
      if (!await access(bin, constants.X_OK).then(() => true, () => false)) {
        throw new ConfigurationError('INVALID_CONFIG', `argent() cannot run sim-remote: ${bin} is not an executable${configured?.includes('/') === false ? ' (a bare name is a file in the project root; PATH is not searched)' : ''}. Fix SIM_REMOTE_BIN or the simRemote option, or unset both to use the client installed with @e2e-dev/argent`);
      }
      if (path.basename(bin) !== 'sim-remote') {
        // sim-remote starts its daemon by that name: under another it runs whichever `sim-remote` is on PATH.
        throw new ConfigurationError('INVALID_CONFIG', `sim-remote must be installed under the name \`sim-remote\` (rename a downloaded sim-remote-<target> file), not ${bin}: sim-remote starts its daemon by that name`);
      }
      // Before leasing: a machine that can't reach GitHub holds no cloud machine.
      const runnerApp = await releaseRunner(installed, cache, request.signal);
      request.signal.throwIfAborted();

      const logs = await logsDir(cache);
      const dir = await mkdtemp(path.join(tmpdir(), 'e2e-argent-'));
      const name = `e2e-${createHash('sha256').update(dir).digest('hex').slice(0, 12)}`;
      const session: CloudSession = {
        bin,
        env: {
          ...definedEnv(request.env),
          // sim-remote 1.2.0 reads the ARGENT_CLOUD_ names first, 1.0.1 only the others: an ARGENT_CLOUD_SESSION
          // left in the run's environment would put every lease in one session.
          SIM_REMOTE_SESSION: name,
          ARGENT_CLOUD_SESSION: name,
          SIM_ROUTER_API_KEY: apiKey,
          ARGENT_CLOUD_API_KEY: apiKey,
          ARGENT_CLOUD_CLIENT: CLIENT,
          ...(request.env['ARGENT_CLOUD_URL'] ? { SIM_ROUTER_URL: request.env['ARGENT_CLOUD_URL'] } : {}),
        },
      };
      const binDir = path.join(dir, 'bin');
      const simRemoteShims = path.join(dir, 'sim-remote-shims');
      const resource: Held = {
        dir,
        cache,
        stateDir: path.join(dir, 'state'),
        session,
        keepaliveAbort: new AbortController(),
        daemonEnv: {
          ...withoutAgentDeviceSettings(session.env),
          PATH: `${binDir}:${hostPath}`,
          ARGENT_HOST_PATH: hostPath,
          ARGENT_SIM_REMOTE_SHIMS: simRemoteShims,
          SIM_REMOTE_BIN: bin,
          ARGENT_LEASE_DIR: dir,
          AGENT_DEVICE_HOME: path.join(dir, 'home'),
          // Copied out by release for a lease that went wrong.
          ARGENT_SHIM_LOG: path.join(dir, 'shims.log'),
          // The daemon must outlive idle stretches: a worker that found it gone would start one without the shims.
          AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
          // Where the shim lays out the release runner as agent-device's build.
          AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH: path.join(dir, 'derived'),
          // The daemon believes it runs on a Mac, whose xcrun, xcodebuild and plutil are the shims.
          NODE_OPTIONS: [session.env['NODE_OPTIONS'], `--require ${JSON.stringify(path.join(SHIMS, 'agent-device-host.cjs'))}`].filter(Boolean).join(' '),
        },
      };
      held.set(name, resource);
      // With this process's start time, so that the watchdog takes no later process with its pid for it.
      const ownerStart = (await identify(process.pid))?.start;
      spawn(process.execPath, [path.join(SHIMS, 'lease-watchdog.mjs')], {
        detached: true,
        stdio: 'ignore',
        env: { ...session.env, NODE_OPTIONS: undefined, ARGENT_LEASE_DIR: dir, ARGENT_LEASE_OWNER: String(process.pid), ARGENT_LEASE_OWNER_START: ownerStart, SIM_REMOTE_BIN: bin, ARGENT_SHIM_LOG: path.join(logs, `${name}.watchdog.log`) },
      }).on('error', () => {}).unref();
      try {
        const machine = await login(session, options.acquireTimeout ?? 600, request.signal);
        request.log(`${name}: acquired ${machine}`);
        resource.keepalive = setInterval(() => {
          resource.keepaliveCall ??= simRemote(session, ['keepalive'], resource.keepaliveAbort.signal).then(() => {}, () => {}).finally(() => { resource.keepaliveCall = undefined; });
        }, 60_000);
        resource.keepalive.unref();

        const simulator = pickSimulator(await simulators(session, request.signal), options.device);
        if (!simulator) throw new ConfigurationError('INVALID_CONFIG', options.device === undefined ? `Argent Cloud machine ${machine} has no iPhone simulator` : `Argent Cloud machine ${machine} has no simulator named "${options.device}"`);
        if (simulator.state !== 'Booted') request.log(`${name}: booting ${simulator.name}`);
        await boot(session, simulator.udid, request.signal);

        await mkdir(binDir, { recursive: true });
        for (const shim of ['xcodebuild', 'xcrun', 'plutil']) {
          await copyFile(path.join(SHIMS, shim), path.join(binDir, shim));
          await chmod(path.join(binDir, shim), 0o755);
        }
        await copyFile(path.join(SHIMS, 'xctestconfiguration.plist'), path.join(binDir, 'xctestconfiguration.plist'));
        await installShims(session, simRemoteShims, request.signal);
        resource.daemonEnv['ARGENT_RUNNER_APP'] = runnerApp;
        if (process.platform !== 'darwin' || !await xcodeReadable(session.env['DEVELOPER_DIR'])) resource.daemonEnv['DEVELOPER_DIR'] = await standInXcode(cache);
        for (const port of options.reversePorts ?? []) await reverse(session, simulator.udid, port, request.signal);

        resource.daemonStarted = true;
        await startDaemon({ stateDir: resource.stateDir, udid: simulator.udid }, resource.daemonEnv, request.signal);
        request.log(`${name}: ${simulator.name} (${simulator.udid})`);
        const lease = { id: name, client: { stateDir: resource.stateDir }, deviceId: simulator.udid };
        if (request.appPath === undefined) return lease;
        // Install the build here, as hosted providers do, so the suite needs no install fixture.
        await simRemote(session, ['simctl', 'install', simulator.udid, request.appPath], request.signal, 600_000);
        const installedApp = await bundleId(request.appPath, resource.daemonEnv).catch((error: unknown) => {
          if (request.app === undefined) throw error;
          return request.app;
        });
        request.log(`${name}: installed ${installedApp}`);
        return { ...lease, installedApp };
      } catch (cause) {
        try {
          await release(name, resource, AbortSignal.timeout(60_000), request.log, true);
        } catch (cleanup) {
          throw new AggregateError([cause, cleanup], `Argent Cloud lease failed: ${messageOf(cause)}; cleanup also failed: ${messageOf(cleanup)}`, { cause: cleanup });
        }
        throw cause;
      }
    },
    async release(lease, context) {
      const resource = held.get(lease.id);
      if (resource) await release(lease.id, resource, context.signal, context.log);
    },
  };
}

/** Whether a runner xcodebuild shim of the lease in `dir`, or its janitor, still runs. */
async function shimRunning(dir: string): Promise<boolean> {
  for (const entry of (await readdir(dir).catch(() => [])).filter((name) => name.startsWith('argent-xcodebuild-'))) {
    const state: unknown = await readFile(path.join(dir, entry, 'state.json'), 'utf8').then(JSON.parse).catch(() => undefined);
    for (const pid of isRecord(state) ? [state['pid'], state['janitor']] : []) {
      try {
        if (typeof pid === 'number') { process.kill(pid, 0); return true; }
      } catch { /* exited */ }
    }
  }
  return false;
}

/** Keeps a failed lease's agent-device home, daemon state and shim log, and only the newest few of those. */
async function keepLogs(id: string, dir: string, cache: string, log: (line: string) => void): Promise<void> {
  const logs = await logsDir(cache);
  const kept = path.join(logs, id);
  let copied = false;
  for (const entry of ['home', 'state', 'shims.log']) {
    copied = await cp(path.join(dir, entry), path.join(kept, entry), { recursive: true }).then(() => true, () => false) || copied;
  }
  // A lease that failed before its daemon and shims ran has nothing to keep.
  if (!copied) return;
  log(`${id}: diagnostic logs in ${kept}`);
  const entries = await Promise.all((await readdir(logs)).map(async (entry) => ({ entry, mtime: (await stat(path.join(logs, entry)).catch(() => undefined))?.mtimeMs ?? 0 })));
  for (const { entry } of entries.toSorted((a, b) => b.mtime - a.mtime).slice(KEPT_LOGS)) {
    await rm(path.join(logs, entry), { recursive: true, force: true });
  }
}

const KEPT_LOGS = 20;

/** Lease logs hold the shims' full command lines: readable by this user only. */
async function logsDir(cache: string): Promise<string> {
  const logs = path.join(cache, 'logs');
  await mkdir(logs, { recursive: true, mode: 0o700 });
  await chmod(logs, 0o700);
  return logs;
}

/**
 * Whether agent-device can read the version files of the Xcode it would use, found as it finds
 * it: DEVELOPER_DIR, then `xcode-select`'s link, then /Applications/Xcode.app. A Mac with only
 * the Command Line Tools has none, and then gets the stand-in Xcode as Linux does.
 */
async function xcodeReadable(developerDir: string | undefined): Promise<boolean> {
  const selected = developerDir?.trim() || await realpath('/var/db/xcode_select_link').catch(() => undefined) || '/Applications/Xcode.app/Contents/Developer';
  const resolved = await realpath(selected).catch(() => selected);
  const bundled = path.join(resolved, 'Contents', 'Developer');
  const developer = await stat(bundled).then(() => bundled, () => resolved);
  const sdk = path.join(developer, 'Platforms', 'iPhoneSimulator.platform', 'Developer', 'SDKs', 'iPhoneSimulator.sdk');
  const files = [path.join(developer, '..', 'version.plist'), path.join(sdk, 'SDKSettings.json'), path.join(sdk, 'System', 'Library', 'CoreServices', 'SystemVersion.plist')];
  return (await Promise.all(files.map((file) => access(file, constants.R_OK).then(() => true, () => false)))).every(Boolean);
}

/**
 * agent-device's own prebuilt runner for `version`, from its GitHub release, checked against the
 * release manifest's sha256 and kept in the cache. It is what Limrun runs, and it needs no Xcode here.
 */
async function releaseRunner(version: string, cache: string, signal: AbortSignal): Promise<string> {
  const app = path.join(cache, `runner-${version}`, 'Runner.app');
  if (await stat(app).then(() => true, () => false)) return app;
  const base = `https://github.com/callstack/agent-device/releases/download/v${version}/agent-device-ios-runner-${version}`;
  const manifest: unknown = await (await download(`${base}.manifest.json`, cache, signal)).json();
  const sha256 = isRecord(manifest) ? manifest['sha256'] : undefined;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || isRecord(manifest) && manifest['platform_target'] !== 'iphonesimulator') {
    throw new Error(`agent-device ${version} publishes no iOS simulator runner manifest`);
  }
  const archive = Buffer.from(await (await download(`${base}.app.tar.gz`, cache, signal)).arrayBuffer());
  if (createHash('sha256').update(archive).digest('hex') !== sha256) throw new Error(`agent-device ${version} runner does not match its release sha256`);
  await mkdir(cache, { recursive: true });
  const staging = await mkdtemp(path.join(cache, `.runner-${version}-`));
  try {
    await writeFile(path.join(staging, 'runner.tar.gz'), archive);
    await exec('tar', ['-xzf', 'runner.tar.gz'], { cwd: staging, signal });
    const extracted = (await readdir(staging, { recursive: true })).find((entry) => path.basename(entry) === `agent-device-ios-runner-${version}.app`);
    if (extracted === undefined) throw new Error(`agent-device ${version} runner archive holds no agent-device-ios-runner-${version}.app`);
    await mkdir(path.dirname(app), { recursive: true });
    await rename(path.join(staging, extracted), app).catch(async (error: unknown) => {
      // Another worker put the same runner in place first.
      if (!await stat(app).then(() => true, () => false)) throw error;
    });
    return app;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/**
 * The Argent Cloud client of the `argent-cloud` package, copied into the cache as `sim-remote`: it
 * starts its daemon, and picks its commands, by that name. The copy is written whole under a
 * temporary name and renamed into place, so parallel workers never run a partial file.
 */
const simRemoteCopies = new Map<string, Promise<string>>();

/** The packaged sim-remote in `cache`, by the one copy in flight there, if any. */
function packagedSimRemoteOnce(cache: string): Promise<string> {
  let pending = simRemoteCopies.get(cache);
  if (pending === undefined) {
    pending = packagedSimRemote(cache).finally(() => simRemoteCopies.delete(cache));
    simRemoteCopies.set(cache, pending);
  }
  return pending;
}

async function packagedSimRemote(cache: string): Promise<string> {
  let source: string;
  try {
    source = binaryPath();
  } catch (cause) {
    // No build for this platform, or the platform package was left out of the install.
    throw new ConfigurationError('INVALID_CONFIG', `argent() has no Argent Cloud client: ${messageOf(cause)}`);
  }
  const manifest: unknown = JSON.parse(await readFile(path.join(path.dirname(source), '..', 'package.json'), 'utf8'));
  const version = isRecord(manifest) && typeof manifest['version'] === 'string' ? manifest['version'] : 'unknown';
  const bin = path.join(cache, `sim-remote-${version}`, 'sim-remote');
  if (await access(bin, constants.X_OK).then(() => true, () => false)) return bin;
  await mkdir(path.dirname(bin), { recursive: true });
  const temp = `${bin}.${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    await copyFile(source, temp);
    await chmod(temp, 0o755);
    await rename(temp, bin);
  } finally {
    await rm(temp, { force: true });
  }
  return bin;
}

/**
 * Off macOS, or on a Mac without Xcode, an Xcode with only the version files agent-device keys its runner cache on. The
 * versions are those of the Xcode the release runner is built with; nothing else reads them.
 * It lives in the cache: agent-device refuses a DEVELOPER_DIR on a path others can write to.
 */
async function standInXcode(cache: string): Promise<string> {
  const developer = path.join(cache, `xcode-${STAND_IN_XCODE.version}`, 'Xcode.app', 'Contents', 'Developer');
  const sdk = path.join(developer, 'Platforms', 'iPhoneSimulator.platform', 'Developer', 'SDKs', 'iPhoneSimulator.sdk');
  const plist = (entries: Record<string, string>) => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n${Object.entries(entries).map(([key, value]) => `\t<key>${key}</key>\n\t<string>${value}</string>\n`).join('')}</dict>\n</plist>\n`;
  // Shared by parallel leases: a file is replaced whole, never seen half written.
  const put = async (file: string, text: string) => {
    if (await readFile(file, 'utf8').catch(() => '') === text) return;
    const temp = `${file}.${process.pid}-${Math.random().toString(36).slice(2)}`;
    await writeFile(temp, text);
    await rename(temp, file);
  };
  await mkdir(path.join(sdk, 'System', 'Library', 'CoreServices'), { recursive: true, mode: 0o755 });
  await put(path.join(developer, '..', 'version.plist'), plist({ CFBundleShortVersionString: STAND_IN_XCODE.version, ProductBuildVersion: STAND_IN_XCODE.build }));
  await put(path.join(sdk, 'SDKSettings.json'), JSON.stringify({ Version: STAND_IN_XCODE.sdkVersion }));
  await put(path.join(sdk, 'System', 'Library', 'CoreServices', 'SystemVersion.plist'), plist({ ProductBuildVersion: STAND_IN_XCODE.sdkBuild }));
  return developer;
}

const STAND_IN_XCODE = { version: '27.2', build: '27B52', sdkVersion: '27.2', sdkBuild: '24B8118' };

async function download(url: string, cache: string, signal: AbortSignal): Promise<Response> {
  const response = await fetch(url, { signal }).catch((cause: unknown) => {
    if (signal.aborted) throw signal.reason;
    throw unreachable(url, cache, cause);
  });
  if (!response.ok) throw unreachable(url, cache, new Error(`it answered ${response.status}`));
  return response;
}

/** A first run's download that failed, with what to do on a machine that can't reach GitHub. */
function unreachable(url: string, cache: string, cause: unknown): Error {
  return new Error(
    `argent() could not download ${url}: ${messageOf(cause)}. A machine's first run downloads agent-device's iOS runner from github.com. ` +
      `Allow github.com and release-assets.githubusercontent.com, or copy ${cache} from a machine that has run the tests: https://e2e.com/docs/integrations/argent#troubleshooting`,
    { cause },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The app's bundle id, through the lease's plutil shim: the Mac's plutil or sim-remote's. */
async function bundleId(app: string, env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await exec('plutil', ['-extract', 'CFBundleIdentifier', 'raw', path.join(app, 'Info.plist')], { env });
  return stdout.trim();
}

/** Where downloads and failed leases' logs are kept, by the run's environment. */
function cacheDir(env: DeviceRequest['env']): string {
  if (process.platform === 'darwin') return path.join(homedir(), 'Library', 'Caches', 'e2e-argent');
  return path.join(env['XDG_CACHE_HOME'] || path.join(homedir(), '.cache'), 'e2e-argent');
}

function definedEnv(env: DeviceRequest['env']): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

/** No daemon setting from the run may select another daemon, home or connection. */
function withoutAgentDeviceSettings(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => key === 'AGENT_DEVICE_DAEMON_POLICY' || !key.startsWith('AGENT_DEVICE_')));
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
