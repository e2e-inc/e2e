/**
 * What every document of a context starts with beside the engine's own
 * preload scripts: the init scripts (configured and added), what the
 * pages emulate (locale, time zone, user agent, media, the device pixel
 * ratio), and the app's permissions. The surface opens each user context
 * through `install`, the handle's first and each one `app.clearState()` or a
 * session restore puts in its place, so what a test set up survives a
 * replacement.
 */

import path from 'node:path';
import { raceAbort, type EngineApp, type EngineCall, type ViewportSize } from '@e2e-dev/core/engine';
import { withBudget } from './budget.ts';
import { applyEmulation, applyMedia, checkMediaChange } from './emulation.ts';
import { initScriptPreload } from './init-scripts.ts';
import type { BidiMedia } from './media.ts';
import type { ResolvedBidiOptions } from './options.ts';
import { applyPermissions } from './permissions.ts';
import type { BidiConnection } from './protocol/connection.ts';

/** What the setup asks of the surface: the browser connection, and the handle's user context while one is open. */
export interface PageSetupHost {
  connection(): BidiConnection;
  userContext(): string | undefined;
}

/** One handle's document setup, replayed on every user context it opens. */
export class PageSetup {
  /** The preload scripts this handle added after the configured ones, tracking which user contexts each has registered on. */
  private readonly added: { readonly declaration: string; readonly contexts: Set<string> }[] = [];
  /** Preload script IDs registered by this setup, keyed by user context, so replacement and disposal unregister them. */
  private readonly preloads = new Map<string, Set<string>>();
  /** The media features this handle's pages report: the configured ones, then each `emulateMedia`. */
  private media: BidiMedia;
  /** Serializes read/apply/commit of `emulateMedia` and replacement replay so concurrent updates keep every requested feature. */
  private mediaQueue: Promise<void> = Promise.resolve();
  constructor(
    private readonly options: ResolvedBidiOptions,
    private readonly host: PageSetupHost,
    private readonly configured: readonly string[] = [],
    private readonly projectRoot = process.cwd(),
    private readonly app: Pick<EngineApp, 'origin' | 'declared'> = { declared: {} },
  ) {
    this.media = {
      ...(options.colorScheme === undefined ? {} : { colorScheme: options.colorScheme }),
      ...(options.reducedMotion === undefined ? {} : { reducedMotion: options.reducedMotion }),
    };
  }

  /** Registers the handle's setup on a user context it just opened, before any tab of it loads a page. */
  async install(connection: BidiConnection, userContext: string, viewport: ViewportSize | null = this.options.viewport): Promise<void> {
    const ids = this.preloadIds(userContext);
    for (const declaration of this.configured.map(initScriptPreload)) {
      if (this.preloads.get(userContext) !== ids) return;
      await this.registerPreload(connection, userContext, ids, declaration);
    }
    for (const entry of this.added.slice()) {
      if (this.preloads.get(userContext) !== ids) return;
      if (entry.contexts.has(userContext)) continue;
      entry.contexts.add(userContext);
      try {
        await this.registerPreload(connection, userContext, ids, entry.declaration);
      } catch (cause) {
        entry.contexts.delete(userContext);
        throw cause;
      }
    }
    await this.applyViewport(connection, userContext, viewport);
    await applyEmulation(connection, userContext, this.options);
    await applyPermissions(connection, userContext, this.options.browser, this.app);
    await this.serializeMedia(async () => {
      if (this.media.colorScheme !== undefined || this.media.reducedMotion !== undefined) {
        await applyMedia(connection, userContext, this.media, this.options.browser);
      }
    });
  }
  /** Unregisters every preload script this handle added to `userContext`. */
  async uninstall(userContext: string, signal?: AbortSignal): Promise<void> {
    const ids = this.preloads.get(userContext);
    this.preloads.delete(userContext);
    for (const entry of this.added) entry.contexts.delete(userContext);
    if (ids === undefined || ids.size === 0) return;
    let connection: BidiConnection;
    try {
      connection = this.host.connection();
    } catch {
      return;
    }
    if (connection.closed) return;
    const removals = Promise.allSettled([...ids].map((script) => connection.send('script.removePreloadScript', { script })));
    if (signal === undefined) await removals;
    else await raceAbort(removals, signal, 'removing preload scripts').catch(() => undefined);
  }

