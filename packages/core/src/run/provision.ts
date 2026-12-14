/** Provision engine resources for one or more runtimes. */
import { engineApp } from '../config/app.ts';
import type { ResolvedTarget } from '../config/resolve.ts';
import { EngineError } from '../engine/contract.ts';
import type { EngineDisposeOptions } from '../engine/index.ts';
import { InfrastructureError, translateProvisioningError } from '../internal/errors.ts';
import { Deadline, MAX_TIMER_MS } from '../internal/time.ts';

export interface PrepareScope {
  readonly runId: string;
  /** The config's directory, where an engine resolves a relative option (a build path). */
  readonly projectRoot: string;
  readonly signal: AbortSignal;
  /** Whether the run asked for a visible surface, so a hook provisions for the browser it will launch. */
  readonly headed: boolean;
  /** Where a hook's progress lines go, under the target they concern. */
  readonly notice: (targetName: string, line: string) => void;
}

export interface PreparedDisposeScope {
  /** The cleanup budget every prepared target shares. */
  readonly timeoutMs: number;
  /** Takes every failure; none skips another target's release. */
  readonly onFailure: (cause: unknown) => void;
}

/** What `Engine.prepare` provisioned for one target, kept until the run ends. */
interface PreparedTarget {
  readonly target: ResolvedTarget;
  dispose(options: EngineDisposeOptions): Promise<void>;
}

/**
 * The prepare/dispose pairing of a run or a standalone attempt, in one place:
 * every target whose `prepare` returned a `dispose` gets it called, whatever
 * happened in between. A `prepare` that throws part-way rolls back its own
 * partial leases. Both entry points hold one of these instead of re-deriving
 * the protocol.
 */
export class PreparedEngines {
  private readonly prepared: PreparedTarget[] = [];

  /** Reserve resources, retaining cleanup even when a returned resource is invalid. */
  async prepare(target: ResolvedTarget, demand: number, scope: PrepareScope): Promise<readonly unknown[] | undefined> {
    const engine = target.engine;
    if (engine.prepare === undefined) return undefined;
    const label = ` while preparing engine ${engine.name} for target "${target.name}"`;
    let result: unknown;
    try {
      result = await engine.prepare({
        runId: scope.runId,
        targetName: target.name,
        app: engineApp(target.app),
        projectRoot: scope.projectRoot,
        headed: scope.headed,
        demand,
        signal: scope.signal,
        onEvent: (event) => scope.notice(target.name, event.message),
      });
    } catch (cause) {
      throw translateProvisioningError(cause, label);
    }
    const { dispose, resources, problem } = parsePrepareResult(result, demand);
    // Registered before any problem is thrown: what the hook provisioned is in `prepared`, which the run disposes.
    if (dispose !== undefined) this.prepared.push({ target, dispose });
    if (problem !== undefined) throw translateProvisioningError(new EngineError('ENGINE_FAILURE', problem, { retryable: false }), label);
    return resources;
  }

  /**
   * Disposes what every prepared target provisioned, all at once under one
   * cleanup deadline: releases are independent, and a run should not wait
   * one budget per target. Each is never cancelled by an interrupt; its
   * signal aborts at the deadline, and one that ignores it is abandoned with
   * `CLEANUP_TIMEOUT` shortly after.
   */
  async dispose(scope: PreparedDisposeScope): Promise<void> {
    const deadline = new Deadline(scope.timeoutMs);
    await Promise.all(
      this.prepared.splice(0).map(async ({ target, dispose }) => {
        const label = `releasing what engine ${target.engine.name} prepared for target "${target.name}"`;
        try {
          const timeoutMs = deadline.remaining();
          await disposeWithin(timeoutMs, label, (signal) => dispose({ signal, timeoutMs }));
        } catch (cause) {
          scope.onFailure(translateProvisioningError(cause, ` while ${label}`));
        }
      }),
    );
  }
}

/** How long a `dispose` whose signal aborted at the deadline gets to settle with its own failure. */
const DISPOSE_GRACE_MS = 100;

/**
 * Runs `run` with a signal that aborts after `timeoutMs`, or as soon as
 * `run` rejects so work it started beside the failure stops. A `run` that
 * settles on the abort reports its own failure (the leases still pending,
 * say); one that ignores it is abandoned with `CLEANUP_TIMEOUT` once
 * `DISPOSE_GRACE_MS` more have passed.
 */
async function disposeWithin(timeoutMs: number, label: string, run: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const budget = new AbortController();
  // A `then`, so a `run` that throws before its first await is a rejection like any other.
  const running = Promise.resolve().then(() => run(budget.signal));
  running.catch(() => budget.abort());
  if (timeoutMs === Number.POSITIVE_INFINITY) return running;
  const timedOut = (): InfrastructureError => new InfrastructureError('CLEANUP_TIMEOUT', `${label} timed out`);
  let timer: NodeJS.Timeout | undefined;
  const abandoned = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // The reason a cooperative `run` rethrows (`signal.throwIfAborted()`), so it reports the timeout too.
      budget.abort(timedOut());
      timer = setTimeout(() => reject(timedOut()), DISPOSE_GRACE_MS);
    }, Math.min(timeoutMs, MAX_TIMER_MS));
  });
  try {
    await Promise.race([running, abandoned]);
  } finally {
    clearTimeout(timer);
    // Abandoned when the grace ran out: its late failure is nobody's to report.
    running.catch(() => undefined);
  }
}

/** What one `prepare` returned, read field by field: its `dispose` bound to it, its resources, or what is wrong with them. */
interface ParsedPrepareResult {
  readonly dispose?: PreparedTarget['dispose'];
  readonly resources?: readonly unknown[];
  readonly problem?: string;
}

/**
 * Reads `{ resources?, dispose? }` off what an engine's `prepare` returned.
 * A `dispose` is kept whatever else is wrong, so what the hook provisioned
 * is still released.
 */
function parsePrepareResult(result: unknown, demand: number): ParsedPrepareResult {
  if (result === undefined) return {};
  const shape = 'prepare() must return { resources?, dispose? }, resources an array';
  if (typeof result !== 'object' || result === null) return { problem: shape };
  const { resources, dispose: hook } = result as { readonly resources?: unknown; readonly dispose?: unknown };
  const kept = typeof hook === 'function' ? { dispose: (options: EngineDisposeOptions) => (hook as PreparedTarget['dispose']).call(result, options) } : {};
  if ((hook !== undefined && typeof hook !== 'function') || (resources !== undefined && !Array.isArray(resources))) return { ...kept, problem: shape };
  const unknown = Object.keys(result).find((key) => key !== 'resources' && key !== 'dispose');
  if (unknown !== undefined) return { ...kept, problem: `prepare() returned unknown field "${unknown}". Return reservations in resources` };
  if (resources === undefined) return kept;
  if (resources.length === 0 && demand > 0) return { ...kept, problem: 'prepare() returned no resources to start a runtime with' };
  return { ...kept, resources };
}
