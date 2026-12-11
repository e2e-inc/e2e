import { EngineError } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { NavigationWatch } from '../../src/action-settle.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';

/** A connection whose browser answers every command and sends the events a test emits. */
function fakeConnection() {
  let receive: (message: string) => void = () => undefined;
  const transport: BidiTransport = {
    send: (text) => {
      const { id } = JSON.parse(text) as { id: number };
      queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: {} })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return {
    connection: new BidiConnection(transport),
    emit: (method: string, params: Record<string, unknown>) => receive(JSON.stringify({ type: 'event', method, params })),
  };
}

const navigation = (context: string, id: string) => ({ context, navigation: id, timestamp: 0, url: 'https://example.test/next' });

async function watched() {
  const fake = fakeConnection();
  const watch = new NavigationWatch();
  await watch.follow(fake.connection);
  return { ...fake, watch };
}

describe('the wait after an agent action', () => {
  it('ends after the grace when no navigation starts', async () => {
    const { watch } = await watched();
    const began = Date.now();
    await watch.settle('tab', watch.mark(), 30, 5_000, new AbortController().signal);
    expect(Date.now() - began).toBeGreaterThanOrEqual(25);
    expect(Date.now() - began).toBeLessThan(1_000);
  });

  it('fails at once when the step was cancelled before the wait for a navigation started', async () => {
    const { watch, emit } = await watched();
    const since = watch.mark();
    emit('browsingContext.navigationStarted', navigation('tab', 'n1'));
    const cancelled = new AbortController();
    cancelled.abort();
    const began = Date.now();
    await expect(watch.settle('tab', since, 10, 5_000, cancelled.signal)).rejects.toThrow();
    expect(Date.now() - began).toBeLessThan(1_000);
  });

  it('waits for the DOM of a navigation the action started, past the grace', async () => {
    const { watch, emit } = await watched();
    const since = watch.mark();
    emit('browsingContext.navigationStarted', navigation('tab', 'n1'));
    let done = false;
    const settled = watch.settle('tab', since, 10, 5_000, new AbortController().signal).then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(done).toBe(false);
    emit('browsingContext.domContentLoaded', navigation('tab', 'n1'));
    await settled;
    expect(done).toBe(true);
  });

  it('waits for a navigation that starts within the grace, and for the one that replaces it', async () => {
    const { watch, emit } = await watched();
    const since = watch.mark();
    let done = false;
    const settled = watch.settle('tab', since, 200, 5_000, new AbortController().signal).then(() => {
      done = true;
    });
    setTimeout(() => emit('browsingContext.navigationStarted', navigation('tab', 'n1')), 10);
    setTimeout(() => emit('browsingContext.navigationStarted', navigation('tab', 'n2')), 20);
    setTimeout(() => emit('browsingContext.domContentLoaded', navigation('tab', 'n1')), 30);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(done).toBe(false);
    emit('browsingContext.navigationFailed', navigation('tab', 'n2'));
    await settled;
  });

  it("ignores another tab's navigation and one that started before the action", async () => {
    const { watch, emit } = await watched();
    emit('browsingContext.navigationStarted', navigation('tab', 'old'));
    const since = watch.mark();
    emit('browsingContext.navigationStarted', navigation('other', 'n1'));
    const began = Date.now();
    await watch.settle('tab', since, 20, 5_000, new AbortController().signal);
    expect(Date.now() - began).toBeLessThan(1_000);
  });

  it('gives up at the time limit', async () => {
    const { watch, emit } = await watched();
    const since = watch.mark();
    emit('browsingContext.navigationStarted', navigation('tab', 'n1'));
    const began = Date.now();
    await watch.settle('tab', since, 10, 80, new AbortController().signal);
    expect(Date.now() - began).toBeLessThan(1_000);
  });

  it('rejects with a cancellation when the step is cancelled', async () => {
    const { watch, emit } = await watched();
    const since = watch.mark();
    emit('browsingContext.navigationStarted', navigation('tab', 'n1'));
    const stop = new AbortController();
    const settled = watch.settle('tab', since, 10, 5_000, stop.signal);
    stop.abort();
    await expect(settled).rejects.toMatchObject({ code: expect.any(String) });
  });

  it('resolves cleanly when the signal aborts at the call deadline after input already landed', async () => {
    const { watch, emit } = await watched();
    const since = watch.mark();
    emit('browsingContext.navigationStarted', navigation('tab', 'n1'));
    const deadline = new AbortController();
    const settled = watch.settle('tab', since, 10, 5_000, deadline.signal);
    deadline.abort(new EngineError('OPERATION_TIMEOUT', 'the operation exceeded its 100ms budget', { retryable: false }));
    await expect(settled).resolves.toBeUndefined();

    // Also resolves immediately when the deadline already expired before settle began.
    await expect(watch.settle('tab', since, 10, 5_000, deadline.signal)).resolves.toBeUndefined();
  });
});
