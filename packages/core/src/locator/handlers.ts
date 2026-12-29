import { TestError } from '../internal/errors.ts';
import { cancelledError, type Deadline, pollReads, ReadWindow, withAbort, withScopedBudget } from '../internal/time.ts';
import { inOverlayHandler, runOverlayHandler } from '../run/operation-scope.ts';

interface Handler {
  readonly label: string;
  visible(reads: ReadWindow, signal: AbortSignal): Promise<boolean>;
  run(): void | Promise<void>;
}

export class ScreenHandlers {
  private readonly handlers = new Set<Handler>();
  private pending: Promise<void> | undefined;

  get empty(): boolean {
    return this.handlers.size === 0 && this.pending === undefined;
  }

  add(handler: Handler): () => void {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }

  async check(deadline: Deadline, signal: AbortSignal): Promise<void> {
    if (inOverlayHandler() || deadline.expired()) return;
    const pending = this.pending;
    if (pending) {
      return withScopedBudget(deadline.remaining(), signal,
        () => new TestError('ACTION_FAILED', 'Timed out waiting for a screen handler'),
        (scope) => withAbort(pending, scope, cancelledError),
      );
    }
    this.pending = this.dismiss(deadline, signal);
    try {
      await this.pending;
    } finally {
      this.pending = undefined;
    }
  }

  private async dismiss(deadline: Deadline, signal: AbortSignal): Promise<void> {
    for (const handler of this.handlers) {
      const reads = new ReadWindow(deadline);
      if (!(await handler.visible(reads, signal)) || !this.handlers.has(handler)) continue;
      const timeout = () => new TestError('ACTION_FAILED', `screen.addHandler timed out waiting for ${handler.label} to be hidden`);
      if (deadline.expired()) throw timeout();
      await withScopedBudget(deadline.remaining(), signal, timeout, (scope) =>
        withAbort(() => runOverlayHandler(scope, async () => handler.run()), scope, cancelledError),
      );
      await pollReads({
        deadline,
        signal,
        reads,
        negated: true,
        evaluate: (window) => handler.visible(window, signal),
        onTimeout: timeout,
      });
    }
  }
}
