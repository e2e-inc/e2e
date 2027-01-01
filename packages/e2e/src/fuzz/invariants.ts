import type { AgentContext } from '@e2e-dev/core/lib/agent/invocation';
import { maskClocks, type SemanticAgentObservation } from '@e2e-dev/core/lib/agent/observation';
import { isPendingFailure } from '@e2e-dev/core/lib/engine/pending-errors';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { asEngineError, errorMessage, hasCause, isE2EError, recordedText } from '@e2e-dev/core/lib/internal/errors';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { cancelledError, pollReads, withAbort } from '@e2e-dev/core/lib/internal/time';
import { isRuntimeSkip } from '../internal/skip.ts';
import { durationMs } from './duration.ts';
import type { FuzzFailure, FuzzFixtures, FuzzInvariants, WebScreen } from './types.ts';

type Indicator = 'progressbar' | 'aria-busy';

interface Page {
  readonly tree: SemanticNode;
  readonly location?: string | undefined;
}

function loading(node: SemanticNode): Indicator | undefined {
  if (node.states?.hidden || node.framePath?.length) return undefined;
  if (node.role === 'progressbar') return 'progressbar';
  let busy = node.attributes?.['aria-busy']?.toLowerCase() === 'true';
  for (const child of node.children ?? []) {
    const indicator = loading(child);
    if (indicator === 'progressbar') return indicator;
    busy ||= indicator === 'aria-busy';
  }
  return busy ? 'aria-busy' : undefined;
}

export class InvariantChecks {
  private readonly watch = new AbortController();
  private readonly loadingMs: number;
  private reported: FuzzFailure | undefined;
  private actionStartedAt = Date.now();
  needsRefresh = false;

  constructor(
    private readonly options: FuzzInvariants,
    private readonly fixtures: FuzzFixtures,
    private readonly runtime: AgentContext,
  ) {
    this.loadingMs = options.noStuckLoading === false ? 0 : durationMs(options.noStuckLoading ?? '5s');
    const { app } = fixtures;
    const { session } = runtime.engine;
    const errors = (options.noCrash ?? session.reportsErrors) ? app.errors.watch() : undefined;
    const logs = (options.noConsoleErrors ?? session.reportsLogs) ? app.logs.watch() : undefined;
    const { signal } = this.watch;
    errors?.subscribe(({ name, message, stack }) => {
      const frame = stack.split('\n').find((line) => line.trimStart().startsWith('at '));
      this.report('noCrash', [name, message].filter(Boolean).join(': '), frame);
    }, { signal });
    logs?.subscribe(({ level, text, location }) => {
      if (level === 'error') this.report('noConsoleErrors', text, JSON.stringify(location));
    }, { signal });
  }

  beginAction(): void {
    this.actionStartedAt = Date.now();
  }

  private report(kind: 'noCrash' | 'noConsoleErrors', message: string, source?: string): void {
    this.reported ??= { ...this.failure(kind, message, source), observedAfterMs: Date.now() - this.actionStartedAt };
  }

  close(): void {
    this.watch.abort();
  }

  crash(cause: unknown): FuzzFailure | undefined {
    if (this.runtime.engine.signal.aborted) return undefined;
    if (this.reported) return this.reported;
    if (this.options.noCrash === false) return undefined;
    const crashed = hasCause(cause, (error) => {
      const engine = asEngineError(error);
      return engine !== undefined && (engine.code === 'ENGINE_FAILURE' || engine.code === 'ACTION_MAY_HAVE_COMMITTED') &&
        /\bthe (?:page|frame ".+") crashed\b/.test(engine.message);
    });
    return crashed ? this.failure('noCrash', 'The browser page or frame crashed') : undefined;
  }

  async check(observation: SemanticAgentObservation, expectedBackUrl?: string): Promise<FuzzFailure | undefined> {
    this.needsRefresh = false;
    if (this.reported) return this.reported;
    let page: Page = observation;
    if (this.options.backGoesBack && expectedBackUrl !== undefined && page.location !== expectedBackUrl) {
      page = await this.waitFor(page, this.runtime.engine.assertionTimeout, (current) => current.location === expectedBackUrl);
      if (this.reported) return this.reported;
      if (page.location !== expectedBackUrl) {
        const message = `Back opened ${page.location ?? 'an unknown URL'} instead of ${expectedBackUrl}`;
        return { ...this.failure('backGoesBack', message), expectedUrl: this.runtime.redact(expectedBackUrl) };
      }
    }
    if (this.loadingMs > 0 && await this.indicator(page.tree)) {
      page = await this.waitFor(page, this.loadingMs, async (current) => await this.indicator(current.tree) === undefined);
      if (this.reported) return this.reported;
      const stuck = await this.indicator(page.tree);
      if (stuck) {
        return {
          ...this.failure('noStuckLoading', `${stuck} persisted for ${this.loadingMs} ms`, observation.path),
          timeoutMs: this.loadingMs,
          ...(stuck === 'aria-busy' ? { busyAttribute: true } : {}),
        };
      }
    }
    try {
      if (this.options.custom) await withAbort(Promise.resolve(this.options.custom(this.fixtures)), this.runtime.engine.signal, cancelledError);
    } catch (cause) {
      if (this.runtime.engine.signal.aborted || isPendingFailure(cause) || isRuntimeSkip(cause)) throw cause;
      if (asEngineError(cause) || (isE2EError(cause) && cause.code !== 'ASSERTION_FAILED')) throw cause;
      return this.reported ?? this.failure('custom', errorMessage(cause));
    }
    return this.reported;
  }

  private async indicator(tree: SemanticNode): Promise<Indicator | undefined> {
    const indicator = loading(tree);
    if (indicator) return indicator;
    const screen: WebScreen = this.fixtures.screen;
    const busy = screen.locator?.('[aria-busy="true" i]');
    if (!busy) return undefined;
    for (const node of await busy.all()) {
      if (await node.isVisible()) return 'aria-busy';
    }
    return undefined;
  }

  private failure(kind: FuzzFailure['kind'], text: string, source = ''): FuzzFailure {
    const message = recordedText(text, this.runtime.redact, 2048);
    const origin = this.runtime.engine.session.baseUrl?.origin;
    const identity = JSON.stringify([kind, maskClocks(message), this.runtime.redact(source)]);
    const signature = sha256Hex(origin ? identity.replaceAll(origin, '<app>') : identity);
    return { kind, message, signature };
  }

  private async waitFor(initial: Page, timeoutMs: number, done: (page: Page) => boolean | Promise<boolean>): Promise<Page> {
    this.needsRefresh = true;
    const engine = this.runtime.engine.forAgent();
    const deadline = engine.deadline(timeoutMs);
    const expired = new Error('Fuzz invariant timed out');
    let page = initial;
    let readError: Error | undefined;
    try {
      await pollReads({
        deadline,
        reads: engine.reads(deadline),
        signal: engine.signal,
        negated: false,
        evaluate: async (reads) => {
          if (this.reported) return true;
          const current = await reads.read((ms) => engine.session.observe(engine.readOperation(ms))).catch((cause: unknown) => {
            if (!(cause instanceof Error) || !asEngineError(cause)?.retryable) throw cause;
            readError = cause;
            return undefined;
          });
          if (current?.kind !== 'semantic') return undefined;
          readError = undefined;
          page = { tree: current.tree, location: current.location === undefined ? undefined : this.runtime.redact(current.location) };
          return done(page);
        },
        onTimeout: () => readError ?? expired,
      });
    } catch (cause) {
      if (cause !== expired) throw cause;
    }
    return page;
  }
}
