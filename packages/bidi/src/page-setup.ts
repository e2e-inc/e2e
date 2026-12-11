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
import type { EngineApp, EngineCall, ViewportSize } from '@e2e-dev/core/engine';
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
  /** The preload scripts this handle added after the configured ones, in order. */
  private readonly added: string[] = [];
  /** The media features this handle's pages report: the configured ones, then each `emulateMedia`. */
  private media: BidiMedia;
  /** Serializes read/apply/commit of `emulateMedia` so concurrent calls keep every requested feature. */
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
  async install(connection: BidiConnection, userContext: string): Promise<void> {
    for (const declaration of [...this.configured.map(initScriptPreload), ...this.added]) {
      await connection.send('script.addPreloadScript', { functionDeclaration: declaration, userContexts: [userContext] });
    }
    await applyEmulation(connection, userContext, this.options);
    await applyPermissions(connection, userContext, this.options.browser, this.app);
    if (this.media.colorScheme !== undefined || this.media.reducedMotion !== undefined) {
      await applyMedia(connection, userContext, this.media, this.options.browser);
    }
  }

  /** Sizes one tab: `viewport` in CSS pixels at the configured device pixel ratio, or the window's own size for null. */
  async sizeTab(context: string, viewport: ViewportSize | null): Promise<void> {
    if (viewport === null) return;
    await this.host.connection().send('browsingContext.setViewport', {
      context,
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
    const previous = this.mediaQueue;
    let release!: () => void;
    this.mediaQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      await withBudget(call, 'context.emulateMedia', async (budget) => {
        const next: BidiMedia = { ...this.media, ...media };
        const userContext = this.host.userContext();
        if (userContext === undefined) {
          this.media = next;
          return;
        }
        await budget.send(() => applyMedia(this.host.connection(), userContext, next, this.options.browser));
        this.media = next;
      });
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
   * each one that replaces it. One the browser did not take is not kept for
   * the next user context either.
   */
  async addPreload(declaration: string): Promise<void> {
    const userContext = this.host.userContext();
    this.added.push(declaration);
    if (userContext === undefined) return;
    try {
      await this.host.connection().send('script.addPreloadScript', { functionDeclaration: declaration, userContexts: [userContext] });
    } catch (cause) {
      const index = this.added.lastIndexOf(declaration);
      if (index >= 0) this.added.splice(index, 1);
      throw cause;
    }
  }
}
