import { TestError } from '../internal/errors.ts';
import { cancelledError, isOperationTimeout, pollReads, type ReadWindow, withAbort, withScopedBudget, withTimeout } from '../internal/time.ts';
import { inOverlayHandler, runOverlayHandler } from '../run/operation-scope.ts';

interface Handler {
  readonly label: string;
  visible(reads: ReadWindow, signal: AbortSignal): Promise<boolean>;
  run(): void | Promise<void>;
}

interface Interrupted {
  readonly error: Error;
  readonly closing: Handler | undefined;
}

class HandlerTimeout extends TestError {
  constructor(handler: Handler) {
    super('ACTION_FAILED', `screen.addHandler timed out waiting for ${handler.label} to be hidden`);
  }
}

async function invoke(handler: Handler, reads: ReadWindow, signal: AbortSignal): Promise<void> {
  const { deadline } = reads;
  if (deadline.expired()) throw new HandlerTimeout(handler);
  const callback = new AbortController();
  const scope = AbortSignal.any([signal, callback.signal]);
  try {
    await withTimeout(
      withAbort(() => runOverlayHandler(scope, async () => handler.run()), scope, cancelledError),
      deadline.remaining(),
      () => new HandlerTimeout(handler),
    );
  } finally {
    callback.abort();
  }
}

function waitForHidden(handler: Handler, reads: ReadWindow, signal: AbortSignal): Promise<void> {
  return pollReads({
    deadline: reads.deadline,
    signal,
    reads,
    negated: true,
    evaluate: (window) => handler.visible(window, signal),
    onTimeout: () => new HandlerTimeout(handler),
  });
}

export class ScreenHandlers {
  private readonly handlers = new Set<Handler>();
  private pending: Promise<Interrupted | undefined> | undefined;

  get empty(): boolean {
    return this.handlers.size === 0 && this.pending === undefined;
  }

  add(handler: Handler): () => void {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }

  async check(reads: ReadWindow, signal: AbortSignal): Promise<void> {
    const { deadline } = reads;
    if (inOverlayHandler() || (deadline.expired() && this.pending === undefined)) return;
    let interrupted: Interrupted | undefined;
    while (this.pending !== undefined) {
      const pending = this.pending;
      const timeout = () => new TestError('ACTION_FAILED', 'Timed out waiting for a screen handler');
      interrupted = await withScopedBudget(deadline.remaining(), signal, timeout,
        (scope) => withAbort(pending, scope, cancelledError),
      );
      if (!interrupted) return;
      if (deadline.expired()) throw timeout();
    }
    this.pending = this.dismiss(reads, signal, interrupted?.closing);
    try {
      const result = await this.pending;
      if (result) throw result.error;
    } finally {
      this.pending = undefined;
    }
  }

  private async dismiss(reads: ReadWindow, signal: AbortSignal, closing: Handler | undefined): Promise<Interrupted | undefined> {
    try {
      do {
        if (closing) await waitForHidden(closing, reads, signal);
        closing = undefined;
        for (const handler of this.handlers) {
          if (!(await handler.visible(reads, signal)) || !this.handlers.has(handler)) continue;
          await invoke(handler, reads, signal);
          closing = handler;
          break;
        }
      } while (closing);
      return undefined;
    } catch (error) {
      const lookupTimedOut = reads.deadline.expired() && isOperationTimeout(error);
      if (closing && lookupTimedOut) return { error: new HandlerTimeout(closing), closing };
      if (error instanceof Error && (signal.aborted || error instanceof HandlerTimeout || lookupTimedOut)) {
        return { error, closing };
      }
      throw error;
    }
  }
}
