/**
 * Every URL a context's pages request or show, as `request` events, for a
 * handle launched with `trackRequests`: a run that reuses results reads
 * from them which pages and endpoints a test depended on.
 */

import type { BrowserContext, Page, Request } from 'playwright-core';
import type { EngineEvent } from '@e2e-dev/core/engine';

/**
 * Reports each request of every page of `context` with its headers among
 * `headerNames`, each frame navigation, and each web socket.
 * A worker, whose requests Playwright reports on no page, is `untracked`.
 * Only Chromium reports service workers, so only a Chromium handle
 * declares `requests`.
 */
export function installRequestLog(context: BrowserContext, emit: (event: EngineEvent) => void, headerNames: readonly string[]): void {
  const untracked = (): void => emit({ type: 'request', untracked: true });
  context.on('request', (request) => {
    const redirectedFrom = request.redirectedFrom()?.url();
    const headers = request.headers();
    const picked = Object.fromEntries(headerNames.flatMap((name) => (headers[name] === undefined ? [] : [[name, headers[name]]])));

    emit({
      type: 'request',
      url: request.url(),
      ...(isPrefetch(request) ? { prefetch: true } : {}),
      ...(redirectedFrom === undefined ? {} : { redirectedFrom }),
      ...(headerNames.length > 0 ? { headers: picked } : {}),
    });
  });

  context.on('serviceworker', untracked);

  if (context.serviceWorkers().length > 0) {
    untracked();
  }

  const watch = (page: Page): void => {
    page.on('framenavigated', (frame) => emit({ type: 'request', url: frame.url() }));
    page.on('websocket', (socket) => emit({ type: 'request', url: socket.url() }));
    page.on('worker', untracked);

    if (page.workers().length > 0) {
      untracked();
    }
  };

  for (const page of context.pages()) {
    watch(page);
  }

  context.on('page', watch);
}

/**
 * Whether the page asked for `request` ahead of use: a browser prefetch
 * (`Sec-Purpose: prefetch`, which page scripts cannot set), not a
 * prerender, whose page may be shown as it is. A prefetch a page script
 * marks with headers of its own is the reader's to find in `headers`.
 *
 * A request a redirect led to always counts, whatever headers it kept from
 * the request before it: a click may later show where a prefetch was
 * redirected to with no request of its own.
 */
function isPrefetch(request: Request): boolean {
  if (request.redirectedFrom() !== null) {
    return false;
  }

  const [purpose, ...purposeParams] = (request.headers()['sec-purpose'] ?? '').split(';').map((item) => item.trim());

  return purpose === 'prefetch' && !purposeParams.includes('prerender');
}
