/**
 * The seam a hosted browser service plugs into, which `@e2e-dev/core/engine`
 * owns so the BiDi engine takes the same providers: re-exported here for the
 * web engine's own modules and for integrations that import it from
 * `@e2e-dev/web`.
 */

import { asBrowserProvider as asProvider, type BrowserProvider } from '@e2e-dev/core/engine';

export { LeasedBrowsers } from '@e2e-dev/core/engine';
export type {
  BrowserDownloadContext,
  BrowserLease,
  BrowserProvider,
  BrowserProviderDownloads,
  BrowserProviderScope,
  BrowserReleaseContext,
  BrowserRequest,
  LeaseDownloads,
  LeaseRecording,
} from '@e2e-dev/core/engine';

/** Narrows an intended `web({ browser })` provider, or names what it is missing. */
export function asBrowserProvider(browser: object): BrowserProvider {
  return asProvider(browser, 'web');
}
