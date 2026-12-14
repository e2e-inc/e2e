/** Runner-owned polling assertions on web-backed screens: `toHaveURL`, `toHaveTitle`, and `toHaveClass`. */

import { SampleHistory } from '@e2e-dev/core/lib/expect/samples';
import { asEngineError, ConfigurationError, TestError, translateEngineError } from '@e2e-dev/core/lib/internal/errors';
import { rejectUnknownOptions } from '@e2e-dev/core/lib/internal/options';
import { describePattern, matchesText, toTextPattern } from '@e2e-dev/core/lib/internal/text';
import { checkStepTimeout, pollReads, type Deadline, type ReadWindow } from '@e2e-dev/core/lib/internal/time';
import { urlMatches } from '@e2e-dev/core/lib/internal/urls';
import { attributeOf, denySecureRead, type LocatorEngine } from '@e2e-dev/core/lib/locator/engine';
import { describeExpression } from '@e2e-dev/core/lib/locator/expression';
import { ownedLocator, type ScreenContext } from '@e2e-dev/core/lib/locator/screen';
import type { Locator, TextMatch } from '@e2e-dev/core/lib/types';
import type { BrowserScreenExpectation, ScreenScreenshotOptions } from '../types/expect.ts';
import { labelAmbiguous, withMessage } from './heading.ts';
import { expectScreenshot } from './screenshot.ts';

/** One read of a screen assertion poll: whether the positive condition holds (`undefined` while unevaluable), and what was seen. */
interface ScreenSample {
  readonly matches: boolean | undefined;
  readonly observed: string;
}

/** Each matcher runs as one assertion step on one deadline. */
export function createBrowserScreenExpectation(
  context: ScreenContext,
  message: string | undefined,
  negated = false,
): BrowserScreenExpectation {
  const { engine, steps } = context;
  const prefix = `expect.${negated ? 'not.' : ''}`;

  return {
    get not() {
      return createBrowserScreenExpectation(context, message, !negated);
    },
    toHaveScreenshot: (nameOrOptions?: string | ScreenScreenshotOptions, options?: ScreenScreenshotOptions) =>
      expectScreenshot(context, undefined, negated, message, nameOrOptions, options),
    async toHaveURL(expected: string | RegExp, options?: { readonly ignoreCase?: boolean; readonly timeout?: number }): Promise<void> {
      const api = `${prefix}toHaveURL`;
      rejectUnknownOptions(api, options, ['ignoreCase', 'timeout']);
      const ignoreCase = options?.ignoreCase;
      if (ignoreCase !== undefined && typeof ignoreCase !== 'boolean') {
        throw new TestError('INVALID_ARGUMENT', `${api} option ignoreCase must be a boolean`);
      }
      checkStepTimeout(options?.timeout, api);
      const label = expectedUrlLabel(context, api, expected, ignoreCase);
      await steps.run('assertion', api, String(expected), async () => {
        const deadline = engine.deadline(options?.timeout ?? engine.assertionTimeout);
        await pollScreen(engine, api, negated, message, `URL ${label}`, deadline, async (reads, signal) => {
          const url = await reads.read((timeoutMs) => engine.session.windows.url({ ...engine.readOperation(timeoutMs), signal }));
          return { matches: urlMatches(url, expected, context.appBase, ignoreCase), observed: `URL ${url}` };
        });
      }, { verifies: true });
    },
    async toHaveTitle(expected: TextMatch, options?: { readonly timeout?: number }): Promise<void> {
      const api = `${prefix}toHaveTitle`;
      rejectUnknownOptions(api, options, ['timeout']);
      checkStepTimeout(options?.timeout, api);
      const pattern = toTextPattern(expected, { exact: true });
      await steps.run('assertion', api, String(expected), async () => {
        const deadline = engine.deadline(options?.timeout ?? engine.assertionTimeout);
        await pollScreen(engine, api, negated, message, `title ${describePattern(pattern)}`, deadline, async (reads, signal) => {
          const title = await reads.read((timeoutMs) => engine.session.windows.title({ ...engine.readOperation(timeoutMs), signal }));
          return { matches: matchesText(title, pattern), observed: `title ${JSON.stringify(title)}` };
        });
      }, { verifies: true });
    },
    async toHaveClass(target: Locator, expected: TextMatch, options?: { readonly timeout?: number }): Promise<void> {
      const api = `${prefix}toHaveClass`;
      rejectUnknownOptions(api, options, ['timeout']);
      checkStepTimeout(options?.timeout, api);
      const internals = ownedLocator(context, target, 'expect(screen).toHaveClass');
      const pattern = toTextPattern(expected, { exact: true });
      const locatorLabel = describeExpression(internals.expression);
      // Prefer the screen's pinned engine so an unpinned locator reads the expected screen.
      const readEngine = engine.screen !== undefined ? engine : internals.context.engine;
      await steps.run('assertion', api, String(expected), async () => {
        const deadline = engine.deadline(options?.timeout ?? engine.assertionTimeout);
        await pollScreen(engine, api, negated, message, `class ${describePattern(pattern)}`, deadline, async (reads, signal) => {
          const { node } = await readEngine.tryRead(internals.expression, reads, 'empty', signal).catch((error: unknown) => {
            throw labelAmbiguous(error, message);
          });
          if (node === null) return { matches: undefined, observed: 'no node' };
          denySecureRead([node], locatorLabel);
          const value = attributeOf(node, 'class');
          // An absent attribute is no class list at all, which '' does not match.
          if (value === null) return { matches: false, observed: 'no class attribute' };
          return { matches: matchesText(value.trim().split(/\s+/).join(' '), pattern), observed: `class ${JSON.stringify(value)}` };
        });
      }, { verifies: true });
    },
  };
}

