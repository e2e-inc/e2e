/**
 * A bidi target's `app.permissions`: the browser permissions the app's
 * origin holds in every context, or `'all'` for every one its browser takes.
 * WebDriver BiDi's `permissions.setPermission` sets one permission for one
 * origin of a user context, so the surface sets them on each user context the
 * handle opens, for the app's origin. Unlike `@e2e-dev/web`, which can only
 * grant, a state can also be `deny` or `reset` (the browser asks again).
 */

import { ConfigurationError, rejectUnknownKeys, type AppPermissionState, type EngineApp } from '@e2e-dev/core/engine';
import type { Permissions } from 'webdriver-bidi-protocol';
import type { BrowserName } from './install/index.ts';
import { BidiError, type BidiConnection } from './protocol/connection.ts';

/**
 * The permission names each browser takes over WebDriver BiDi: for Chromium,
 * `@e2e-dev/web`'s list without `midi-sysex`, whose `sysex` field the
 * chromium-bidi mapper drops (it would set plain `midi`); for Firefox, the
 * ones Firefox 161 knows.
 */
const BROWSER_PERMISSIONS = {
  chromium: [
    'accelerometer', 'ambient-light-sensor', 'background-sync', 'camera', 'clipboard-read', 'clipboard-write',
    'geolocation', 'gyroscope', 'local-fonts', 'local-network-access', 'magnetometer', 'microphone', 'midi',
    'notifications', 'payment-handler', 'screen-wake-lock', 'storage-access',
  ],
  firefox: ['camera', 'geolocation', 'microphone', 'midi', 'notifications', 'persistent-storage', 'push', 'screen-wake-lock'],
} as const satisfies Record<BrowserName, readonly string[]>;
/** Chromium maps all four sensor names to one underlying `SENSORS` permission, so conflicting states are refused. */
const CHROMIUM_SENSOR_PERMISSIONS = ['accelerometer', 'ambient-light-sensor', 'gyroscope', 'magnetometer'] as const;

/** What each app permission state sets. */
const STATES: Readonly<Record<AppPermissionState, Permissions.PermissionState>> = { grant: 'granted', deny: 'denied', reset: 'prompt' };
/** True for a state `app.permissions` maps a name to. */
function isPermissionState(state: unknown): state is AppPermissionState {
  return state === 'grant' || state === 'deny' || state === 'reset';
}

/**
 * Checks `app.permissions`: `'all'`, or an object of permission name to
 * grant, deny, or reset, an `undefined` entry left out. Refuses a permission
 * `browser` cannot set, and any state other than grant, deny, or reset.
 */
export function validatePermissions(browser: BrowserName, declared: unknown): void {
  const where = 'app.permissions';
  if (declared === undefined || declared === 'all') return;
  if (typeof declared !== 'object' || declared === null || Array.isArray(declared)) {
    throw new ConfigurationError('INVALID_CONFIG', `${where} must be 'all' or an object of permission name to grant, deny, or reset`);
  }
  const permissions = Object.fromEntries(Object.entries(declared).filter(([, state]) => state !== undefined));
  for (const [name, state] of Object.entries(permissions)) {
    if (!isPermissionState(state)) {
      throw new ConfigurationError('INVALID_CONFIG', `${where}.${name} must be grant, deny, or reset, got ${JSON.stringify(state)}`);
    }
  }
  rejectUnknownKeys(`${where} on ${browser}`, permissions, BROWSER_PERMISSIONS[browser]);
  if (browser === 'chromium') {
    const sensors = CHROMIUM_SENSOR_PERMISSIONS.flatMap((name) => {
      const state = permissions[name];
      return state === undefined ? [] : [[name, state] as const];
    });
    if (sensors.length > 1 && new Set(sensors.map(([, state]) => state)).size > 1) {
      const list = sensors.map(([name, state]) => `${name}=${state}`).join(', ');
      throw new ConfigurationError('INVALID_CONFIG', `${where} on chromium: sensor permissions share one browser setting and cannot conflict (${list})`);
    }
  }
}

/** The permissions a user context on `browser` holds, by name: each one it takes for `'all'`, else the target's map. */
function permissionStates(browser: BrowserName, declared: unknown): Readonly<Record<string, AppPermissionState>> {
  if (declared === 'all') return Object.fromEntries(BROWSER_PERMISSIONS[browser].map((name) => [name, 'grant']));
  if (typeof declared !== 'object' || declared === null || Array.isArray(declared)) return {};
  return Object.fromEntries(Object.entries(declared).filter((entry): entry is [string, AppPermissionState] => isPermissionState(entry[1])));
}

/** Whether `cause` is the browser refusing the permission itself, not a lost connection or removed user context. */
function isPermissionRefusal(cause: unknown): cause is BidiError {
  if (!(cause instanceof BidiError)) return false;
  if (/failed to find context with id/i.test(cause.message)) return false;
  if (cause.error === 'invalid argument' || cause.error === 'unsupported operation') return true;
  return cause.error === 'unknown error' && /unknown permission|not supported/i.test(cause.message);
}

/** Sets the app's permissions on a user context, for the app's origin; without an origin there is nothing to set them on. */
export async function applyPermissions(connection: BidiConnection, userContext: string, browser: BrowserName, app: Pick<EngineApp, 'origin' | 'declared'>): Promise<void> {
  const { origin } = app;
  if (origin === undefined) return;
  const declared = app.declared['permissions'];
  const skipUnknown = declared === 'all';
  for (const [name, state] of Object.entries(permissionStates(browser, declared))) {
    try {
      await connection.send('permissions.setPermission', { descriptor: { name }, state: STATES[state], origin, userContext });
    } catch (cause) {
      if (!isPermissionRefusal(cause)) throw cause;
      if (skipUnknown) continue;
      throw new ConfigurationError('INVALID_CONFIG', `app.permissions.${name} could not be set on ${browser}: ${cause.message}`, { cause });
    }
  }
}
