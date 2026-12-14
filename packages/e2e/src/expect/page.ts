/** Runner-owned polling assertions on web-backed screens: `toHaveURL`, `toHaveTitle`, and `toHaveClass`. */

import type { TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { SampleHistory } from '@e2e-dev/core/lib/expect/samples';
import { asEngineError, TestError, translateEngineError } from '@e2e-dev/core/lib/internal/errors';
import { rejectUnknownOptions } from '@e2e-dev/core/lib/internal/options';
import { testPattern } from '@e2e-dev/core/lib/internal/regexp';
import { describePattern, matchesText, toTextPattern, withIgnoreCase } from '@e2e-dev/core/lib/internal/text';
import { checkStepTimeout, pollReads, type Deadline, type ReadWindow } from '@e2e-dev/core/lib/internal/time';
import { attributeOf, denySecureRead, type LocatorEngine } from '@e2e-dev/core/lib/locator/engine';
import { describeExpression } from '@e2e-dev/core/lib/locator/expression';
import { ownedLocator, type ScreenContext } from '@e2e-dev/core/lib/locator/screen';
import type { Locator, TextMatch } from '@e2e-dev/core/lib/types';
import type { PageScreenExpectation, ScreenScreenshotOptions } from '../types/expect.ts';
import { labelAmbiguous, withMessage } from './heading.ts';
import { expectScreenshot } from './screenshot.ts';

/** One read of a page assertion poll: whether the positive condition holds (`undefined` while unevaluable), and what was seen. */
interface PageSample {
  readonly matches: boolean | undefined;
  readonly observed: string;
}

/**
 * The `expect(screen, message?)` surface for a screen whose engine provides
 * document reads (`handle.page`): `toHaveURL`, `toHaveTitle`, and `toHaveClass`
 * beside `toHaveScreenshot`, each run as one assertion step on one deadline.
 */
export function createPageScreenExpectation(
  context: ScreenContext,
  message: string | undefined,
  negated = false,
): PageScreenExpectation {
  const { engine, steps } = context;
  const prefix = `expect.${negated ? 'not.' : ''}`;

  return {
    get not() {
      return createPageScreenExpectation(context, message, !negated);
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
      const target = prepareExpectedUrl(engine.session, api, expected, ignoreCase);
      await steps.run('assertion', api, String(expected), async () => {
        const deadline = engine.deadline(options?.timeout ?? engine.assertionTimeout);
        await pollPage(engine, api, negated, message, `URL ${target.label}`, deadline, async (reads, signal) => {
          const url = await reads.read((timeoutMs) => engine.session.page.url({ ...engine.readOperation(timeoutMs), signal }));
          return { matches: target.matches(url), observed: `URL ${url}` };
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
        await pollPage(engine, api, negated, message, `title ${describePattern(pattern)}`, deadline, async (reads, signal) => {
          const title = await reads.read((timeoutMs) => engine.session.page.title({ ...engine.readOperation(timeoutMs), signal }));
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
        await pollPage(engine, api, negated, message, `class ${describePattern(pattern)}`, deadline, async (reads, signal) => {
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
 * Polls one page read on a single assertion deadline, forwarding background
 * engine errors through `session.verify` and retrying retryable engine errors
 * (such as reads racing a navigation or transient window close).
 */
async function pollPage(
  engine: LocatorEngine,
  api: string,
  negated: boolean,
  message: string | undefined,
  expectedLabel: string,
  deadline: Deadline,
  read: (reads: ReadWindow, signal: AbortSignal) => Promise<PageSample>,
): Promise<void> {
  const samples = new SampleHistory('expect', (text) => engine.redact(text));
  try {
    await samples.record(engine, () =>
      engine.session.verify(engine.operationWithin(deadline), async (watched) => {
        let last: PageSample | undefined;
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

/** Compiles and resolves an expected URL once before polling starts. */
function prepareExpectedUrl(
  session: TargetSession,
  api: string,
  expected: string | RegExp,
  ignoreCase: boolean | undefined,
): { readonly label: string; readonly matches: (current: string) => boolean } {
  const pattern = withIgnoreCase(toTextPattern(expected), ignoreCase);
  const suffix = ignoreCase === true ? ' (ignoring case)' : '';
  if (pattern.kind === 'regexp') {
    return {
      label: `${String(expected)}${suffix}`,
      matches: (current) => testPattern(pattern.source, pattern.flags, serializeUrl(current)),
    };
  }
  const resolved = session.page.resolveUrl(pattern.value, api);
  const candidate = resolved ?? pattern.value;
  let target: string | undefined;
  try {
    target = new URL(candidate).href;
  } catch {
    if (resolved === undefined) {
      throw new TestError('INVALID_ARGUMENT', `${api} takes an absolute URL or a RegExp, not ${JSON.stringify(pattern.value)}`);
    }
    target = undefined;
  }
  return {
    label: `${target ?? candidate}${suffix}`,
    matches: (current) => {
      if (target === undefined) return false;
      const actual = serializeUrl(current);
      return ignoreCase === true ? actual.toLowerCase() === target.toLowerCase() : actual === target;
    },
  };
}

/** WHATWG serialization matching `urlMatches`, leaving unparseable strings untouched. */
function serializeUrl(url: string): string {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}
