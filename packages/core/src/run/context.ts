/** One isolated client and the screens its app opens. */

import { isRegExp } from 'node:util/types';
import { FIRST_SCREEN } from '../engine/contract.ts';
import { diagnosticCall, type EngineScreen } from '../engine/surface.ts';
import { asEngineError, classifyError, ConfigurationError, TestError, translateEngineError } from '../internal/errors.ts';
import { guardKeyboard } from '../internal/keys.ts';
import { isPlainObject, rejectUnknownOptions } from '../internal/options.ts';
import { testPattern } from '../internal/regexp.ts';
import { cancelledError, isOperationTimeout, NEVER_ABORTS, pollDelay, sleep, withAbort, withScopedBudget } from '../internal/time.ts';
import type { LocatorEngine } from '../locator/engine.ts';
import { createScreen, type ScreenContext } from '../locator/screen.ts';
import type { ActionOptions, Agent, App, Keyboard, Screen, ScreenMatcher, WindowScreen } from '../types.ts';
import type { Context, ContextStorage, WindowScreens } from '../types/context.ts';
import type { AppLifecycle } from './app.ts';
import { inScreenTrigger, screenTriggerTimeout, trackTriggerAction } from './operation-scope.ts';
import { pinnedEngine, screenLifecycle } from './screen-lifecycle.ts';
import { redactOpening } from './redact-opening.ts';

/** What a context is built from. */
export interface ContextParts {
  /** Budget for closing a screen that was never returned to its caller. */
  readonly cleanupTimeout: number;
  /** The target's platform label. */
  readonly platform: string;
  /** The context's own `screen`: the built-in `screen` fixture. */
  readonly screen: OwnScreen;
  /** The context's `app`: the built-in `app` fixture, read on first access. */
  readonly app: () => App;
  /** The screen context whose engine names no screen, which every other screen's is made from. */
  readonly base: ScreenContext;
  /** The app lifecycle over the screen an engine names: each screen's captures and navigation, and the context's storage. */
  readonly lifecycle: (engine: LocatorEngine) => AppLifecycle;
  /** What the engine adds to the context (`EngineExtension.context`): a plain object, as `addMembers` copies own properties only. */
  readonly members?: (() => object) | undefined;
  /** What `context.metadata` reads (`EngineExtension.metadata`), read on each access. */
  readonly metadata?: (() => object | undefined) | undefined;
  /** What the engine gives each screen (`EngineExtension`'s `keyboard` and `screen`). */
  readonly screenExtension?: ScreenExtender | undefined;
}

/** What the engine gives one screen, each hook bound to that screen's steps. */
export interface ScreenExtension {
  /** The screen's `keyboard`, from core's (`EngineExtension.keyboard`). */
  readonly keyboard?: ((core: Keyboard) => Keyboard) | undefined;
  /** What the engine adds to the screen beside core's members (`EngineExtension.screen`). */
  readonly members?: ((screen: Screen) => object) | undefined;
}

/** Binds an engine's extensions to one screen. */
export type ScreenExtender = (context: ScreenContext) => ScreenExtension;

/**
 * A context's own screen, pinned to the first one where the engine addresses
 * screens: a window screen there (`windowed`), a plain one elsewhere.
 */
export type OwnScreen =
  | { readonly windowed: false; readonly screen: Screen }
  | { readonly windowed: true; readonly screen: WindowScreen };

/**
 * Copies an engine's members onto a core object, refusing one that would
 * replace a core member. Own properties only: `members` is a plain object
 * (`EngineExtension`), and what a prototype holds stays behind.
 */
export function addMembers<T extends object>(core: T, members: object, what: string, reserved: readonly PropertyKey[] = []): T {
  if (!isPlainObject(members)) throw new ConfigurationError('INVALID_CONFIG', `the engine's ${what} members must be a plain object`);
  for (const name of Reflect.ownKeys(members)) {
    const descriptor = Object.getOwnPropertyDescriptor(members, name);
    if (descriptor === undefined) continue;
    if (name === 'then') {
      throw new ConfigurationError('INVALID_CONFIG', `the engine's ${what} cannot define "then" because promises would treat it as a thenable`);
    }
    if (name in core || reserved.includes(name)) {
      throw new ConfigurationError('INVALID_CONFIG', `the engine's ${what} member "${String(name)}" would replace the core one of that name; rename it`);
    }
    Object.defineProperty(core, name, descriptor);
  }
  return core;
}

