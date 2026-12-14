import type { ActionOptions, ScreenMatcher, WindowScreen } from '@e2e-dev/core/lib/types';
import type { Client } from '@e2e-dev/core/lib/run/client';
import { ConfigurationError, TestError } from '@e2e-dev/core/lib/internal/errors';
import { compose } from '@e2e-dev/core/lib/run/context';
import { lazily } from '@e2e-dev/core/lib/run/screen-lifecycle';
import type { TestContext } from '../types/context.ts';

export type ContextOwner =
  | { readonly kind: 'test'; readonly contexts: ContextMaker }
  | { readonly kind: 'made'; readonly contexts: ContextMaker; readonly name: string; close(): Promise<void> }
  | { readonly kind: 'none' };

interface ContextMaker {
  create(options?: unknown): Promise<TestContext>;
}

/** Validate the selected model only when a test acquires its agent. */
export function testAgent(client: Client) {
  return lazily(() => {
    client.agentRuntime.select(undefined);
    return client.agent;
  });
}

/** The test owns the primary client and tracks any others it opens. */
export function testContext(client: Client, target: string, owner: ContextOwner, agent = testAgent(client)): TestContext {
  return compose<TestContext>(client.context, {
    name: owner.kind === 'made' ? owner.name : 'default',
    target,
    get agent() { return agent(); },
    create: (options?: unknown) =>
      owner.kind === 'none'
        ? Promise.reject(new ConfigurationError('UNSUPPORTED_CAPABILITY', 'context.create() makes a context of a test that `e2e run` runs, which closes it with the test: nothing here would own one'))
        : owner.contexts.create(options),
    close: () =>
      owner.kind === 'made'
        ? owner.close()
        : Promise.reject(new TestError('INVALID_ARGUMENT', "context.close() closes a context that context.create() made: the test's own context closes with the test. To close the app while keeping the context, call app.close()")),
    [Symbol.asyncDispose]: () => (owner.kind === 'made' ? owner.close() : Promise.resolve()),
  });
}

/** The fixtures the test's own context holds under the same names: an override of one from `test.extend()` is what the context holds too. */
export const HELD_FIXTURES = ['app', 'screen', 'agent'] as const satisfies readonly (keyof TestContext)[];

/** The values `test.extend()` overrides handed over for some of the fixtures a context holds, by name. */
export type HeldOverrides = Partial<Record<(typeof HELD_FIXTURES)[number], unknown>>;

/**
 * The test's own `context` holding `overrides` in place of the built-in
 * `app`, `screen`, and `agent`, so that `context.screen === screen` for code that
 * names both. Where the engine lists screens, an overridden `screen` is also
 * the first one `screens()` and `waitForScreen()` resolve with. Every other
 * member is the built-in context's own, so a context `create()` makes keeps
 * the fixtures of its own session.
 */
export function withHeldOverrides<Built extends object>(context: Built, overrides: HeldOverrides): Built {
  const view = compose<Built>(context, overrides);
  if (!Object.hasOwn(overrides, 'screen')) return view;
  const { screen: first, screens, waitForScreen } = context as Partial<{
    readonly screen: WindowScreen;
    screens(match?: ScreenMatcher): Promise<readonly WindowScreen[]>;
    waitForScreen(what: (() => Promise<void>) | ScreenMatcher, options?: ActionOptions): Promise<WindowScreen>;
  }>;
  const swap = (screen: WindowScreen): WindowScreen => (screen === first ? (overrides.screen as WindowScreen) : screen);
  if (screens !== undefined) {
    const listed = async (match?: ScreenMatcher): Promise<readonly WindowScreen[]> => (await screens(match)).map(swap);
    Object.defineProperty(view, 'screens', { enumerable: true, value: listed });
  }
  if (waitForScreen !== undefined) {
    // Not async: a call with wrong arguments throws as the built-in one does, before any promise.
    const waited = (what: (() => Promise<void>) | ScreenMatcher, options?: ActionOptions): Promise<WindowScreen> => waitForScreen(what, options).then(swap);
    Object.defineProperty(view, 'waitForScreen', { enumerable: true, value: waited });
  }
  return view;
}
