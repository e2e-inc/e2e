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
  private dismissals = 0;
  private pending: Promise<Interrupted | undefined> | undefined;

  get empty(): boolean {
    return this.handlers.size === 0 && this.pending === undefined;
  }

  add(handler: Handler): () => void {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }

  async check(reads: ReadWindow, signal: AbortSignal): Promise<void> {
    if (inOverlayHandler()) return;
    let closing: Handler | undefined;
    for (;;) {
      const pending = this.pending;
      if (pending) {
        const interrupted = await withScopedBudget(reads.deadline.remaining(), signal,
          () => new TestError('ACTION_FAILED', 'Timed out waiting for a screen handler'),
          (scope) => withAbort(pending, scope, cancelledError),
        );
        closing = interrupted?.closing;
        continue;
      }
      const before = this.dismissals;
      const handler = closing ?? await this.visible(reads, signal);
      if (before !== this.dismissals) continue;
      if (!handler) return;
      this.dismissals++;
      this.pending = this.dismiss(handler, closing !== undefined, reads, signal);
      try {
        const result = await this.pending;
        if (result) throw result.error;
      } finally {
        this.pending = undefined;
      }
      closing = undefined;
    }
  }

  private async visible(reads: ReadWindow, signal: AbortSignal): Promise<Handler | undefined> {
    for (const handler of this.handlers) {
      if (await handler.visible(reads, signal) && this.handlers.has(handler)) return handler;
    }
    return undefined;
  }

  private async dismiss(handler: Handler, closing: boolean, reads: ReadWindow, signal: AbortSignal): Promise<Interrupted | undefined> {
    try {
      if (!closing) await invoke(handler, reads, signal);
      closing = true;
      await waitForHidden(handler, reads, signal);
      return undefined;
    } catch (error) {
      const timedOut = reads.deadline.expired() && isOperationTimeout(error);
      if (closing && timedOut) return { error: new HandlerTimeout(handler), closing: handler };
      if (error instanceof Error && (signal.aborted || error instanceof HandlerTimeout || timedOut)) {
        return { error, closing: closing ? handler : undefined };
      }
      throw error;
    }
  }
}
