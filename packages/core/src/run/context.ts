/**
 * The `context` fixture: one isolated client of the app, holding its `app`,
 * `screen`, and `agent`, and on an engine that addresses screens, every other
 * screen the app opened.
 */

import { FIRST_SCREEN } from '../engine/contract.ts';
import type { EngineScreen } from '../engine/surface.ts';
import { ConfigurationError, TestError } from '../internal/errors.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import { POLL_INTERVAL_MS, sleep } from '../internal/time.ts';
import { createScreen, type ScreenContext } from '../locator/screen.ts';
import type { ActionOptions, Agent, App, Context, ContextOptions, Screen, ScreenMatcher, WindowContext, WindowScreen } from '../types.ts';

/** What makes the contexts of one test beside its own, for `context.create()`. */
export interface ContextMaker {
  create(options: ContextOptions): Promise<Context>;
}

/** What a context is built from. */
export interface ContextParts {
  readonly name: string;
  readonly target: string;
  /**
   * What a context has where something owns its agent and its end: a test,
   * a hook, an `e2e mcp` or `openHost` session. Absent on a session a
   * `launch()` host opens: an agent there is `agent()` of
   * `@e2e-dev/core/agent`, another context is another `host.newSession()`,
   * and the session's own `close()` ends it.
   */
  readonly owner?: {
    /** `context.create()`: makes a sibling of the test's own context, whichever context it is called on. */
    readonly create: (options: ContextOptions) => Promise<Context>;
    /** `context.close()`. */
    readonly close: () => Promise<void>;
    /** Read on first use: acquiring an agent checks its model, which a test that never names one must not pay for. */
    readonly agent: () => Agent;
  } | undefined;
  readonly app: App;
  /** The context's own `screen`: the built-in `screen` fixture. */
  readonly screen: OwnScreen;
  /** The screen context whose engine names no screen, which every other screen's is made from. */
  readonly base: ScreenContext;
  /** What the engine adds to the context (`Engine.members.context`), already declared: a plain object, as `addMembers` copies own properties only. */
  readonly members?: (() => object) | undefined;
  /** What the engine adds to a screen (`Engine.members.screen`), declared over that screen's context. */
  readonly screenMembers?: ((context: ScreenContext) => object) | undefined;
}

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
 * (`Engine.members`), and what a prototype holds stays behind.
 */
function addMembers<T extends object>(core: T, members: object, what: string, reserved: readonly string[] = []): T {
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(members))) {
    if (name in core || reserved.includes(name)) {
      throw new ConfigurationError('INVALID_CONFIG', `the engine's ${what} member "${name}" would replace the core one of that name; rename it`);
    }
    Object.defineProperty(core, name, descriptor);
  }
  return core;
}

/**
 * A screen with the window members, over a screen context whose engine names
 * it. `id` is an engine id, or `FIRST_SCREEN` for the pinned one.
 */
function asWindowScreen(screen: Screen, context: ScreenContext, id: string): WindowScreen {
  const { engine, steps } = context;
  const { windows } = engine.session;
  const find = async (): Promise<EngineScreen | undefined> =>
    (await windows.list(engine.operation())).find((each) => (id === FIRST_SCREEN ? each.first : each.id === id));
  return Object.assign(screen, {
    async title(): Promise<string> {
      const found = await find();
      if (found === undefined) throw new TestError('ACTION_FAILED', 'the screen has closed; context.screens() lists the open ones');
      return found.title;
    },
    isClosed: async (): Promise<boolean> => (await find()) === undefined,
    activate: (): Promise<void> => steps.run('screen', 'screen.activate', '', () => windows.activate(id, engine.operation())),
    close: (): Promise<void> =>
      steps.run('screen', 'screen.close', '', async () => {
        // Engines refuse an id that names no open screen, and closing is idempotent everywhere else: a closed screen is already what was asked for.
        if ((await find()) !== undefined) await windows.close(id, engine.operation());
      }),
  });
}

/** The window screen `id` names over `context`, with what the engine adds to a screen. */
function windowScreen(context: ScreenContext, id: string, members: ((context: ScreenContext) => object) | undefined): WindowScreen {
  const built = asWindowScreen(createScreen(context), context, id);
  return members === undefined ? built : addMembers(built, members(context), 'screen');
}

/** The own screen of the context over `pinned`, the screen context that names the first screen where the engine addresses screens. */
export function ownScreen(pinned: ScreenContext, members: ((context: ScreenContext) => object) | undefined): OwnScreen {
  return pinned.engine.session.windows.addressable
    ? { windowed: true, screen: windowScreen(pinned, FIRST_SCREEN, members) }
    : { windowed: false, screen: createScreen(pinned) };
}