/**
 * The window members of the screen `id` names over `context`, whose engine
 * addresses screens. `id` is an engine id, or `FIRST_SCREEN` for the pinned one.
 */
function windowMembers(context: ScreenContext, id: string): Omit<WindowScreen, keyof Screen> {
  const { engine, steps } = context;
  const { windows } = engine.session;
  const status = async (): Promise<'active' | 'background' | 'closed'> => {
    // A closed screen can still report isClosed() and accept close().
    const { screenId: _screen, ...operation } = engine.operation();
    const { screens, primaryId, activeId } = await windows.list(operation);
    const target = id === FIRST_SCREEN ? primaryId : id;
    if (!screens.some((screen) => screen.id === target)) return 'closed';
    return target === activeId ? 'active' : 'background';
  };
  const read = async (key: 'url' | 'title'): Promise<string> => {
    try {
      return await windows[key](engine.operation());
    } catch (cause) {
      const error = asEngineError(cause);
      if (error?.retryable) throw new TestError('ACTION_FAILED', error.message, { cause });
      throw translateEngineError(cause);
    }
  };
  const { logs, errors } = steps.appLogs.streams({ owner: 'screen', screen: id, steps, session: engine.session });
  return {
    logs,
    errors,
    title: () => steps.unrecorded(() => read('title')),
    ...(windows.hasUrl && { url: () => steps.run('resource', 'screen.url', '', () => read('url')) }),
    isClosed: () => steps.unrecorded(async () => (await status()) === 'closed'),
    isActive: () => steps.unrecorded(async () => (await status()) === 'active'),
    activate: (): Promise<void> => steps.run('screen', 'screen.activate', '', () => windows.focus(id, engine.operation())),
    close: (): Promise<void> =>
      steps.run('screen', 'screen.close', '', async () => {
        // Engines refuse an id that names no open screen, and closing is idempotent everywhere else: a closed screen is already what was asked for.
        if ((await status()) === 'closed') return;
        try {
          await windows.close(id, engine.operation());
        } catch (error) {
          // It closed between the listing and the call, by itself or through a second close().
          if ((await status()) !== 'closed') throw error;
        }
      }),
  };
}

/**
 * The screen bound to `context`, composed once: the queries and
 * input with its keyboard, the lifecycle, `window` (the window members where
 * the engine addresses screens), and last what the engine adds, which may
 * specialize navigation.
 */
function buildScreen<Built extends Screen>(
  context: ScreenContext,
  extender: ScreenExtender | undefined,
  lifecycle: (engine: LocatorEngine) => AppLifecycle,
  window: Omit<Built, keyof Screen>,
): Built {
  const extension = extender?.(context) ?? {};
  const core = createScreen(context);
  const screen = compose<Built>(
    core,
    extension.keyboard === undefined ? {} : { keyboard: guardKeyboard(extension.keyboard(core.keyboard)) },
    screenLifecycle(() => lifecycle(context.engine)),
    window,
  );
  return extension.members === undefined ? screen : addMembers(screen, extension.members(screen), 'screen');
}

/**
 * The own screen of the context over `pinned`, the screen context that names
 * the first screen where the engine addresses screens. What the engine gives
 * a screen is on it either way: a device's one screen has members too.
 */
export function ownScreen(pinned: ScreenContext, extender: ScreenExtender | undefined, lifecycle: (engine: LocatorEngine) => AppLifecycle): OwnScreen {
  if (!pinned.engine.session.windows.addressable) return { windowed: false, screen: buildScreen<Screen>(pinned, extender, lifecycle, {}) };
  return { windowed: true, screen: buildScreen<WindowScreen>(pinned, extender, lifecycle, windowMembers(pinned, FIRST_SCREEN)) };
}

const MATCHED = ['title', 'url'] as const satisfies readonly (keyof ScreenMatcher)[];

function matchesText(text: string | undefined, wanted: string | RegExp | undefined): boolean {
  if (wanted === undefined) return true;
  // A screen with no URL, as a desktop window, matches none.
  if (text === undefined) return false;
  return typeof wanted === 'string' ? text === wanted : testPattern(wanted.source, wanted.flags, text);
}

function matches(screen: EngineScreen, match: ScreenMatcher | undefined): boolean {
  return matchesText(screen.title, match?.title) && matchesText(screen.location, match?.url);
}