/**
 * Polls one screen read on a single assertion deadline, forwarding background
 * engine errors through `session.verify` and retrying retryable engine errors
 * (such as reads racing a navigation or transient window close).
 */
async function pollScreen(
  engine: LocatorEngine,
  api: string,
  negated: boolean,
  message: string | undefined,
  expectedLabel: string,
  deadline: Deadline,
  read: (reads: ReadWindow, signal: AbortSignal) => Promise<ScreenSample>,
): Promise<void> {
  const samples = new SampleHistory('expect', (text) => engine.redact(text));
  try {
    await samples.record(engine, () =>
      engine.session.verify(engine.operationWithin(deadline), async (watched) => {
        let last: ScreenSample | undefined;
        await pollReads({
          deadline,
          reads: engine.reads(deadline),
          signal: watched.signal,
          negated,
          evaluate: async (reads) => {
            try {
              last = await read(reads, watched.signal);
            } catch (cause) {
              const engineError = asEngineError(cause);
              if (engineError?.retryable === true) {
                last = { matches: undefined, observed: last?.observed ?? `nothing: ${engineError.message}` };
                samples.add(last.observed);
                return undefined;
              }
              throw cause;
            }
            samples.add(last.observed);
            return last.matches;
          },
          onTimeout: (cause) =>
            new TestError(
              'ASSERTION_FAILED',
              [
                withMessage(message, `${api} failed`),
                `expected: ${negated ? 'not ' : ''}${expectedLabel}`,
                `observed: ${last?.observed ?? 'nothing'}`,
              ].join('\n'),
              cause === undefined ? undefined : { cause },
            ),
        });
      }),
    );
  } catch (cause) {
    throw asEngineError(cause) === undefined ? cause : translateEngineError(cause, ` in ${api}`);
  }
}

/** Validate before polling and show a relative expectation beside the absolute observed URL. */
function expectedUrlLabel(context: ScreenContext, api: string, expected: string | RegExp, ignoreCase?: boolean): string {
  const pattern = toTextPattern(expected);
  const suffix = ignoreCase === true ? ' (ignoring case)' : '';
  if (pattern.kind === 'regexp') return String(expected) + suffix;
  const resolved = URL.parse(pattern.value, context.appBase);
  if (resolved === null && context.appBase === undefined) {
    if (context.engine.session.verbs.has('navigate')) {
      throw new ConfigurationError('APP_URL_REQUIRED', `${api} needs an app URL to resolve ${JSON.stringify(pattern.value)}`);
    }
    throw new TestError('INVALID_ARGUMENT', `${api} takes an absolute URL or a RegExp, not ${JSON.stringify(pattern.value)}`);
  }
  return (resolved?.href ?? pattern.value) + suffix;
}
