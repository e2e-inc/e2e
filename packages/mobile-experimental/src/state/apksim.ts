import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { EngineStorageData } from '@e2e-dev/core/engine';
import { cancelled, isAppNotInstalled } from '../errors.ts';
import { invalidState, unsupported } from '../support.ts';
import {
  canonicalizeAndroidTar,
  packDirectory,
  unpackDirectory,
  validateAndroidTar,
  validateTarBuffer,
} from './archive.ts';
import { MAX_STATE_UNCOMPRESSED_BYTES, packMobileStateBlob } from './codec.ts';
import { parseMobileAppState } from './index.ts';
import { isValidAppId, type StorageBackend } from './lifecycle.ts';
import { installBeforeRestoreHint } from './runner.ts';

const APKSIM_PREFIX = 'apksim:';
const INSTANCE_NAME = /^(?!\d+$)[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const APKSIM_DATA_EXCLUDES: ReadonlySet<string> = new Set(['cache', 'code_cache', 'lib']);
const APKSIM_DATA_PRESERVE: ReadonlySet<string> = new Set(['lib']);

export interface ApksimStorageBackendOptions {
  readonly deviceId: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly hasAppPath: boolean;
  readonly onAppStopped: (appId: string) => void;
  readonly closeApp: (appId: string, call: { readonly signal: AbortSignal; readonly timeoutMs: number }) => Promise<void>;
  readonly clearAppData: (appId: string, call: { readonly signal: AbortSignal; readonly timeoutMs: number }) => Promise<void>;
}

function instanceName(deviceId: string): string {
  const name = deviceId.startsWith(APKSIM_PREFIX) ? deviceId.slice(APKSIM_PREFIX.length) : '';
  if (!INSTANCE_NAME.test(name)) {
    throw invalidState(`invalid apksim device id: ${JSON.stringify(deviceId)}`);
  }
  return name;
}

function apksimRoot(env: Readonly<Record<string, string | undefined>>): string {
  const configured = env.DROIDSIM_ROOT;
  if (configured !== undefined && configured !== '') return configured;
  const home = env.HOME && env.HOME !== '' ? env.HOME : homedir();
  return path.join(home, '.apksim');
}

function statChecked(target: string, followLinks: boolean, euid: number, label: string): void {
  let info;
  try {
    info = followLinks ? statSync(target) : lstatSync(target);
  } catch {
    throw invalidState(`${label} does not exist: ${target}`);
  }
  if (!followLinks && info.isSymbolicLink()) {
    throw invalidState(`${label} is a symbolic link and cannot be used for session state: ${target}`);
  }
  if (!info.isDirectory()) {
    throw invalidState(`${label} is not a directory: ${target}`);
  }
  if (info.uid !== euid) {
    throw invalidState(`${label} belongs to another user and cannot be used for session state: ${target}`);
  }
  if ((info.mode & 0o022) !== 0) {
    throw invalidState(`${label} can be written by other users and cannot be used for session state: ${target}`);
  }
}

function hasInstalledApp(instanceDir: string, appId: string): boolean {
  const appsDir = path.join(instanceDir, 'data', 'app');
  try {
    return readdirSync(appsDir).some((entry) => entry.startsWith(`${appId}-`));
  } catch {
    return false;
  }
}

function resolveAppDataDir(
  deviceId: string,
  appId: string,
  env: Readonly<Record<string, string | undefined>>,
  hasAppPath: boolean,
  action: 'capture' | 'restore',
): string {
  if (!isValidAppId(appId)) {
    throw invalidState(`invalid mobile app identifier: ${JSON.stringify(appId)}`);
  }
  const euid = process.geteuid?.();
  if (euid === undefined) {
    throw unsupported('apksim session state is not supported on this platform');
  }
  const name = instanceName(deviceId);
  const root = apksimRoot(env);
  const runs = path.join(root, 'run');
  const instanceDir = path.join(runs, name);
  statChecked(root, true, euid, 'apksim root directory');
  statChecked(runs, true, euid, 'apksim run directory');
  statChecked(instanceDir, false, euid, `apksim instance ${deviceId}`);

  const canonicalInstance = realpathSync.native(instanceDir);
  const candidate = path.join(instanceDir, 'data', 'data', appId);
  let candidateStat;
  try {
    candidateStat = lstatSync(candidate);
  } catch {
    const installed = hasInstalledApp(canonicalInstance, appId);
    const suffix = action === 'restore' ? installBeforeRestoreHint(hasAppPath) : '';
    throw invalidState(
      installed
        ? `apksim app data directory for ${appId} is missing on ${deviceId}`
        : `app ${appId} is not installed on ${deviceId}${suffix}`,
    );
  }
  if (candidateStat.isSymbolicLink() || !candidateStat.isDirectory()) {
    throw invalidState(`apksim app data path for ${appId} is not a real directory: ${candidate}`);
  }
  const resolved = realpathSync.native(candidate);
  const expected = path.join(canonicalInstance, 'data', 'data', appId);
  if (resolved !== expected) {
    throw invalidState(`apksim app data directory for ${appId} escapes ${deviceId} through a symbolic link`);
  }
  return resolved;
}

export function createApksimStorageBackend(options: ApksimStorageBackendOptions): StorageBackend {
  const { deviceId, env, hasAppPath, onAppStopped, closeApp, clearAppData } = options;
  return {
    async get({ appId, signal, timeoutMs, onMutate }) {
      resolveAppDataDir(deviceId, appId, env, hasAppPath, 'capture');
      if (signal.aborted) throw cancelled('capture mobile session state');
      onMutate?.();
      await closeApp(appId, { signal, timeoutMs });
      onAppStopped(appId);
      if (signal.aborted) throw cancelled('capture mobile session state');
      const dataDir = resolveAppDataDir(deviceId, appId, env, hasAppPath, 'capture');
      const raw = await packDirectory(dataDir, {
        exclude: APKSIM_DATA_EXCLUDES,
        maxUncompressedBytes: MAX_STATE_UNCOMPRESSED_BYTES,
      });
      const canonical = await canonicalizeAndroidTar(raw);
      return packMobileStateBlob(
        { platform: 'android', appId },
        canonical.length > 0 ? [{ path: 'data.tar', data: canonical }] : [],
      );
    },

    async set(storage: EngineStorageData, { appId, signal, timeoutMs, onMutate }) {
      if (!isValidAppId(appId)) {
        throw invalidState(`invalid mobile app identifier: ${JSON.stringify(appId)}`);
      }
      const parsed = await parseMobileAppState(storage, 'android', appId);
      let validated: Buffer | undefined;
      if (parsed.platform === 'android' && parsed.dataTar.length > 0) {
        const androidValid = await validateAndroidTar(parsed.dataTar);
        validated = await validateTarBuffer(androidValid, {
          extractor: 'node-tar',
          protectedPaths: APKSIM_DATA_PRESERVE,
        });
      }
      resolveAppDataDir(deviceId, appId, env, hasAppPath, 'restore');
      if (signal.aborted) throw cancelled('restore mobile session state');
      onMutate?.();
      await clearAppData(appId, { signal, timeoutMs });
      onAppStopped(appId);
      if (signal.aborted) throw cancelled('restore mobile session state');
      const dataDir = resolveAppDataDir(deviceId, appId, env, hasAppPath, 'restore');
      if (validated !== undefined) {
        await unpackDirectory(dataDir, validated, { preserve: APKSIM_DATA_PRESERVE });
      }
    },

    async clear({ appId, signal, timeoutMs }) {
      if (!isValidAppId(appId)) {
        throw invalidState(`invalid mobile app identifier: ${JSON.stringify(appId)}`);
      }
      if (signal.aborted) throw cancelled('clear mobile session state');
      try {
        await clearAppData(appId, { signal, timeoutMs });
      } catch (error) {
        if (!isAppNotInstalled(error)) throw error;
      }
      onAppStopped(appId);
    },
  };
}
