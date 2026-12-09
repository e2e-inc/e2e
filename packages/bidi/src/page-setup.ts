/**
 * What every document of an attempt starts with beside the engine's own
 * preload scripts: the init scripts, configured and added, and what the
 * pages emulate (locale, time zone, user agent, media, the device pixel
 * ratio), and the app's permissions. The surface opens
 * each user context through `install`, the attempt's first and each one
 * `app.clearState()` or a session restore puts in its place, so what a test
 * set up survives a replacement.
 */

import path from 'node:path';
import type { EngineAppInfo, EngineDoctorCheck, OperationContext, ViewportSize } from '@e2e-dev/core/engine';
import { withBudget } from './budget.ts';
import { applyEmulation, applyMedia, checkMediaChange } from './emulation.ts';
import { ConfiguredInitScripts, initScriptPreload } from './init-scripts.ts';
import type { BidiMedia } from './media.ts';
import type { ResolvedBidiOptions } from './options.ts';
import { applyPermissions } from './permissions.ts';
import type { BidiConnection } from './protocol/connection.ts';

/** What the setup asks of the surface: the browser connection, and the attempt's user context while one is open. */
export interface PageSetupHost {
  connection(): BidiConnection;
  userContext(): string | undefined;
}

/** The attempt's document setup, replayed on every user context it opens. */
export class PageSetup {
  private readonly configured: ConfiguredInitScripts;
  /** The preload scripts the attempt added after the configured ones, in order. */
  private added: string[] = [];
  private projectRoot = process.cwd();
  private app: EngineAppInfo = {};
  /** The media features the attempt's pages report: the configured ones, then each `emulateMedia`. */
  private media: BidiMedia = {};

  constructor(
    private readonly options: ResolvedBidiOptions,
    private readonly host: PageSetupHost,
  ) {
    this.configured = new ConfiguredInitScripts(options.initScripts ?? []);
  }

  /** Reads the configured init scripts, once per worker, and keeps the app the worker drives. */
  async load(projectRoot: string, app: EngineAppInfo = {}): Promise<void> {
    this.projectRoot = projectRoot;
    this.app = app;
    await this.configured.load(projectRoot);
  }

  /** The checks `e2e doctor` adds for the setup. */
  async doctor(projectRoot: string): Promise<EngineDoctorCheck[]> {
    return await this.configured.doctor(projectRoot);
  }

  /** Forgets what the previous attempt added. */
  startAttempt(): void {
    this.added = [];
    this.media = {
      ...(this.options.colorScheme === undefined ? {} : { colorScheme: this.options.colorScheme }),
      ...(this.options.reducedMotion === undefined ? {} : { reducedMotion: this.options.reducedMotion }),
    };
  }

  /** Registers the attempt's setup on a user context it just opened, before any tab of it loads a page. */
  async install(connection: BidiConnection, userContext: string): Promise<void> {
    for (const declaration of [...this.configured.forAttempt().map(initScriptPreload), ...this.added]) {
      await connection.send('script.addPreloadScript', { functionDeclaration: declaration, userContexts: [userContext] });
    }
    await applyEmulation(connection, userContext, this.options);
    await applyPermissions(connection, userContext, this.options.browser, this.app);
    if (this.media.colorScheme !== undefined || this.media.reducedMotion !== undefined) await applyMedia(connection, userContext, this.media, this.options.browser);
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
   * `browser.emulateMedia`: the features it names, on every tab of the
   * attempt and every one opened after, for the rest of the attempt; a
   * feature it leaves out keeps its value.
   */
  async emulateMedia(media: BidiMedia, operation: OperationContext): Promise<void> {
    checkMediaChange(media, this.options);
    await withBudget(operation, 'browser.emulateMedia', async (budget) => {
      this.media = { ...this.media, ...media };
      const userContext = this.host.userContext();
      if (userContext === undefined) return;
      await budget.send(() => applyMedia(this.host.connection(), userContext, this.media, this.options.browser));
    });
  }

  /** A path a test names, relative to the project root. */
  projectPath(file: string): string {
    return path.resolve(this.projectRoot, file);
  }

  /**
   * `browser.addInitScript`: a script every document of the attempt runs
   * from its next one on. The command passes the operation's gate, so one
   * held back while the browser reconnects is never sent once the step
   * timed out.
   */
  async addInitScript(source: string, operation: OperationContext): Promise<void> {
    await withBudget(operation, 'browser.addInitScript', (budget) => budget.send(() => this.addPreload(initScriptPreload(source))));
  }

  /**
   * Adds one preload script to the attempt: on its user context now, and on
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
