/**
 * The options that set up every page of an attempt, checked at config load
 * with the rules and messages of `@e2e-dev/web`'s same-named options
 * (`packages/web/src/engine.ts`).
 */

import type { BidiInitScript } from './init-scripts.ts';
import { validateInitScripts } from './init-scripts.ts';

/** The page options as `bidi()` takes them. */
export interface PageOptions {
  /**
   * Scripts every document runs before the page's own, in every tab and
   * frame: JavaScript source, a `{ path }` relative to the project root, or a
   * function, which cannot close over test variables.
   */
  readonly initScripts?: readonly BidiInitScript[] | undefined;
}

/** The page options once checked: only those given. */
export interface ResolvedPageOptions {
  readonly initScripts?: readonly BidiInitScript[];
}

/** The keys `PageOptions` takes, for the unknown-key check. */
export const PAGE_OPTION_KEYS = Object.keys({
  initScripts: true,
} satisfies Record<keyof PageOptions, true>);

/** Checks the page options, keeping only those given. */
export function resolvePageOptions(options: PageOptions): ResolvedPageOptions {
  const { initScripts } = options;
  if (initScripts !== undefined) validateInitScripts(initScripts);
  return initScripts === undefined ? {} : { initScripts: [...initScripts] };
}
