/**
 * The services `e2e mcp` sessions share: one instance of each service of a
 * config file across sessions, and the order they stop in. A service stops
 * once nothing holds it, after every other service waiting to stop that
 * started after it, so services stop in reverse of the order they started,
 * whichever session started each.
 */

import { raceAbort } from '@e2e-dev/core/lib/engine/timing';
import { SharedProcesses } from '../run/process-pool.ts';
import type { RunServices } from '../run/services.ts';

/** A service in the pool, with `order`, its place among the services that sessions started. */
export type PooledService = RunServices & { readonly order: number };

/** A service nothing holds any more, waiting for its turn to stop. */
type Waiting = {
  readonly order: number;
  readonly stop: (onFailure: (cause: unknown) => void) => Promise<void>;
  /** Unset for a stop a close deferred, until the close that ends the last deferral sets it. */
  onFailure: ((cause: unknown) => void) | undefined;
  readonly stopped: () => void;
};

export class ServicePool {
  /**
   * Sessions on the same config file share each of its services, keyed by
   * the file's absolute path and the service's name. The first session that
   * needs a service starts it, and the last one holding it releases it. An
   * open cancelled while a service starts waits for that service to stop.
   */
  readonly shared = new SharedProcesses<PooledService>({ waitForAbandonedStart: true });
  private started = 0;
  private readonly waiting: Waiting[] = [];
  /** The stop of each service still waiting or stopping, by key, so a fresh start of it waits. */
  private readonly stopping = new Map<string, Promise<void>>();
  private deferrals = 0;
  private draining: Promise<void> | undefined;

  /** The place in the start order of a service that starts now. */
  nextOrder(): number {
    this.started += 1;

    return this.started;
  }

  /**
   * Stops the service `key` names, once the services waiting to stop that
   * started after it have stopped. While a close defers stops, this resolves
   * at once, and the failures go to the close that ends the last deferral.
   */
  stop(key: string, order: number, stop: Waiting['stop'], onFailure: (cause: unknown) => void): Promise<void> {
    const deferred = this.deferrals > 0;
    let stopped: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      stopped = resolve;
    });

    this.waiting.push({ order, stop, onFailure: deferred ? undefined : onFailure, stopped });
    this.stopping.set(key, done);
    void done.then(() => {
      if (this.stopping.get(key) === done) {
        this.stopping.delete(key);
      }
    });
    this.schedule();

    return deferred ? Promise.resolve() : done;
  }

  /**
   * Resolves once the service `key` names has stopped, when it is waiting
   * to stop. A deferred stop leaves the pool before the service stops, so a
   * fresh start of it waits here. Rejects with `CANCELLED` when `signal`
   * aborts first.
   */
  async stopped(key: string, signal: AbortSignal): Promise<void> {
    const done = this.stopping.get(key);

    if (done !== undefined) {
      await raceAbort(done, signal, 'waiting for a service to stop');
    }
  }

  /**
   * Holds back stops until the returned flush, so the services one close
   * frees, through an app command or the session itself, or the services
   * every session frees as the server shuts down, stop together, the last
   * started first. The flush that ends the last deferral stops them and
   * reports their failures to `onFailure`. Each other flush returns at once.
   */
  defer(): (onFailure: (cause: unknown) => void) => Promise<void> {
    this.deferrals += 1;

    return async (onFailure) => {
      this.deferrals -= 1;

      if (this.deferrals > 0) {
        return;
      }

      for (const waiting of this.waiting) {
        waiting.onFailure ??= onFailure;
      }

      this.schedule();
      await this.idle();
    };
  }

  /**
   * Resolves once every abandoned start, and every stop, has finished,
   * including ones that begin while it waits. A server that is shutting
   * down waits here so it doesn't exit while a service is still stopping.
   */
  async drained(): Promise<void> {
    await this.shared.drained();
    await this.idle();
  }

  /** Resolves once no stop runs and none can run yet. */
  private async idle(): Promise<void> {
    while (this.draining !== undefined) {
      await this.draining;
    }
  }

  /** Starts stopping the waiting services, unless a stop already runs or a close defers them. */
  private schedule(): void {
    if (this.draining !== undefined || this.deferrals > 0 || this.waiting.length === 0) {
      return;
    }

    this.draining = this.drain().finally(() => {
      this.draining = undefined;
      this.schedule();
    });
  }

  /** Stops the waiting services one at a time, the last started first. */
  private async drain(): Promise<void> {
    // A close that frees several services at once releases them in one
    // turn, so waiting a turn here queues them all before the first stops.
    await Promise.resolve();

    while (this.deferrals === 0) {
      const next = this.waiting.reduce<Waiting | undefined>((latest, waiting) => (latest === undefined || waiting.order > latest.order ? waiting : latest), undefined);

      if (next === undefined) {
        return;
      }

      this.waiting.splice(this.waiting.indexOf(next), 1);

      const onFailure = next.onFailure ?? (() => undefined);

      try {
        await next.stop(onFailure);
      } catch (cause) {
        onFailure(cause);
      } finally {
        next.stopped();
      }
    }
  }
}
