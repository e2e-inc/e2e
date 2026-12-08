/**
 * What every document of an attempt starts with beside the engine's own
 * preload scripts: the init scripts, configured and added. The surface opens
 * each user context through `install`, the attempt's first and each one
 * `app.clearState()` or a session restore puts in its place, so what a test
 * set up survives a replacement.
 */

import path from 'node:path';
import type { EngineDoctorCheck, OperationContext } from '@e2e-dev/core/engine';
import { withBudget } from './budget.ts';
import { ConfiguredInitScripts, initScriptPreload } from './init-scripts.ts';
import type { ResolvedBidiOptions } from './options.ts';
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

  constructor(
    options: ResolvedBidiOptions,
    private readonly host: PageSetupHost,
  ) {
    this.configured = new ConfiguredInitScripts(options.initScripts ?? []);
  }

  /** Reads the configured init scripts, once per worker. */
  async load(projectRoot: string): Promise<void> {
    this.projectRoot = projectRoot;
    await this.configured.load(projectRoot);
  }

  /** The checks `e2e doctor` adds for the setup. */
  async doctor(projectRoot: string): Promise<EngineDoctorCheck[]> {
    return await this.configured.doctor(projectRoot);
  }

  /** Forgets what the previous attempt added. */
  startAttempt(): void {
    this.added = [];
  }

  /** Registers the attempt's setup on a user context it just opened, before any tab of it loads a page. */
  async install(connection: BidiConnection, userContext: string): Promise<void> {
    for (const declaration of [...this.configured.forAttempt().map(initScriptPreload), ...this.added]) {
      await connection.send('script.addPreloadScript', { functionDeclaration: declaration, userContexts: [userContext] });
    }
  }

  /** A path a test names, relative to the project root. */
  projectPath(file: string): string {
    return path.resolve(this.projectRoot, file);
  }

  /** `browser.addInitScript`: a script every document of the attempt runs from its next one on. */
  async addInitScript(source: string, operation: OperationContext): Promise<void> {
    await withBudget(operation, 'browser.addInitScript', () => this.addPreload(initScriptPreload(source)));
  }

  /** Adds one preload script to the attempt: on its user context now, and on each one that replaces it. */
  private async addPreload(declaration: string): Promise<void> {
    const userContext = this.host.userContext();
    this.added.push(declaration);
    if (userContext === undefined) return;
    await this.host.connection().send('script.addPreloadScript', { functionDeclaration: declaration, userContexts: [userContext] });
  }
}