  /** Sizes a user context (its open tabs and every tab or popup opened after): `viewport` in CSS pixels at the configured device pixel ratio, or no override for `null`. */
  async sizeUserContext(userContext: string, viewport: ViewportSize | null): Promise<void> {
    await this.applyViewport(this.host.connection(), userContext, viewport);
  }

  private async applyViewport(connection: BidiConnection, userContext: string, viewport: ViewportSize | null): Promise<void> {
    if (viewport === null) return;
    await connection.send('browsingContext.setViewport', {
      userContexts: [userContext],
      viewport: { width: viewport.width, height: viewport.height },
      ...(this.options.deviceScaleFactor === undefined ? {} : { devicePixelRatio: this.options.deviceScaleFactor }),
    });
  }

  /**
   * `context.emulateMedia`: the features it names, on every tab of the
   * context and every one opened after, for the rest of the context; a
   * feature it leaves out keeps its value.
   */
  async emulateMedia(media: BidiMedia, call: EngineCall): Promise<void> {
    checkMediaChange(media, this.options);
    await this.serializeMedia(() =>
      withBudget(call, 'context.emulateMedia', async (budget) => {
        const next: BidiMedia = { ...this.media, ...media };
        const userContext = this.host.userContext();
        if (userContext === undefined) {
          this.media = next;
          return;
        }
        await budget.send(() => applyMedia(this.host.connection(), userContext, next, this.options.browser));
        this.media = next;
      }),
    );
  }

  /** Runs one media read/apply/commit step after any earlier media update or context replay finishes. */
  private async serializeMedia(work: () => Promise<void>): Promise<void> {
    const previous = this.mediaQueue;
    let release!: () => void;
    this.mediaQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      await work();
    } finally {
      release();
    }
  }
  /** A path a test names, relative to the project root. */
  projectPath(file: string): string {
    return path.resolve(this.projectRoot, file);
  }

  /**
   * `context.addInitScript`: a script every document of the context runs
   * from its next one on, sent under the step's gate so a call whose step
   * already ended sends nothing.
   */
  async addInitScript(source: string, call: EngineCall): Promise<void> {
    await withBudget(call, 'context.addInitScript', (budget) => budget.send(() => this.addPreload(initScriptPreload(source))));
  }

  /**
   * Adds one preload script to the handle: on its user context now, and on
   * each one that replaces it. Returns a callback that removes the preload
   * again (used when a speculative clock entry rejects on the live page). One
   * the browser did not take is not kept for the next user context either.
   */
  async addPreload(declaration: string): Promise<() => Promise<void>> {
    const userContext = this.host.userContext();
    const entry = { declaration, contexts: new Set<string>() };
    this.added.push(entry);
    const dropLocal = (): void => {
      if (userContext !== undefined) entry.contexts.delete(userContext);
      const index = this.added.indexOf(entry);
      if (index >= 0) this.added.splice(index, 1);
    };
    if (userContext === undefined) {
      return async () => {
        dropLocal();
      };
    }
    const ids = this.preloadIds(userContext);
    entry.contexts.add(userContext);
    try {
      const script = await this.registerPreload(this.host.connection(), userContext, ids, declaration);
      return async () => {
        dropLocal();
        if (script !== undefined && ids.delete(script)) {
          try {
            await this.host.connection().send('script.removePreloadScript', { script }).catch(() => undefined);
          } catch {
            // The surface or browser connection is already gone.
          }
        }
      };
    } catch (cause) {
      dropLocal();
      throw cause;
    }
  }

  private preloadIds(userContext: string): Set<string> {
    let ids = this.preloads.get(userContext);
    if (ids === undefined) {
      ids = new Set<string>();
      this.preloads.set(userContext, ids);
    }
    return ids;
  }

  private async registerPreload(connection: BidiConnection, userContext: string, ids: Set<string>, functionDeclaration: string): Promise<string | undefined> {
    const result = await connection.send('script.addPreloadScript', { functionDeclaration, userContexts: [userContext] });
    const script = typeof result?.script === 'string' ? result.script : undefined;
    if (script === undefined) return undefined;
    if (this.preloads.get(userContext) !== ids) {
      await connection.send('script.removePreloadScript', { script }).catch(() => undefined);
      return undefined;
    }
    ids.add(script);
    return script;
  }
}
