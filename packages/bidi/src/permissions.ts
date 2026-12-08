/**
 * A bidi target's `app.permissions`: the browser permissions the app's
 * origin holds in every attempt, or `'all'` for every one its browser takes.
 * WebDriver BiDi's `permissions.setPermission` sets one permission for one
 * origin of a user context, so the surface sets them on each user context the
 * attempt opens, for the app's origin. Unlike `@e2e-dev/web`, which can only
 * grant, a state can also be `deny` or `reset` (the browser asks again).
 */

import { ConfigurationError, rejectUnknownKeys, type AppPermissionState, type EngineAppInfo } from '@e2e-dev/core/engine';
import type { Permissions } from 'webdriver-bidi-protocol';
import type { BrowserName } from './install/index.ts';
import type { BidiConnection } from './protocol/connection.ts';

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

/** What each app permission state sets. */
const STATES: Readonly<Record<AppPermissionState, Permissions.PermissionState>> = { grant: 'granted', deny: 'denied', reset: 'prompt' };

/** Refuses, at config load, a permission `browser` cannot set. The harness has checked the map's shape and states already. */
export function validatePermissions(targetName: string, browser: BrowserName, permissions: Readonly<Record<string, AppPermissionState>>): void {
  rejectUnknownKeys(`target "${targetName}" app.permissions on ${browser}`, permissions, BROWSER_PERMISSIONS[browser]);
}

/** The permissions a user context on `browser` holds, by name: each one it takes for `'all'`, else the target's map. */
function permissionStates(browser: BrowserName, app: Pick<EngineAppInfo, 'permissions' | 'allPermissions'>): Readonly<Record<string, AppPermissionState>> {
  if (app.allPermissions === true) return Object.fromEntries(BROWSER_PERMISSIONS[browser].map((name) => [name, 'grant']));
  return app.permissions ?? {};
}

/** Sets the app's permissions on a user context, for the app's origin; without an origin there is nothing to set them on. */
export async function applyPermissions(connection: BidiConnection, userContext: string, browser: BrowserName, app: EngineAppInfo): Promise<void> {
  const { origin } = app;
  if (origin === undefined) return;
  for (const [name, state] of Object.entries(permissionStates(browser, app))) {
    try {
      await connection.send('permissions.setPermission', { descriptor: { name }, state: STATES[state], origin, userContext });
    } catch (cause) {
      throw new ConfigurationError('INVALID_CONFIG', `app.permissions.${name} could not be set on ${browser}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
  }
}
