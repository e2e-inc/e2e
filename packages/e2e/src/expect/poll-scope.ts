import { AsyncLocalStorage } from 'node:async_hooks';
import { markAbandonedRejection, relocateStack } from '@e2e-dev/core/lib/internal/abandoned';
import { operationSlot, type OperationScope } from '@e2e-dev/core/lib/internal/operation-owner';
import { screenTriggerTimeout } from '@e2e-dev/core/lib/run/operation-scope';
import { TestError, withHint } from '@e2e-dev/core/lib/internal/errors';

interface RunningPoll {
  readonly triggerTimeout: AbortSignal | undefined;
  readonly label: string;
  readonly stack: string | undefined;
  readonly controller: AbortController;
  promise: Promise<unknown>;
  abandoned: boolean;
}

export class PollScope {
  private readonly running = new Set<RunningPoll>();
  private closed = false;
  private end?: AbortController;

  get endSignal(): AbortSignal {
    this.end ??= new AbortController();
    if (this.closed) this.end.abort();
    return this.end.signal;
  }

  constructor(private readonly owner: string) {}

  get over(): boolean {
    return this.closed;
  }

  track<T>(label: string, stack: string | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const poll: RunningPoll = { label, stack, triggerTimeout: screenTriggerTimeout(), controller: new AbortController(), promise: Promise.resolve(), abandoned: false };
    if (this.closed) this.cancel(poll);
    const promise = (async () => {
      try {
        return await work(poll.controller.signal);
      } catch (cause) {
        if (poll.abandoned) markAbandonedRejection(cause);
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

  close(): TestError | undefined {
    this.closed = true;
    this.end?.abort();
    const polls = [...this.running].filter((poll) => !poll.triggerTimeout?.aborted);
    for (const poll of this.running) this.cancel(poll);
    const [first] = polls;
    if (first === undefined) return undefined;
    const more = polls.length > 1 ? ` and ${polls.length - 1} more` : '';
    const error = new TestError(
      'STEP_NOT_AWAITED',
      withHint(`${this.owner} returned before ${first.label}${more} finished`, 'put `await` in front of every expect.poll, resolves, rejects, and toPass matcher'),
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
}

const slot = operationSlot<PollOwner>();

function storage(): AsyncLocalStorage<PollOwner> {
  const shared = slot.get(globalThis);
  if (shared) return shared;
  const local = new AsyncLocalStorage<PollOwner>();
  slot.set(globalThis, local);
  return local;
}

export function runInPollScope<T>(scope: PollScope | undefined, run: () => T): T {
  return storage().run({ scope }, run);
}

export interface PollLineage {
  run<T>(run: () => T): T;
  handOver(): void;
}

export function pollLineage(options: { readonly outlivesTest?: boolean } = {}): PollLineage {
  const owner: PollOwner = { scope: currentPollScope(), ...(options.outlivesTest === true ? { outlives: true } : {}) };
  return {
    run: (run) => storage().run(owner, run),
    handOver: () => {
      owner.scope = currentPollScope();
    },
  };
}

export function currentPollScope(): PollScope | undefined {
  return slot.get(globalThis)?.getStore()?.scope;
}

export function pollRead<T>(run: () => T, signal: AbortSignal): T {
  const active = storage();
  const owner = active.getStore();
  return active.run({ ...owner, scope: owner?.scope, readSignal: signal }, run);
}

export function outlivesTest(): boolean {
  return slot.get(globalThis)?.getStore()?.outlives === true;
}
