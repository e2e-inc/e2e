/**
 * The seam a hosted browser service plugs into, owned by `@e2e-dev/core/engine`
 * so every browser engine that attaches over CDP takes the same providers:
 * re-exported here for the web engine's own modules and for integrations that
 * import it from `@e2e-dev/web`.
 */

import { asBrowserProvider as asProvider, type BrowserProvider } from '@e2e-dev/core/engine';

export { prepareLeases, WorkerLeases } from '@e2e-dev/core/engine';
export type {
  BrowserDownloadContext,
  BrowserLease,
  BrowserProvider,
  BrowserProviderDownloads,
  BrowserProviderScope,
  BrowserReleaseContext,
  BrowserRequest,
  BrowserWorkerData as WebWorkerData,
  LeaseDownloads,
  LeaseRecording,
} from '@e2e-dev/core/engine';

/** Narrows an intended `web({ browser })` provider, or names what it is missing. */
export function asBrowserProvider(browser: object): BrowserProvider {
  return asProvider(browser, 'web');
}
