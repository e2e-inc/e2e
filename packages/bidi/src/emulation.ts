/**
 * What a user context emulates: the locale, time zone, user agent, and media
 * features of `bidi()`'s options, and the media `browser.emulateMedia` sets,
 * through WebDriver BiDi's `emulation` module, which both browsers apply to
 * every tab and frame of the user context, the ones the app opens included.
 *
 * Firefox's BiDi does not emulate `prefers-reduced-motion`: there the option
 * is a preference the browser launches with, for the whole run, and
 * `emulateMedia` cannot change it.
 */

import type { Emulation } from 'webdriver-bidi-protocol';
import { unsupported } from './errors.ts';
import type { BrowserName } from './install/index.ts';
import type { BidiMedia } from './media.ts';
import type { ResolvedBidiOptions } from './options.ts';
import type { BidiConnection } from './protocol/connection.ts';

/** Sets the configured locale, time zone, and user agent on a user context. */
export async function applyEmulation(connection: BidiConnection, userContext: string, options: ResolvedBidiOptions): Promise<void> {
  const userContexts: [string] = [userContext];
  if (options.locale !== undefined) await connection.send('emulation.setLocaleOverride', { locale: options.locale, userContexts });
  if (options.timezoneId !== undefined) await connection.send('emulation.setTimezoneOverride', { timezone: options.timezoneId, userContexts });
  if (options.userAgent !== undefined) await connection.send('emulation.setUserAgentOverride', { userAgent: options.userAgent, userContexts });
}

/**
 * Sets the media features a user context reports: those `media` names, the
 * rest left to the browser. `no-preference` for the color scheme is the
 * browser's own, which the protocol spells as no override.
 */
export async function applyMedia(connection: BidiConnection, userContext: string, media: BidiMedia, browser: BrowserName): Promise<void> {
  const features: Emulation.MediaFeatures = {
    'prefers-color-scheme': media.colorScheme === undefined || media.colorScheme === 'no-preference' ? null : media.colorScheme,
    // Firefox launched with it as a preference; its BiDi refuses to override it.
    ...(browser === 'chromium' ? { 'prefers-reduced-motion': media.reducedMotion ?? null } : {}),
  };
  await connection.send('emulation.setMediaFeaturesOverride', { features, userContexts: [userContext] });
}

/**
 * Refuses a `browser.emulateMedia` change the browser cannot make: on Firefox,
 * a reduced-motion value other than the one it launched with.
 */
export function checkMediaChange(media: BidiMedia, options: ResolvedBidiOptions): void {
  if (options.browser !== 'firefox' || media.reducedMotion === undefined || media.reducedMotion === options.reducedMotion) return;
  throw unsupported(
    `browser.emulateMedia({ reducedMotion }) cannot change prefers-reduced-motion on Firefox, whose WebDriver BiDi does not emulate it; set bidi({ reducedMotion: '${media.reducedMotion}' }) for the whole run instead`,
  );
}

/** The Firefox preferences the options launch with: `prefers-reduced-motion`, which Firefox's BiDi cannot set per user context. */
export function firefoxPreferences(options: ResolvedBidiOptions): Readonly<Record<string, number>> {
  return options.reducedMotion === undefined ? {} : { 'ui.prefersReducedMotion': options.reducedMotion === 'reduce' ? 1 : 0 };
}