function checkMatcher(api: string, match: ScreenMatcher | undefined): void {
  rejectUnknownOptions(api, match, MATCHED);
  for (const name of MATCHED) {
    const wanted = match?.[name];
    // A RegExp of another realm, as a config loaded in its own context makes, is one too.
    if (wanted !== undefined && typeof wanted !== 'string' && !isRegExp(wanted)) {
      throw new TestError('INVALID_ARGUMENT', `${api} takes { title, url }, each a string or a RegExp`);
    }
  }
}

function describeMatcher(match: ScreenMatcher): string {
  return MATCHED.filter((name) => match[name] !== undefined)
    .map((name) => `${name} ${typeof match[name] === 'string' ? JSON.stringify(match[name]) : String(match[name])}`)
    .join(' and ');
}

/**
 * Every member core puts on a `context`, an owner's and the window ones
 * (`newScreen` where the engine opens screens) included: an engine's
 * members are every other name on it.
 */
export const CORE_CONTEXT_MEMBERS: ReadonlySet<string> = new Set<string>([
  'name', 'target', 'platform', 'metadata', 'app', 'agent', 'screen', 'storage', 'dispose', 'screens', 'waitForScreen', 'newScreen',
]);

/** The members a context has only with an owner; an engine's member may take none of their names anywhere. */
const OWNER_MEMBERS = ['agent', 'dispose'] as const satisfies readonly (keyof Context)[];

/** A context without the owner's members: what `e2e mcp` gives the code of a session attached to a held test. */
export type OwnerlessContext = Omit<Context, (typeof OWNER_MEMBERS)[number] | typeof Symbol.asyncDispose>;

/** One object with the properties of each of `parts`, getters kept as getters. */
export function compose<T extends object>(...parts: readonly object[]): T {
  const built = {};
  for (const part of parts) Object.defineProperties(built, Object.getOwnPropertyDescriptors(part));
  return built as T;
}

/** The context's shared members. Storage targets the first screen. */
function baseMembers(parts: ContextParts): Pick<Context, 'platform' | 'metadata' | 'app' | 'screen' | 'storage'> {
  const lifecycle = parts.lifecycle(pinnedEngine(parts.base.engine));
  const storage: ContextStorage = {
    get: lifecycle.readStorage,
    set: lifecycle.writeStorage,
    clear: lifecycle.clear,
  };
  return {
    platform: parts.platform,
    get metadata() {
      return metadataOf(parts);
    },
    get app() {
      return parts.app();
    },
    screen: parts.screen.screen,
    storage,
  };
}

/** A public client owns its operations and releases its own handle on close. */
export function createLaunchedContext(base: OwnerlessContext, agent: () => Agent, dispose: () => Promise<void>): Context {
  const engine = base.storage;
  // No report stands between an engine's storage failure and the program, and its cause can carry the stored data: only a sanitized record crosses out.
  const storage: ContextStorage = {
    get: () => redactOpening(() => engine.get()),
    set: (data) => redactOpening(() => engine.set(data)),
    clear: () => redactOpening(() => engine.clear()),
  };
  return compose<Context>(base, { storage, get agent() { return agent(); }, dispose, [Symbol.asyncDispose]: dispose });
}

/** Builds a context with no owner, over a session another attempt holds: `e2e mcp`'s code on a held test. */
export function createSessionContext(parts: ContextParts): OwnerlessContext {
  return withEngineMembers(compose<OwnerlessContext>(baseMembers(parts), screensMembers(parts)), parts);
}

/** Read when there is no engine metadata, so `context.metadata` is always an object. */
const NO_METADATA: Readonly<Record<string, unknown>> = Object.freeze({});

/** `context.metadata`: what the engine reports (`EngineExtension.metadata`), else an empty object. */
function metadataOf(parts: Pick<ContextParts, 'metadata'>): Readonly<Record<string, unknown>> {
  return (parts.metadata?.() as Readonly<Record<string, unknown>> | undefined) ?? NO_METADATA;
}

/** Adds the engine's own members to `context`, last, so none takes the name of a core one, the window members included. */
function withEngineMembers<Built extends object>(context: Built, parts: ContextParts): Built {
  return parts.members === undefined ? context : addMembers(context, parts.members(), 'context', [...CORE_CONTEXT_MEMBERS, Symbol.asyncDispose]);
}

