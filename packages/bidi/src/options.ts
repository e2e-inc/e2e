/**
 * What the BiDi engine is given: its options, checked once at config load.
 * The app under test is the target's `app` (`url`); these options only say
 * which browser the engine launches and how it reads pages.
 */

import { ConfigurationError, rejectUnknownKeys } from '@e2e-dev/core/engine';
import type { BrowserName } from './install/index.ts';

/** A viewport size in CSS pixels. */
export interface ViewportSize {
  readonly width: number;
  readonly height: number;
}

/**
 * Options of the BiDi engine. Every optional value also accepts `undefined`,
 * so values read straight from `process.env` need no conditional spread.
 */
export interface BidiOptions {
  /** The browser to launch: `'chromium'` (Chrome for Testing, through the chromium-bidi mapper) or `'firefox'`. Default `'chromium'`. */
  readonly browser?: BrowserName | undefined;
  /**
   * The browser executable to launch instead of the pinned build the engine
   * downloads: absolute, or relative to the project root.
   */
  readonly executablePath?: string | undefined;
  /** Extra command-line arguments for the browser. */
  readonly args?: readonly string[] | undefined;
  /** The viewport of every attempt's tabs, in CSS pixels. Default 1280 by 720. */
  readonly viewport?: ViewportSize | undefined;
  /** The attribute `getByTestId` reads. Default `data-testid`. */
  readonly testIdAttribute?: string | undefined;
  /**
   * How long the engine waits after an action the agent took before the
   * agent observes again, in milliseconds; `false` skips the wait. A test's
   * own steps never wait: `expect` polls their outcome. Default 100.
   */
  readonly settle?: number | false | undefined;
}

const OPTION_KEYS = Object.keys({
  browser: true,
  executablePath: true,
  args: true,
  viewport: true,
  testIdAttribute: true,
  settle: true,
} satisfies Record<keyof BidiOptions, true>);

/** The options with defaults applied. */
export interface ResolvedBidiOptions {
  readonly browser: BrowserName;
  readonly executablePath?: string;
  readonly args: readonly string[];
  readonly viewport: ViewportSize;
  readonly testIdAttribute: string;
  readonly settleMs: number;
}

const DEFAULT_VIEWPORT: ViewportSize = { width: 1280, height: 720 };
const DEFAULT_SETTLE_MS = 100;

/** Arguments the engine owns: the profile every launch gets fresh, and the endpoint it drives the browser through. */
function ownedArgument(argument: string): string | undefined {
  if (/^--user-data-dir(=|$)|^-?-profile$/.test(argument)) return `must not set ${argument}: the engine launches every browser on a fresh profile of its own`;
  if (/^--remote-debugging-(port|pipe)(=|$)/.test(argument)) return `must not set ${argument}: the engine opens the endpoint it drives the browser through itself`;
  if (/^--(headless|no-headless)(=|$)/.test(argument)) return `must not set ${argument}: run with --headed to see the browser`;
  return undefined;
}

/** Checks the options and applies the defaults. */
export function resolveOptions(options: BidiOptions): ResolvedBidiOptions {
  if (typeof options !== 'object' || options === null) throw new ConfigurationError('INVALID_CONFIG', 'bidi() takes an options object');
  rejectUnknownKeys('bidi()', options, OPTION_KEYS);
  const browser = options.browser ?? 'chromium';
  if (browser !== 'chromium' && browser !== 'firefox') throw new ConfigurationError('INVALID_CONFIG', `bidi({ browser }) is 'chromium' or 'firefox', not ${JSON.stringify(browser)}`);
  if (options.executablePath !== undefined && (typeof options.executablePath !== 'string' || options.executablePath.trim() === '')) {
    throw new ConfigurationError('INVALID_CONFIG', 'bidi({ executablePath }) takes the path of a browser executable');
  }
  const args = options.args ?? [];
  if (!Array.isArray(args) || args.some((argument) => typeof argument !== 'string')) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ args }) takes an array of strings');
  const owned = args.map(ownedArgument).find((reason) => reason !== undefined);
  if (owned !== undefined) throw new ConfigurationError('INVALID_CONFIG', `bidi({ args }) ${owned}`);
  const viewport = options.viewport ?? DEFAULT_VIEWPORT;
  if (!isSize(viewport)) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ viewport }) takes { width, height }, whole CSS pixels above 0');
  const testIdAttribute = options.testIdAttribute ?? 'data-testid';
  if (typeof testIdAttribute !== 'string' || !/^[A-Za-z_:][-A-Za-z0-9_:.]*$/.test(testIdAttribute)) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ testIdAttribute }) takes an attribute name, such as "data-testid"');
  const settle = options.settle ?? DEFAULT_SETTLE_MS;
  if (settle !== false && (typeof settle !== 'number' || !Number.isFinite(settle) || settle < 0)) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ settle }) takes milliseconds, or false');
  return {
    browser,
    ...(options.executablePath === undefined ? {} : { executablePath: options.executablePath }),
    args: [...args],
    viewport: { width: viewport.width, height: viewport.height },
    testIdAttribute,
    settleMs: settle === false ? 0 : settle,
  };
}

/** Whether a value is a size of whole CSS pixels above 0. */
export function isSize(value: unknown): value is ViewportSize {
  if (typeof value !== 'object' || value === null) return false;
  const { width, height } = value as Record<string, unknown>;
  return Number.isInteger(width) && Number.isInteger(height) && (width as number) > 0 && (height as number) > 0;
}
