/**
 * The options that set up every page of a context, checked at config load
 * with the rules and messages of `@e2e-dev/web`'s same-named options
 * (`packages/web/src/engine.ts`).
 */

import { ConfigurationError } from '@e2e-dev/core/engine';
import type { BidiInitScript } from './init-scripts.ts';
import { validateInitScripts } from './init-scripts.ts';
import { MEDIA_KEYS, mediaProblem, type BidiMedia } from './media.ts';

/** The page options as `bidi()` takes them. */
export interface PageOptions {
  /**
   * Scripts every document runs before the page's own, in every tab and
   * frame: JavaScript source, a `{ path }` relative to the project root, or a
   * function, which cannot close over test variables. String and `{ path }`
   * scripts run inside a function wrapper, so top-level `var` and `function`
   * declarations stay local instead of becoming globals (unlike `@e2e-dev/web`;
   * assign to `globalThis` to expose them).
   */
  readonly initScripts?: readonly BidiInitScript[] | undefined;
  /**
   * The locale every context's pages run in, a BCP 47 tag such as `de-DE`:
   * what `navigator.language`, `Intl` formatting, and the `Accept-Language`
   * header report. Defaults to the browser's own.
   */
  readonly locale?: string | undefined;
  /** The IANA time zone every context's pages run in, such as `Europe/Berlin`. Defaults to the machine's. */
  readonly timezoneId?: string | undefined;
  /** The `User-Agent` every context's pages send and `navigator.userAgent` reports. Defaults to the browser's own. */
  readonly userAgent?: string | undefined;
  /** The `prefers-color-scheme` every page reports from its first paint. Defaults to the browser's own. */
  readonly colorScheme?: BidiMedia['colorScheme'] | undefined;
  /** The `prefers-reduced-motion` every page reports from its first paint. Defaults to the browser's own. */
  readonly reducedMotion?: BidiMedia['reducedMotion'] | undefined;
  /**
   * Device pixels per CSS pixel on every context's tabs, as
   * `window.devicePixelRatio` reads it; defaults to the browser's native
   * scale. Needs a viewport size, so `viewport: null` refuses it.
   */
  readonly deviceScaleFactor?: number | undefined;
  /**
   * Whether a Chromium the engine launches runs with its OS sandbox; default
   * `true` on macOS and Windows, `false` on Linux. Firefox ignores it.
   */
  readonly chromiumSandbox?: boolean | undefined;
}

/** The page options once checked: only those given. */
export interface ResolvedPageOptions {
  readonly initScripts?: readonly BidiInitScript[];
  readonly locale?: string;
  readonly timezoneId?: string;
  readonly userAgent?: string;
  readonly colorScheme?: NonNullable<BidiMedia['colorScheme']>;
  readonly reducedMotion?: NonNullable<BidiMedia['reducedMotion']>;
  readonly deviceScaleFactor?: number;
  readonly chromiumSandbox?: boolean;
}

/** The keys `PageOptions` takes, for the unknown-key check. */
export const PAGE_OPTION_KEYS = Object.keys({
  initScripts: true,
  locale: true,
  timezoneId: true,
  userAgent: true,
  colorScheme: true,
  reducedMotion: true,
  deviceScaleFactor: true,
  chromiumSandbox: true,
} satisfies Record<keyof PageOptions, true>);

/** A control character no HTTP field value may carry; a horizontal tab is the one the grammar allows. */
// oxlint-disable-next-line no-control-regex -- the control characters are the point
const FIELD_VALUE_CONTROL = /[\u0000-\u0008\u000A-\u001F\u007F]/;

/** Checks the page options, keeping only those given; `viewport` is the option beside them, which `deviceScaleFactor` needs. */
export function resolvePageOptions(options: PageOptions & { readonly viewport?: unknown }): ResolvedPageOptions {
  const { initScripts, locale, timezoneId, userAgent, deviceScaleFactor } = options;
  if (initScripts !== undefined) validateInitScripts(initScripts);
  if (locale !== undefined && (typeof locale !== 'string' || !isLanguageTag(locale))) {
    throw new ConfigurationError('INVALID_CONFIG', `bidi({ locale }) must be a BCP 47 language tag such as "de-DE", got ${JSON.stringify(locale)}`);
  }
  if (timezoneId !== undefined && (typeof timezoneId !== 'string' || !isTimeZone(timezoneId))) {
    throw new ConfigurationError('INVALID_CONFIG', `bidi({ timezoneId }) must be an IANA time zone such as "Europe/Berlin", got ${JSON.stringify(timezoneId)}`);
  }
  if (userAgent !== undefined) {
    if (typeof userAgent !== 'string' || userAgent === '') throw new ConfigurationError('INVALID_CONFIG', 'bidi({ userAgent }) must be a non-empty string');
    if (FIELD_VALUE_CONTROL.test(userAgent)) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ userAgent }) must not contain a control character');
  }
  for (const key of MEDIA_KEYS) {
    const problem = mediaProblem((name) => `bidi({ ${name} })`, key, options[key]);
    if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', problem);
  }
  if (deviceScaleFactor !== undefined) {
    if (typeof deviceScaleFactor !== 'number' || !Number.isFinite(deviceScaleFactor) || deviceScaleFactor <= 0) {
      throw new ConfigurationError('INVALID_CONFIG', 'bidi({ deviceScaleFactor }) must be a number above 0');
    }
    if (options.viewport === null) {
      throw new ConfigurationError('INVALID_CONFIG', 'bidi({ deviceScaleFactor }) needs a viewport size; viewport: null leaves the window at its own scale');
    }
  }
  if (options.chromiumSandbox !== undefined && typeof options.chromiumSandbox !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', `bidi({ chromiumSandbox }) must be a boolean, got ${JSON.stringify(options.chromiumSandbox)}`);
  }
  return {
    ...(initScripts === undefined ? {} : { initScripts: [...initScripts] }),
    ...(locale === undefined ? {} : { locale }),
    ...(timezoneId === undefined ? {} : { timezoneId }),
    ...(userAgent === undefined ? {} : { userAgent }),
    ...(options.colorScheme === undefined ? {} : { colorScheme: options.colorScheme }),
    ...(options.reducedMotion === undefined ? {} : { reducedMotion: options.reducedMotion }),
    ...(deviceScaleFactor === undefined ? {} : { deviceScaleFactor }),
    ...(options.chromiumSandbox === undefined ? {} : { chromiumSandbox: options.chromiumSandbox }),
  };
}

/**
 * True when `tag` names a language the browser can run in: a Unicode locale
 * `Intl.Locale` parses, other than the undetermined `und`.
 */
function isLanguageTag(tag: string): boolean {
  if (tag === '') return false;
  try {
    const { language } = new Intl.Locale(tag);
    return language !== undefined && language !== 'und';
  } catch {
    return false;
  }
}

/**
 * True when `timeZone` is an IANA name `Intl` resolves, spelled with its own
 * case. Node also takes an offset (`+01:00`) and any casing (`europe/berlin`),
 * which a browser refuses; an alias resolving to another name (`US/Eastern`)
 * is fine.
 */
function isTimeZone(timeZone: string): boolean {
  if (timeZone === '' || /^[+-]/.test(timeZone)) return false;
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone;
    return resolved === timeZone || resolved.toLowerCase() !== timeZone.toLowerCase();
  } catch {
    return false;
  }
}
