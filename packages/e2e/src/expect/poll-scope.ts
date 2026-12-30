import { AsyncLocalStorage } from 'node:async_hooks';
import { markAbandonedRejection, relocateStack } from '@e2e-dev/core/lib/internal/abandoned';
import { operationSlot, readSignal, type OperationScope } from '@e2e-dev/core/lib/run/operation-scope';
import { isE2EError, TestError, withHint } from '@e2e-dev/core/lib/internal/errors';
export { withReadSignal as pollRead } from '@e2e-dev/core/lib/run/operation-scope';

interface RunningPoll {
  readonly owner: PollOwner | undefined;
  readonly label: string;
  readonly stack: string | undefined;
  readonly controller: AbortController;
  promise: Promise<unknown>;
  abandoned: boolean;
}

export class PollScope {
  private readonly running = new Set<RunningPoll>();
  private readonly cleanups = new Set<Promise<unknown>>();
  private closed = false;

  constructor(private readonly owner: string) {}

  get over(): boolean {
    return this.closed;
  }

  track<T>(label: string, stack: string | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const poll: RunningPoll = { label, stack, owner: slot.get(globalThis)?.getStore(), controller: new AbortController(), promise: Promise.resolve(), abandoned: false };
    if (this.closed) this.cancel(poll);
    const promise = (async () => {
      try {
        return await work(poll.controller.signal);
      } catch (cause) {
        const interrupted = poll.owner?.fixture?.wait !== undefined && isE2EError(cause) && cause.code === 'CANCELLED';
        if (poll.abandoned || interrupted) markAbandonedRejection(cause);
        throw cause;
      } finally {
        this.running.delete(poll);
      }
    })();
    poll.promise = promise;
    if (poll.abandoned) promise.catch(() => undefined);
    else this.running.add(poll);
    return promise;
  }

  holdForCleanup(work: Promise<unknown>): void {
    this.cleanups.add(work);
  }

  async settle(): Promise<void> {
    await Promise.allSettled(this.cleanups);
  }

  close(): TestError | undefined {
    this.closed = true;
    const polls = [...this.running];
    const unfinished = polls.filter((poll) => poll.owner?.fixture?.wait === undefined);
    for (const poll of polls) this.cancel(poll);
    const [first] = unfinished;
    if (first === undefined) return undefined;
    const more = unfinished.length > 1 ? ` and ${unfinished.length - 1} more` : '';
    const error = new TestError(
      'STEP_NOT_AWAITED',
      withHint(`${this.owner} returned before ${first.label}${more} finished`, 'put `await` in front of every expect.poll, resolves, rejects, toPass, and toPassVideoReview matcher'),
    );
    relocateStack(error, first.stack);
    return error;
  }

  private cancel(poll: RunningPoll): void {
    this.running.delete(poll);
    poll.abandoned = true;
    poll.promise.catch(() => undefined);
    poll.controller.abort();
  }
}

interface PollOwner extends OperationScope {
  scope: PollScope | undefined;
  fixture?: NonNullable<OperationScope['fixture']>;
}

const slot = operationSlot<PollOwner>();

function storage(): AsyncLocalStorage<PollOwner> {
  const shared = slot.get(globalThis);
  if (shared) return shared;
  const local = new AsyncLocalStorage<PollOwner>();
  slot.set(globalThis, local);
  return local;
}

export function runInPollScope<T>(scope: PollScope, run: () => T): T {
  return storage().run({ scope }, run);
}

export interface PollLineage {
  run<T>(run: () => T): T;
  interrupt(wait: Promise<void>): void;
  readonly finishSetup: () => void;
  readonly dispose: () => void;
  handOver(signal?: AbortSignal): void;
}

export function pollLineage(options: { readonly outlivesTest?: boolean; readonly sessionSignal?: AbortSignal | undefined } = {}): PollLineage {
  const setup = new AbortController();
  let followed: AbortSignal | undefined;
  const abort = (): void => setup.abort();
  const follow = (signal?: AbortSignal): void => {
    if (signal?.aborted) return abort();
    followed = signal;
    followed?.addEventListener('abort', abort, { once: true });
  };
  const fixture: NonNullable<OperationScope['fixture']> = { session: options.sessionSignal, signal: setup.signal };
  const owner: PollOwner = { scope: currentPollScope(), ...(options.outlivesTest === true ? { outlives: true } : { fixture }) };
  return {
    run: (run) => storage().run(owner, run),
    dispose: () => followed?.removeEventListener('abort', abort),
    interrupt: (wait) => {
      fixture.wait = wait;
    },
    finishSetup: () => {
      if (owner.fixture === undefined) return;
      delete owner.fixture;
      follow(fixture.session);
    },
    handOver: (signal) => {
      owner.scope = currentPollScope();
      if (fixture.wait === undefined) return;
      delete fixture.wait;
      fixture.signal = signal;
      follow(signal);
    },
  };
}

export function currentPollScope(): PollScope | undefined {
  return slot.get(globalThis)?.getStore()?.scope;
}

const forbiddenRead = Symbol.for('e2e.forbiddenRead.v1');

export function requireOutsideRead(operation: string): void {
  if (readSignal() === undefined) return;
  const message = `${operation} cannot run inside toPass or expect.poll. Run it once after the retry.`;
  throw Object.assign(new TestError('INVALID_ARGUMENT', message), { [forbiddenRead]: true });
}

export function isForbiddenRead(error: unknown): boolean {
  return error instanceof Error && forbiddenRead in error && error[forbiddenRead] === true;
}

export function outlivesTest(): boolean {
  return slot.get(globalThis)?.getStore()?.outlives === true;
}
