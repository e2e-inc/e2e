/**
 * The experimental WebDriver BiDi engine for e2e: a browser driven through
 * the W3C WebDriver BiDi protocol, built with the public `defineEngine`,
 * validated by the same rules and graded by the same capabilities as any
 * other engine. Firefox speaks BiDi itself; Chromium speaks it through the
 * chromium-bidi mapper, which this package runs in a child process over
 * the browser's DevTools endpoint. Core imports nothing from here, and this
 * package imports nothing from another engine and no automation library.
 * It contributes the `browser` fixture the way `@e2e-dev/web` does, a subset
 * of it with the same names.
 */

import { createRequire } from 'node:module';
import {
  ConfigurationError,
  defineEngine,
  isSecret,
  LOCATOR_ACTION_KINDS,
  POINTER_ACTION_KINDS,
  type EngineAppCheckInfo,
  type EngineAppDeclaration,
  type EngineHandle,
} from '@e2e-dev/core/engine';
import { createBrowserFixture } from './browser.ts';
import type { BidiFixtures } from './fixtures.ts';
import { resolveOptions, type BidiOptions, type ResolvedBidiOptions } from './options.ts';
import { createScreenMembers } from './page-members.ts';
import { providerVideo } from './provider-video.ts';
import { registerSurface } from './live-surface.ts';
import type { RemoteBrowsers } from './remote.ts';
import { validatePermissions } from './permissions.ts';
import { BidiSurface } from './surface.ts';

/**
 * The handle `bidi()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface BidiEngine extends EngineHandle<BidiFixtures, 'web', 'attempt'> {}

/** App fields that describe an installed native app, which a browser target cannot open. */
const NATIVE_APP_KEYS = ['bundleId', 'appPath', 'launchArguments'] as const;

/**
 * Creates one WebDriver BiDi engine: one browser per worker, launched from a
 * pinned build the engine downloads (or `executablePath`), and one user
 * context per attempt, so every test starts with no cookies, storage, or
 * tabs of another. Experimental: the `browser` fixture covers navigation,
 * reads, `evaluate`, the keyboard and mouse, cookies, the viewport, dialogs,
 * tabs, downloads, routes, and the clock, and the engine records video.
 */
export function bidi(options: BidiOptions = {}): BidiEngine {
  const resolved = resolveOptions(options);
  const surface = new BidiSurface(resolved);
  // A browser per attempt runs the attempt in its default user context, which nothing replaces.
  const ownBrowser = surface.remote?.perAttempt === true ? surface.remote : undefined;
  const video = providerVideo(surface);
  const handle = defineEngine<BidiFixtures, 'web', 'attempt'>({
    name: 'bidi',
    version: ownVersion(),
    spiVersion: 1,
    platform: 'web',
    // The engine launches its browser on the runner's machine, so a file app is read from the disk the harness checks navigations against.
    fileApps: true,
    prepare: (info) => surface.prepare(info),
    finish: (info) => surface.finish(info),
    doctor: (info) => surface.doctor(info),
    init: (info) => surface.init(info),
    startAttempt: (context) => surface.startAttempt(context),
    settleAttempt: (context) => surface.settleAttempt(context),
    endAttempt: async (context) => {
      // Before the surface's end, which releases a browser leased for the attempt.
      await video.endAttempt?.(context);
      await surface.endAttempt(context);
    },
    dispose: (context) => surface.dispose(context),
    observe: (operation, observeOptions) => surface.observe(operation, observeOptions),
    locate: (expression, operation) => surface.locate(expression, operation),
    readStyle: (ref, properties, operation) => surface.readStyle(ref, properties, operation),
    viewportIntersection: (ref, operation) => surface.viewportIntersection(ref, operation),
    perform: (ref, action, operation) => surface.perform(ref, action, operation),
    actions: [...LOCATOR_ACTION_KINDS, 'blur', 'setInputFilePayloads', 'multiTap', 'scrollTo'],
    tapModifiers: true,
    // Both browsers paint the whole page past the viewport, and the masks with it.
    fullPageScreenshots: true,
    performAt: (point, action, operation) => surface.performAt(point, action, operation),
    pointerActions: POINTER_ACTION_KINDS,
    keyboard: {
      type: (text, keyboardOptions, operation) => surface.typeText(text, keyboardOptions, operation),
      press: (key, operation) => surface.pressKey(key, operation),
    },
    // `app.permissions: 'all'` sets every name the browser takes; see permissions.ts.
    grantsAllPermissions: true,
    validateApp: (app, info) => validateApp(app, info, options, resolved),
    // A basic-auth password from `secrets.get()` resolves through the attempt, which redacts it.
    ...(isSecret(resolved.basicAuth?.password) ? { secrets: [resolved.basicAuth.password] } : {}),
    session: {
      open: (url, operation) => surface.open(url, operation),
      back: (operation) => surface.back(operation),
      resize: (size, operation) => surface.resize(size, operation),
      switchTab: (index, operation) => surface.switchTab(index, operation),
      closeTab: (index, operation) => surface.closeTab(index, operation),
      restart: (operation) => surface.restart(operation),
      reset: ownBrowser === undefined ? (operation) => surface.reset(operation) : () => Promise.reject(clearStateLimit(ownBrowser)),
    },
    ...(ownBrowser === undefined
      ? {
          state: {
            capture: (operation) => surface.captureState(operation),
            restore: (state, operation) => surface.restoreState(state, operation),
          },
        }
      : {}),
    artifacts: {
      screenshot: (label, operation, screenshotOptions) => surface.screenshot(label, operation, screenshotOptions),
      startVideo: (operation) => surface.startVideo(operation),
      stopVideo: (operation) => surface.stopVideo(operation),
      // A provider that records its browsers records the attempt in place of the engine.
      ...(video.startVideo === undefined || video.stopVideo === undefined ? {} : { startVideo: video.startVideo, stopVideo: video.stopVideo }),
    },
    screens: {
      list: (operation) => surface.listScreens(operation),
      activate: (id, operation) => surface.activateScreen(id, operation),
      close: (id, operation) => surface.closeScreen(id, operation),
      open: (operation) => surface.openScreen(operation),
    },
    fixtures: {
      browser: (context) => createBrowserFixture(surface, context),
    },
    members: {
      screen: (context) => createScreenMembers(surface, context),
    },
    sibling: () => bidi(options),
  });
  registerSurface(handle, surface);
  return handle;
}

