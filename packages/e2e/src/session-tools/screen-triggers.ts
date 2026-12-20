import { InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { withTimeout } from '@e2e-dev/core/lib/internal/time';
import { PollScope } from '../expect/poll-scope.ts';
import { errorResult, type McpToolResult } from './tools.ts';

type CleanupFailure = { readonly cause: unknown };

/** A command may stop waiting for the driver before the driver releases the app. */
function cleanupTimeout(): InfrastructureError {
  return new InfrastructureError('CLEANUP_TIMEOUT', 'a screen trigger is still cleaning up; wait for it to finish or close the session');
}

/** Track the underlying operations, never an arbitrary callback that may not return. */
class CommandTriggers extends PollScope {
  private readonly actions = new Set<Promise<unknown>>();

  /** Whether a driver operation still owns the app. */
  get pending(): boolean {
    return this.actions.size > 0;
  }

  /** Keep tracking an operation even when the public step rejects first. */
  trackTriggerAction(work: Promise<unknown>): void {
    this.actions.add(work);
    const done = (): void => { this.actions.delete(work); };
    void work.then(done, done);
  }

  /** A late open can start a close while the command is already waiting. */
  private async drain(): Promise<void> {
    while (this.pending) await Promise.allSettled(this.actions);
  }

  /** Limit the wait for cleanup without forgetting operations that are still running. */
  settle(timeoutMs: number): Promise<CleanupFailure | undefined> | undefined {
    if (!this.pending) return undefined;
    return withTimeout(this.drain(), timeoutMs, cleanupTimeout).then(() => undefined, (cause: unknown) => ({ cause }));
  }
}

/** A saved handler can start a screen wait during a command or between commands. */
export class SessionTriggers {
  private phase?: CommandTriggers;
  private running = false;

  /** Never reopen an ended command or let a new wait bypass overdue cleanup. */
  get current(): CommandTriggers {
    if (!this.phase || (!this.running && this.phase.over && !this.phase.pending)) {
      this.phase = new CommandTriggers('run_code');
    }
    return this.phase;
  }

  /**
   * Check inside the session queue, including for calls queued before cleanup timed out.
   * `overdue` gets the cleanup failure a call that throws would otherwise hide.
   */
  async run(timeoutMs: number, call: () => Promise<McpToolResult>, overdue: (cleanup: unknown) => void): Promise<McpToolResult> {
    const previous = this.phase;
    if (previous?.over && previous.pending) throw cleanupTimeout();
    this.running = true;
    try {
      // A wait started between commands can have input in flight when the next call arrives.
      if (previous && !previous.over) {
        previous.close();
        const cleanup = await previous.settle(timeoutMs);
        if (cleanup) throw cleanup.cause;
      }
      this.phase = new CommandTriggers('run_code');
      return await this.invoke(this.phase, timeoutMs, call, overdue);
    } finally {
      this.running = false;
    }
  }

  /** Close a command's triggers before another call can use the session. */
  private async invoke(
    phase: CommandTriggers,
    timeoutMs: number,
    call: () => Promise<McpToolResult>,
    overdue: (cleanup: unknown) => void,
  ): Promise<McpToolResult> {
    let result: McpToolResult;
    let cleanup: CleanupFailure | undefined;
    let threw = false;
    try {
      result = await call();
    } catch (failure) {
      threw = true;
      throw failure;
    } finally {
      // run_code ends its scope before observing the screen. Other tools can also fire a route.
      if (!phase.over) {
        phase.close();
        cleanup = await phase.settle(timeoutMs);
      }
      // The call still rejects with its own failure, so the caller adds this one to the reply.
      if (threw && cleanup !== undefined) overdue(cleanup.cause);
    }
    if (cleanup === undefined) return result;
    // Keep the action's failure first so the session reports its original error once.
    if (result.isError !== true) throw cleanup.cause;
    return { ...result, content: [...result.content, ...errorResult(cleanup.cause).content] };
  }
}
