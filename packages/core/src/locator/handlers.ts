import { asEngineError, hasCause, TestError } from '../internal/errors.ts';
import { cancelledError, isOperationTimeout, pollReads, type ReadWindow, withAbort, withScopedBudget, withTimeout } from '../internal/time.ts';
import { inOverlayHandler, runOverlayHandler } from '../run/operation-scope.ts';

function mayHaveCommitted(cause: unknown): boolean {
  return hasCause(cause, (error) => asEngineError(error)?.code === 'ACTION_MAY_HAVE_COMMITTED');
}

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
  constructor(waitingFor: string) {
    super('ACTION_FAILED', `screen.addHandler timed out waiting for ${waitingFor}`);
  }

  static hidden(handler: Handler): HandlerTimeout {
    return new HandlerTimeout(`${handler.label} to be hidden`);
  }
}

async function invoke(handler: Handler, reads: ReadWindow, signal: AbortSignal, cut: Promise<unknown>[]): Promise<void> {
  const { deadline } = reads;
  if (deadline.expired()) throw HandlerTimeout.hidden(handler);
  const callback = new AbortController();
  const scope = AbortSignal.any([signal, callback.signal]);
  const running = new Set<Promise<unknown>>();
  scope.addEventListener('abort', () => { cut.push(...running); }, { once: true });
  try {
    await withTimeout(
      withAbort(() => runOverlayHandler(scope, running, async () => handler.run()), scope, cancelledError),
      deadline.remaining(),
      () => new HandlerTimeout(`the callback for ${handler.label} to finish`),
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
    onTimeout: () => HandlerTimeout.hidden(handler),
  });
}

export class ScreenHandlers {
  private readonly handlers = new Set<Handler>();
  private readonly failures = new WeakSet<Error>();
  private readonly lastCheck = new WeakMap<ReadWindow, object>();
  private current: { dismissal?: Promise<Interrupted | undefined> } = {};

  get empty(): boolean {
    return this.handlers.size === 0 && this.current.dismissal === undefined;
  }

  failed(cause: unknown): boolean {
    return cause instanceof HandlerTimeout || (cause instanceof Error && this.failures.has(cause));
  }

  add(handler: Handler): () => void {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }

  async check(reads: ReadWindow, signal: AbortSignal): Promise<boolean> {
    if (inOverlayHandler()) return false;
    const initial = this.lastCheck.get(reads) ?? this.current;
    let closing: Handler | undefined;
    for (;;) {
      const check = this.current;
      const handler = check.dismissal === undefined ? closing ?? await this.visible(reads, signal) : undefined;
      const pending = check.dismissal;
      if (pending !== undefined) {
        const interrupted = await withScopedBudget(reads.deadline.remaining(), signal,
          () => new HandlerTimeout('another screen handler'),
          (scope) => withAbort(pending, scope, cancelledError),
        );
        closing = interrupted?.closing;
        continue;
      }
      if (!handler) {
        this.lastCheck.set(reads, this.current);
        return this.current !== initial;
      }
      const cut: Promise<unknown>[] = [];
      const dismissing = this.dismiss(handler, closing !== undefined, reads, signal, cut);
      const release = (): void => { this.current = {}; };
      check.dismissal = this.settled(handler, dismissing, cut);
      const released = check.dismissal.then(release, release);
      const result = await dismissing;
      if (result) throw result.error;
      await released;
      closing = undefined;
    }
  }

  private async visible(reads: ReadWindow, signal: AbortSignal): Promise<Handler | undefined> {
    for (const handler of this.handlers) {
      if (await handler.visible(reads, signal) && this.handlers.has(handler)) return handler;
    }
    return undefined;
  }

  private async settled(handler: Handler, dismissing: Promise<Interrupted | undefined>, cut: readonly Promise<unknown>[]): Promise<Interrupted | undefined> {
    const interrupted = await dismissing;
    if (interrupted === undefined) return undefined;
    let sent = false;
    for (const input of await Promise.allSettled(cut)) {
      if (input.status === 'fulfilled') {
        sent = true;
      } else if (mayHaveCommitted(input.reason)) {
        if (input.reason instanceof Error) this.failures.add(input.reason);
        throw input.reason;
      }
    }
    return sent ? { ...interrupted, closing: handler } : interrupted;
  }

  private async dismiss(handler: Handler, closing: boolean, reads: ReadWindow, signal: AbortSignal, cut: Promise<unknown>[]): Promise<Interrupted | undefined> {
    try {
      if (!closing) await invoke(handler, reads, signal, cut);
      closing = true;
      await waitForHidden(handler, reads, signal);
      return undefined;
    } catch (error) {
      if (error instanceof Error) this.failures.add(error);
      if (mayHaveCommitted(error)) throw error;
      const timedOut = (reads.deadline.expired() || reads.cutOff(error)) && isOperationTimeout(error);
      if (closing && timedOut) return { error: HandlerTimeout.hidden(handler), closing: handler };
      if (error instanceof Error && (signal.aborted || error instanceof HandlerTimeout || timedOut)) {
        return { error, closing: closing ? handler : undefined };
      }
      throw error;
    }
  }
}
