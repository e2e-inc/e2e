/**
 * The pages and endpoints of the app one attempt depended on, for the
 * result cache (`resultCache`): a reused pass is only as good as the list
 * of pathnames its dependencies were read from, so anything the attempt did
 * that this list cannot account for makes the list unknown, and the pass
 * is not reused.
 */

import type { AppRequest } from '@e2e-dev/core/lib/engine/surface';
import type { NormalizedBaseUrl } from '@e2e-dev/core/lib/internal/urls';
import type { FrameworkTraits } from './dependencies/index.ts';
import { sameServer } from './runtime-reads.ts';

/** A tab before its first navigation, or a document the page made itself: no request reaches the app. */
const LOCAL_PROTOCOLS: ReadonlySet<string> = new Set(['about:', 'data:', 'blob:']);

/**
 * Collects the pathnames on the app's origin that one attempt's session
 * requested, each hop of a redirect and the URL it came from included,
 * every one a frame showed, a client navigation included, and the app path
 * an asset request names (`assetSource`), as an image optimizer's does.
 * The framework's analysis says which files serve each, none for its own
 * build output. Prefetches, the engine's and the framework's
 * (`isPrefetch`), show nothing the pages that use them do not, unless a
 * hop that is none came from them. Those to the app of another target
 * of the config are its requests, for the runner to count for that app
 * (`requests`). Requests to another server, one on another port of this
 * computer included, are left out, as a database is (`sameServer`). A session whose handle cannot report requests, and one
 * that may have missed some, leave the list unknown. It hears the session
 * from its launch on (`saw`), so no request comes before it.
 */
export class VisitedPaths {
  private readonly paths = new Set<string>();

  /** Each URL on the app of another target, as `<origin><pathname>`. */
  private readonly others = new Set<string>();

  /** Each URL a pathname was read from, whole, and the source an asset named: what `finish` checks for secrets. */
  private readonly locations = new Set<string>();

  /** Set once the attempt went somewhere the list cannot name. */
  private unknown: boolean;

  /** `tracked` is whether the session's engine reports requests, and `origins` are those of the apps of the other targets. */
  constructor(
    private readonly base: NormalizedBaseUrl,
    private readonly origins: readonly string[],
    private readonly traits: Pick<FrameworkTraits, 'isPrefetch' | 'assetSource'>,
    tracked: boolean,
  ) {
    this.unknown = !tracked;
  }

  /**
   * Returns the pathnames, sorted, each once. Undefined when the list is
   * unknown, or `redact` replaces a value in a URL a pathname came from, or
   * in a pathname, as written or decoded: the cache record keeps the
   * pathnames. The whole URL is checked, since a secret that runs into its
   * query or hash leaves only its head in the pathname.
   */
  finish(redact: (text: string) => string): string[] | undefined {
    if (this.unknown) {
      return undefined;
    }

    const paths = [...this.paths].toSorted();
    const decoded = paths.map((pathname) => {
      // A pathname that is not well formed percent-encoding is checked as written.
      try {
        return decodeURIComponent(pathname);
      } catch {
        return pathname;
      }
    });

    return [...this.locations, ...paths, ...decoded].some((text) => redact(text) !== text) ? undefined : paths;
  }

  /** The requests to the app of another target, as the `request:` keys a worker notes, sorted: only as good as `finish` says the list is. */
  requests(): string[] {
    return [...this.others].map((url) => `request:${url}`).toSorted();
  }

  /** Takes one request the session reported. */
  readonly saw = (request: AppRequest): void => {
    if ('untracked' in request) {
      this.unknown = true;
      return;
    }

    if (request.prefetch || this.traits.isPrefetch(request)) {
      return;
    }

    this.add(request.url);

    if (request.redirectedFrom !== undefined) {
      this.add(request.redirectedFrom);
    }
  };

  private add(location: string): void {
    let url: URL;

    try {
      url = new URL(location);
    } catch {
      this.unknown = true;
      return;
    }

    if (LOCAL_PROTOCOLS.has(url.protocol)) {
      return;
    }

    // A web socket is served by the same server as the pages on its host.
    if (url.protocol === 'ws:' || url.protocol === 'wss:') {
      url.protocol = url.protocol === 'ws:' ? 'http:' : 'https:';
    }

    const own = sameServer(url, this.base.origin);

    if (!own && !this.origins.some((origin) => sameServer(url, origin))) {
      return;
    }

    const keep = (kept: URL, from: string): void => {
      if (own) {
        this.paths.add(kept.pathname);
      } else {
        this.others.add(`${kept.origin}${kept.pathname}`);
      }

      this.locations.add(from);
    };

    keep(url, location);

    const source = assetPath(this.traits, url);

    if (source !== undefined) {
      keep(new URL(source, url), source);
    }
  }
}

/**
 * The app path a request to `url` names for the framework to serve, as an
 * image optimizer serves the asset its query names, which may be a route
 * of the app: only the path the framework reads, and only one on the same
 * origin. Undefined for any other request.
 */
export function assetPath(traits: Pick<FrameworkTraits, 'assetSource'>, url: URL): string | undefined {
  const source = traits.assetSource(url);

  return source !== undefined && source.startsWith('/') && !source.startsWith('//') && !source.startsWith('/\\') && URL.canParse(source, url) && new URL(source, url).origin === url.origin ? source : undefined;
}
