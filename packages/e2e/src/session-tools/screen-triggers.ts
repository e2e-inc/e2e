import { InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { withTimeout } from '@e2e-dev/core/lib/internal/time';
import { PollScope } from '../expect/poll-scope.ts';
import { errorResult, type McpToolResult } from './tools.ts';

type CleanupFailure = { readonly cause: unknown };

function cleanupTimeout(): InfrastructureError {
  return new InfrastructureError('CLEANUP_TIMEOUT', 'a screen trigger is still cleaning up; wait for it to finish or close the session');
}

class CommandTriggers extends PollScope {
  private readonly actions = new Set<Promise<unknown>>();

  get pending(): boolean {
    return this.actions.size > 0;
  }

  trackTriggerAction(work: Promise<unknown>): void {
    this.actions.add(work);
    const done = (): void => { this.actions.delete(work); };
    void work.then(done, done);
  }

  private async drain(): Promise<void> {
    while (this.pending) await Promise.allSettled(this.actions);
  }

  settle(timeoutMs: number): Promise<CleanupFailure | undefined> | undefined {
    if (!this.pending) return undefined;
    return withTimeout(this.drain(), timeoutMs, cleanupTimeout).then(() => undefined, (cause: unknown) => ({ cause }));
  }
}

export class SessionTriggers {
  private phase?: CommandTriggers;
  private running = false;

  get current(): CommandTriggers {
    if (!this.phase || (!this.running && this.phase.over && !this.phase.pending)) {
      this.phase = new CommandTriggers('run_code');
    }
    return this.phase;
  }

  async run(timeoutMs: number, call: () => Promise<McpToolResult>, overdue: (cleanup: unknown) => void): Promise<McpToolResult> {
    const previous = this.phase;
    if (previous?.over && previous.pending) throw cleanupTimeout();
    this.running = true;
    try {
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
      if (!phase.over) {
        phase.close();
        cleanup = await phase.settle(timeoutMs);
      }
      if (threw && cleanup !== undefined) overdue(cleanup.cause);
    }
    if (cleanup === undefined) return result;
    if (result.isError !== true) throw cleanup.cause;
    return { ...result, content: [...result.content, ...errorResult(cleanup.cause).content] };
  }
}