/**
 * Why `app.clearState()` is refused on a browser per attempt: it replaces
 * the attempt's user context, and the attempt runs in the browser's default
 * one, which stays. Every attempt starts on a fresh browser already, and a
 * provider's `worker` scope has the reset.
 */
function clearStateLimit(remote: RemoteBrowsers): ConfigurationError {
  const mode = remote.leased ? `${remote.label} with scope "attempt"` : 'connect.reconnectEndpoint';
  const remedy = remote.leased ? '; every attempt already starts on a fresh browser, and scope "worker" can clear one mid-test' : '';
  return new ConfigurationError('UNSUPPORTED_CAPABILITY', `app.clearState() is unavailable with ${mode}: it replaces the user context, and the attempt runs in the browser's default one${remedy}`);
}

/** A bidi target opens its app at `app.url`, over http(s) or from a `file:` URL: it has no installed app, and its permissions are ones its browser takes. */
function validateApp(app: EngineAppDeclaration, { targetName, fileApp }: EngineAppCheckInfo, options: BidiOptions, resolved: ResolvedBidiOptions): void {
  for (const key of NATIVE_APP_KEYS) {
    if (app[key] !== undefined) throw new ConfigurationError('INVALID_CONFIG', `target "${targetName}" declares app.${key}, which describes an installed device app; a bidi() target opens app.url`);
  }
  if (app.url === undefined) throw new ConfigurationError('INVALID_CONFIG', `target "${targetName}" needs app.url: bidi() opens the app at a URL, such as app: { url: 'http://localhost:3000' }`);
  if (fileApp === true) validateFileApp(targetName, options, app);
  if (app.permissions !== undefined) validatePermissions(targetName, resolved.browser, app.permissions);
}

/**
 * A file app is read by the browser off the disk of the machine it runs on,
 * and the harness checks every file navigation against its own disk, so the
 * browser has to be one this engine launches here: a provider's runs
 * elsewhere, and `connect` attaches to one that may. A file has no origin
 * either, and `headers`, `basicAuth`, and `app.permissions` always go to the
 * app's.
 */
function validateFileApp(targetName: string, options: BidiOptions, app: EngineAppDeclaration): void {
  const where = `target "${targetName}" opens a file app.url`;
  if (typeof options.browser === 'object' && options.browser !== null) {
    throw new ConfigurationError('INVALID_CONFIG', `${where}, which browser provider "${options.browser.name}" cannot read: its browsers run on another machine; serve the app over http(s), or launch the browser locally`);
  }
  if (options.connect !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', `${where}, and bidi({ connect }) attaches to a browser that may run on another machine, with another disk; serve the app over http(s), or let the engine launch the browser`);
  }
  const credential = options.headers !== undefined ? 'headers' : options.basicAuth !== undefined ? 'basicAuth' : undefined;
  if (credential !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', `${where}, and bidi({ ${credential} }) always goes to the app's origin, which a file does not have; remove the option, or serve the app over http(s)`);
  }
  if (app.permissions !== undefined || app.allPermissions === true) {
    throw new ConfigurationError('INVALID_CONFIG', `${where}, and bidi() sets app.permissions for the app's origin, which a file does not have; remove app.permissions, or serve the app over http(s)`);
  }
}

/** This package's published version, read through require resolution. */
function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