function matches(screen: EngineScreen, match: ScreenMatcher | undefined): boolean {
  if (match?.title === undefined) return true;
  return typeof match.title === 'string' ? screen.title === match.title : match.title.test(screen.title);
}

function checkMatcher(api: string, match: ScreenMatcher | undefined): void {
  rejectUnknownOptions(api, match, ['title']);
  const title = match?.title;
  if (title !== undefined && typeof title !== 'string' && !(title instanceof RegExp)) {
    throw new TestError('INVALID_ARGUMENT', `${api} takes { title }, a string or a RegExp`);
  }
}

/** The members a context has only with an owner (`ContextParts.owner`); an engine's member may take none of their names anywhere. */
export const OWNER_MEMBERS = ['agent', 'create', 'close'] as const satisfies readonly (keyof Context)[];

/** A context without the members of `ContextParts.owner`: what a session a `launch()` host opens holds. */
export type OwnerlessContext<Of extends object = Context> = Omit<Of, (typeof OWNER_MEMBERS)[number]>;

/**
 * Builds the `context` fixture of one attempt. Typed as a test's, the one
 * fixture it is: without an owner it is an `OwnerlessContext`, which
 * `launch()` types its session's as.
 */
export function createContext(parts: ContextParts): Context {
  const { base, owner } = parts;
  const { engine, steps } = base;
  const { windows } = engine.session;
  const ownerless: OwnerlessContext = { name: parts.name, target: parts.target, app: parts.app, screen: parts.screen.screen };
  const owned: Pick<Context, (typeof OWNER_MEMBERS)[number]> | undefined = owner && {
    get agent() {
      return owner.agent();
    },
    create: (options) => owner.create(options),
    close: () => owner.close(),
  };
  const context = Object.defineProperties(ownerless, owned === undefined ? {} : Object.getOwnPropertyDescriptors(owned)) as Context;
  // Last, so an engine member cannot take the name of any core one, the window members included.
  const withOwn = <T extends Context>(built: T): T => (parts.members === undefined ? built : addMembers(built, parts.members(), 'context', OWNER_MEMBERS));
  if (!parts.screen.windowed) return withOwn(context);

  // The `screen` fixture is already a window screen: a test reads its members without naming `context`.
  const first = parts.screen.screen;
  // One object per screen for the whole attempt, so a test can compare the screens two calls gave.
  const held = new Map<string, WindowScreen>();
  const screenOf = (listed: EngineScreen): WindowScreen => {
    if (listed.first) return first;
    let screen = held.get(listed.id);
    if (screen === undefined) {
      const screenContext: ScreenContext = { ...base, engine: engine.onScreen(listed.id) };
      screen = windowScreen(screenContext, listed.id, parts.screenMembers);
      held.set(listed.id, screen);
    }
    return screen;
  };

  const windowed: WindowContext = Object.assign(context, {
    screen: first,
    async screens(match?: ScreenMatcher): Promise<readonly WindowScreen[]> {
      checkMatcher('context.screens', match);
      return (await windows.list(engine.operation())).filter((each) => matches(each, match)).map(screenOf);
    },
    waitForScreen(trigger: () => Promise<void>, options?: ActionOptions): Promise<WindowScreen> {
      if (typeof trigger !== 'function') throw new TestError('INVALID_ARGUMENT', 'context.waitForScreen() takes the function that opens the screen');
      rejectUnknownOptions('context.waitForScreen', options, ['timeout']);
      return steps.run('screen', 'context.waitForScreen', '', async () => {
        const deadline = engine.deadline(options?.timeout);
        const before = new Set((await windows.list(engine.operationWithin(deadline))).map((each) => each.id));
        await trigger();
        for (;;) {
          // On its own timeout: the read that finds the deadline passed must still finish, to say so as this call.
          const opened = (await windows.list(engine.operation())).find((each) => !before.has(each.id));
          if (opened !== undefined) return screenOf(opened);
          if (deadline.remaining() <= 0) {
            throw new TestError('ACTION_FAILED', 'context.waitForScreen: no screen opened in time; the trigger must open a tab or a window');
          }
          await sleep(Math.min(POLL_INTERVAL_MS, deadline.remaining()), engine.signal);
        }
      });
    },
    ...(windows.opens
      ? {
          newScreen: (): Promise<WindowScreen> =>
            steps.run('screen', 'context.newScreen', '', async () => screenOf(await windows.open(engine.operation()))),
        }
      : {}),
  });
  return withOwn(windowed);
}