/** The members a context has where the engine addresses screens: `screens()`, `waitForScreen()`, and `newScreen()` where it opens them; none elsewhere. */
function screensMembers(parts: ContextParts): Partial<WindowScreens<WindowScreen>> & { newScreen?: (url?: string) => Promise<WindowScreen> } {
  if (!parts.screen.windowed) return {};
  const { base } = parts;
  const { engine, steps } = base;
  const { windows } = engine.session;

  // A listing can see a tab before open returns its id, or while it navigates.
  let awaitingId = 0;
  const opening = new Set<string>();
  const identified = new WeakSet<WindowScreen>();

  // One object per screen for the whole attempt, so a test can compare the screens two calls gave.
  const held = new Map<string, WindowScreen>();
  const screenOf = (listed: EngineScreen): WindowScreen => {
    let screen = held.get(listed.id);
    if (screen === undefined) {
      const screenContext: ScreenContext = { ...base, engine: engine.onScreen(listed.id) };
      screen = buildScreen<WindowScreen>(screenContext, parts.screenExtension, parts.lifecycle, windowMembers(screenContext, listed.id));
      held.set(listed.id, screen);
    }
    if (awaitingId === 0 && !opening.has(listed.id)) identified.add(screen);
    return screen;
  };

  /** A screen identified before a pending open cannot belong to it. */
  const available = (id: string) => {
    if (awaitingId === 0) return !opening.has(id);
    const screen = held.get(id);
    return screen !== undefined && identified.has(screen);
  };
  const triggerWaits = new Set<Set<string>>();
  /** A failed tab can appear in a concurrent wait, even when the caller opened it outside the trigger. */
  const excludeFailedTab = (id: string) => {
    for (const excluded of triggerWaits) excluded.add(id);
  };
  const discard = (id: string, timeoutMs = parts.cleanupTimeout) => {
    // A parallel failure can cancel the trigger during the close. Keep the first error.
    return windows.close(id, diagnosticCall({
      screenId: id, signal: NEVER_ABORTS, origin: 'test', timeoutMs,
    })).catch(() => undefined);
  };

  const openScreen = async (url?: string): Promise<WindowScreen> => {
    if (url !== undefined && typeof url !== 'string') throw new TestError('INVALID_ARGUMENT', 'context.newScreen takes the URL to open, as a string, or nothing for a blank screen');
    const trigger = screenTriggerTimeout();
    let abandoned = false;
    let id: string | undefined;
    let opened: WindowScreen | undefined;
    awaitingId++;
    try {
      opened = await steps.run('screen', 'context.newScreen', '', async () => {
        const listed = await windows.open(engine.operation());
        // The engine can finish opening after cancellation rejected the public step.
        if (abandoned) {
          excludeFailedTab(listed.id);
          if (trigger !== undefined) await discard(listed.id);
          throw cancelledError();
        }
        id = listed.id;
        awaitingId--;
        opening.add(id);
        return screenOf(listed);
      });
      if (url !== undefined) await opened.navigate(url);
      identified.add(opened);
      return opened;
    } catch (cause) {
      abandoned = true;
      if (id !== undefined) excludeFailedTab(id);
      if (trigger !== undefined) {
        if (id !== undefined) {
          const timeoutMs = trigger.aborted || engine.signal.aborted ? parts.cleanupTimeout : engine.actionTimeout;
          await discard(id, timeoutMs);
        }
      } else if (opened !== undefined) {
        await opened.close().catch(() => undefined);
      }
      throw cause;
    } finally {
      if (id === undefined) awaitingId--;
      else opening.delete(id);
    }
  };

  return {
    screens: (match?: ScreenMatcher) => steps.unrecorded(async () => {
      checkMatcher('context.screens', match);
      return (await windows.list(engine.operation())).screens.filter((each) => matches(each, match)).map(screenOf);
    }),
    waitForScreen(what: (() => Promise<void>) | ScreenMatcher, options?: ActionOptions): Promise<WindowScreen> {
      const match = typeof what === 'function' ? undefined : what;
      if (typeof what !== 'function') {
        if (match === undefined || match === null || typeof match !== 'object') {
          throw new TestError('INVALID_ARGUMENT', 'context.waitForScreen() takes the function that opens the screen, or { title, url } for one the app opens on its own');
        }
        checkMatcher('context.waitForScreen', match);
        if (MATCHED.every((name) => match[name] === undefined)) throw new TestError('INVALID_ARGUMENT', 'context.waitForScreen() takes a title or a url to wait for');
      }
      rejectUnknownOptions('context.waitForScreen', options, ['timeout']);
      const excluded = new Set<string>();
      const wait = async (): Promise<WindowScreen> => {
        const deadline = engine.deadline(options?.timeout);
        let last: readonly EngineScreen[] = [];
        const timedOut = (cause?: unknown) => new TestError(
          'ACTION_FAILED',
          match === undefined
            ? 'context.waitForScreen: no new screen was open in time; the trigger must open a tab or a window, and one that closes itself right after it opens is missed'
            : `context.waitForScreen: no screen with ${describeMatcher(match)} was open in time; open: ${last.map((each) => JSON.stringify(each.title)).join(', ') || 'none'}`,
          cause === undefined ? {} : { cause },
        );
        // An engine timer can fire a millisecond before the deadline. Earlier timeouts belong to the engine.
        const listingTimedOut = (error: unknown) => isOperationTimeout(error) && deadline.remaining() <= 1;
        let wanted: (each: EngineScreen) => boolean;
        if (typeof what === 'function') {
          const initialTimeout = (cause?: unknown) =>
            new TestError('ACTION_FAILED', 'context.waitForScreen: the initial screen listing timed out before the trigger ran', cause === undefined ? {} : { cause });
          const initial = await windows.list(engine.operationWithin(deadline)).catch((error: unknown) => {
            if (listingTimedOut(error) || (deadline.expired() && asEngineError(error)?.retryable === true)) throw initialTimeout(error);
            throw error;
          });
          for (const each of initial.screens) excluded.add(each.id);
          if (deadline.expired()) throw initialTimeout();
          // The trigger can outlive the wait. Release the abort listener even if it never settles.
          const expired = new AbortController();
          // A blocking trigger can settle past the deadline before the timer gets a turn.
          const triggerTimeout = (cause?: unknown) => {
            // Equal deadlines can still belong to a paused clock. Only an actual
            // phase timeout keeps the last poll sample from a running trigger.
            if (steps.timeOutIfDue()) return cancelledError(cause);
            expired.abort();
            // A blocked trigger can report an engine failure before the timer gets a turn.
            if (cause instanceof Error && classifyError(cause).category === 'infrastructure') return cause;
            return new TestError('ACTION_FAILED', 'context.waitForScreen: the trigger did not finish in time; give the action a shorter timeout to see its own error first', cause === undefined ? {} : { cause });
          };
          await withScopedBudget(deadline.remaining(), engine.signal, triggerTimeout, async (signal) => {
            // Other microtasks can spend the remaining time before this one runs.
            if (!signal.aborted && deadline.expired()) throw triggerTimeout();
            try {
              await withAbort(() => inScreenTrigger(expired.signal, what), signal, cancelledError);
            } catch (cause) {
              if (!signal.aborted && deadline.expired()) throw triggerTimeout(cause);
              throw cause;
            }
          });
          if (deadline.expired()) throw triggerTimeout();
          wanted = (each) => !excluded.has(each.id) && available(each.id);
        } else {
          wanted = (each) => matches(each, what);
        }
        const startedMs = Date.now();
        let cut: unknown;
        while (!deadline.expired()) {
          cut = undefined;
          const listed = await windows.list(engine.operationWithin(deadline)).catch((error: unknown) => {
            if (asEngineError(error)?.retryable !== true) {
              if (listingTimedOut(error)) throw timedOut(error);
              throw error;
            }
            // A retryable listing failure is the cause if the wait runs out of time.
            cut = error;
            return undefined;
          });
          const now = Date.now();
          // An out-of-time listing can have blank titles. Keep the last completed listing for the error.
          if (deadline.expired(now)) break;
          last = listed?.screens ?? last;
          const found = listed?.screens.find(wanted);
          if (found !== undefined) return screenOf(found);
          await sleep(pollDelay(now - startedMs, deadline.remaining(now)), engine.signal);
        }
        throw timedOut(cut);
      };
      return steps.run('screen', 'context.waitForScreen', '', () => {
        if (typeof what !== 'function') return wait();
        // A different trigger can discard a tab while this wait is already polling.
        triggerWaits.add(excluded);
        // A rejection handler on the public step would hide a missing await from the runner.
        return wait().finally(() => { triggerWaits.delete(excluded); });
      });
    },
    // Include the close after cancellation in the command's cleanup.
    ...(windows.opens && { newScreen: (url?: string) => trackTriggerAction(openScreen(url)) }),
  };
}
