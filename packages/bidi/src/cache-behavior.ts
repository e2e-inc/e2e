/**
 * The browser's HTTP cache, bypassed while something needs every request
 * to reach the network, as `@e2e-dev/web` bypasses it: configured
 * `headers`, which a cached response would answer without, and test routes,
 * whose handlers a cached response would skip. One owner holds the reasons,
 * so the release of one does not turn the cache back on under another.
 *
 * The setting is the browser's own, for every tab, since a tab the app
 * opens could otherwise load before a per-tab setting reached it: a browser
 * `connect` attaches to loses its cache for the user's tabs too while it is
 * bypassed.
 */

import { BidiError, type BidiConnection } from './protocol/connection.ts';

/** Why the cache is bypassed: configured headers, or the attempt's routes. */
export type CacheBypassReason = 'headers' | 'routes';

export class CacheBypass {
  private readonly reasons = new Set<CacheBypassReason>();
  /** Whether the browser was told to bypass its cache; a browser told nothing uses it. */
  private applied = false;
  /** The last change sent, so changes reach the browser in the order they were asked for. */
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly connection: () => BidiConnection) {}

  /** Adds a reason without telling the browser; `sync` sends it. */
  require(reason: CacheBypassReason): void {
    this.reasons.add(reason);
  }

  /** Adds a reason, and bypasses the cache if nothing did yet. */
  async hold(reason: CacheBypassReason): Promise<void> {
    this.reasons.add(reason);
    await this.sync();
  }

  /** Drops a reason, and turns the cache back on when no other reason holds it. */
  async release(reason: CacheBypassReason): Promise<void> {
    this.reasons.delete(reason);
    await this.sync();
  }

  /** A browser was launched or attached: it uses its cache until told otherwise. */
  browserStarted(): void {
    this.applied = false;
  }

  /** Tells the browser whether to bypass its cache, when that changed. */
  sync(): Promise<void> {
    const run = this.queue.then(() => this.apply());
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async apply(): Promise<void> {
    const bypass = this.reasons.size > 0;
    if (bypass === this.applied) return;
    try {
      await this.connection().send('network.setCacheBehavior', { cacheBehavior: bypass ? 'bypass' : 'default' });
    } catch (cause) {
      // A browser without the command (an older build named by `executablePath`) keeps its cache, as it always did.
      if (!(cause instanceof BidiError && (cause.error === 'unknown command' || cause.error === 'unsupported operation'))) throw cause;
    }
    this.applied = bypass;
  }
}
