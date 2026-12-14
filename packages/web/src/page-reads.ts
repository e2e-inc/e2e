/** Web screen URL reads and `screen.waitForURL` polling on the screen's own tab. */

import {
  pollCondition,
  rejectUnknownOptions,
  resolveNavigationUrl,
  TestError,
  timeoutOption,
  toTextPattern,
  waitDeadline,
  type EngineApp,
  type EngineCall,
  type EngineStepFactory,
} from '@e2e-dev/core/engine';
import { urlPattern } from '@e2e-dev/dom';
import type { WebScreen } from './fixtures.ts';
import { patternLabel } from './route-pattern.ts';
import type { PlaywrightSurface } from './surface.ts';

type Options = { timeout?: number } | undefined;

/** One read of a URL wait: whether the condition holds (`undefined` when not evaluable yet), and what was seen. */
interface BrowserSample {
  readonly matches: boolean | undefined;
  readonly observed: string;
}

/**
 * Polls one browser condition until it holds, and fails with the last read a
 * little before the call's own timeout. Every read is bounded by what is left
 * of the poll, so a page that stops answering ends it at its own timeout.
 */
async function poll(call: EngineCall, name: string, label: string, read: (call: EngineCall) => Promise<BrowserSample>): Promise<void> {
  const deadline = waitDeadline(call.timeoutMs);
  // pollCondition calls onTimeout only after a read completed, so a sample is always there.
  let last: BrowserSample | undefined;
  await pollCondition({
    deadline,
    signal: call.signal,
    negated: false,
    evaluate: async () => {
      last = await read({ ...call, timeoutMs: Math.max(1, deadline.remaining()) });
      return last.matches;
    },
    onTimeout: (cause) =>
      new TestError(
        'ASSERTION_FAILED',
        `${name} failed\nexpected: ${label}\nobserved: ${last?.observed ?? 'nothing'}`,
        cause === undefined ? undefined : { cause },
      ),
  });
}

/** Read the named tab's URL. */
export function readUrl(surface: PlaywrightSurface, call: EngineCall): Promise<string> {
  return surface.guard(call, 'url', (operation) => surface.onTab(operation, async ({ page }) => page.url()));
}

/** Resolves an expected `toHaveURL` string against `app.url` (or raises `APP_URL_REQUIRED` for a relative path when none is set). */
export function resolveExpectedUrl(app: EngineApp, expected: string): string {
  const baseHref = app.base?.href;
  if (baseHref !== undefined) {
    try {
      return new URL(expected, baseHref).href;
    } catch {
      return expected;
    }
  }
  if (URL.canParse(expected)) return new URL(expected).href;
  return resolveNavigationUrl(expected, app.base).url;
}

/** Wait for the URL of the named tab to match. */
export function waitForUrlStep(surface: PlaywrightSurface, step: EngineStepFactory, resolveUrl: (url: string) => string): WebScreen['waitForURL'] {
  const name = 'screen.waitForURL';
  return step<[url: string | RegExp, options?: Options], void>(
    { name, label: (pattern) => patternLabel(pattern), verifies: true, timeout: (_url, options) => timeoutOption(options) ?? 'test' },
    async (call, url, options) => {
      rejectUnknownOptions(name, options, ['timeout']);
      // A string is a URL glob (`url-glob.ts`), printed resolved against the base URL when the wait fails.
      const { matches, label } = urlPattern(toTextPattern(url), () => resolveUrl(''));
      await poll(call, name, `URL ${label}`, async (read) => {
        const current = await readUrl(surface, read);
        return { matches: matches(current), observed: `URL ${current}` };
      });
    },
  );
}
