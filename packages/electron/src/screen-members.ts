/**
 * What this engine adds to each `screen` of a `context`: the window's own
 * URL, a CSS locator in it, and code run in its page. The harness makes one
 * per screen, over a context whose operations name that window, and copies
 * these onto the core screen.
 */

import { ConfigurationError, isSecret, TestError, type EngineFixtureContext, type FixtureOperation, type Locator } from '@e2e-dev/core/engine';
import type { ElectronScreen } from './fixtures.ts';
import type { ElectronSurface } from './surface.ts';
import type { AppWindow } from './windows.ts';

/** What `ElectronScreen` has beside the core screen. */
export type ElectronScreenMembers = Pick<ElectronScreen, 'url' | 'locator' | 'evaluate'>;

export function createScreenMembers(surface: ElectronSurface, context: EngineFixtureContext): ElectronScreenMembers {
  // Read per call: the first window is another one after a relaunch.
  const window = (): AppWindow => surface.windowOf(context.operation());
  const resource: FixtureOperation = { kind: 'resource' };
  return context.fixture<ElectronScreenMembers>('screen', {
    url: async () => window().page.url(),
    locator: (selector) => selectorLocator(context, selector, 'screen.locator()'),
    async evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R> {
      if (holdsSecret(arg)) throw new ConfigurationError('POLICY_DENIED', 'screen.evaluate cannot take a secret as its argument: fill it into a field with locator.fill');
      return await surface.evaluateInWindow(window(), fn, arg as A, context.operation(), 'screen.evaluate');
    },
  }, { url: resource, evaluate: resource });
}

/** A locator for a CSS selector, in the window the context's operations go to. */
export function selectorLocator(context: EngineFixtureContext, selector: string, api: string): Locator {
  if (typeof selector !== 'string' || selector.trim() === '') throw new TestError('INVALID_ARGUMENT', `${api} takes a CSS selector string`);
  return context.locator({ kind: 'selector', selector });
}

/** Whether a value is a secret handle or holds one in an array or a plain object, at any depth. */
export function holdsSecret(value: unknown, seen = new Set<unknown>()): boolean {
  if (isSecret(value)) return true;
  if (typeof value !== 'object' || value === null || seen.has(value)) return false;
  seen.add(value);
  return (Array.isArray(value) ? value : Object.values(value)).some((item) => holdsSecret(item, seen));
}
