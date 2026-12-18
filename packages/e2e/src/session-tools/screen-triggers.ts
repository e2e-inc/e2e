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

/** A saved route can start a wait during any command in this session. */
export class SessionTriggers {
  private command?: CommandTriggers;

  /** Resolve at invocation. A running trigger then keeps this scope for its entire lifetime. */
  get current(): CommandTriggers {
    return this.command ??= new CommandTriggers('run_code');
  }

  /** Check inside the session queue, including for calls queued before cleanup timed out. */
  async run(timeoutMs: number, call: () => Promise<McpToolResult>): Promise<McpToolResult> {
    if (this.command?.pending) throw cleanupTimeout();
    const phase = new CommandTriggers('run_code');
    this.command = phase;
    let result: McpToolResult;
    let cleanup: CleanupFailure | undefined;
    try {
      result = await call();
    } finally {
      // run_code ends its scope before observing the screen. Other tools can also fire a route.
      if (!phase.over) {
        phase.close();
        cleanup = await phase.settle(timeoutMs);
      }
    }
    if (cleanup === undefined) return result;
    // Keep the action's failure first so the session reports its original error once.
    if (result.isError !== true) throw cleanup.cause;
    return { ...result, content: [...result.content, ...errorResult(cleanup.cause).content] };
  }
}
