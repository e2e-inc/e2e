/**
 * The transport that outlives its link: a dropped link fails what was in
 * flight, the next command opens a new link, the session's state is sent on
 * it again, and ids the new link gives back are mapped to the ones the
 * engine holds.
 */

import { EngineError, type EngineCall } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { withBudget } from '../../src/budget.ts';
import { BidiClosedError, BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { ReconnectingTransport, type BidiLink } from '../../src/protocol/reconnect.ts';

/**
 * A link to a fake browser that numbers what it adds per link, holds back
 * commands named in `hold`, and can be dropped. `before` runs as each
 * command arrives, ahead of its response, as a browser sends an event first.
 */
function fakeLink(name: string, hold: ReadonlySet<string> = new Set(), before: (method: string) => void = () => undefined) {
  const received: { method: string; params: Record<string, unknown> }[] = [];
  let receive: (message: string) => void = () => undefined;
  const closeHandlers: ((reason?: string) => void)[] = [];
  let closed = false;
  const transport: BidiTransport = {
    send: (text) => {
      const { id, method, params } = JSON.parse(text) as { id: number; method: string; params: Record<string, unknown> };
      received.push({ method, params });
      before(method);
      if (hold.has(method)) return;
      const result =
        method === 'session.subscribe'
          ? { subscription: `${name}-sub` }
          : method === 'script.addPreloadScript'
            ? { script: `${name}-script-${received.length}` }
            : method === 'network.addIntercept'
              ? { intercept: `${name}-intercept` }
              : method === 'network.addDataCollector'
                ? { collector: `${name}-collector` }
                : { on: name };
      void Promise.resolve().then(() => receive(JSON.stringify({ type: 'success', id, result })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: (handler) => {
      closeHandlers.push(handler);
    },
    close: () => {
      closed = true;
    },
  };
  const link: BidiLink = { transport, close: () => transport.close() };
  return {
    link,
    received,
    methods: () => received.map((each) => each.method),
    drop: (reason: string) => {
      for (const handler of closeHandlers) handler(reason);
    },
    emit: (method: string, params: unknown) => receive(JSON.stringify({ type: 'event', method, params })),
    get closed() {
      return closed;
    },
  };
}

function connect(first: ReturnType<typeof fakeLink>, reopen: (signal: AbortSignal) => Promise<BidiLink>, timeoutMs = 5_000) {
  let connection: BidiConnection | undefined;
  const transport = new ReconnectingTransport(first.link, { reopen, timeoutMs, onDrop: (reason) => connection?.rejectPending(reason) });
  connection = new BidiConnection(transport);
  return { connection, transport };
}

describe('ReconnectingTransport', () => {
  it('fails what was in flight, reconnects on the next command, and sends the session state again with ids mapped', async () => {
    const first = fakeLink('one', new Set(['browsingContext.locateNodes']));
    const second = fakeLink('two');
    const { connection, transport } = connect(first, async () => second.link);
    const events: unknown[] = [];
    connection.on('browsingContext.load', (params) => events.push(params));

    await connection.send('session.subscribe', { events: ['browsingContext.load'] });
    const { script } = await connection.send('script.addPreloadScript', { functionDeclaration: '() => {}' });
    expect(script).toBe('one-script-2');
    await connection.send('browsingContext.setViewport', { context: 'tab', viewport: { width: 1, height: 1 } });
    await connection.send('browsingContext.setViewport', { context: 'tab', viewport: { width: 800, height: 600 } });
    const inFlight = connection.send('browsingContext.locateNodes', { context: 'tab', locator: { type: 'css', value: 'a' } });

    first.drop('the mapper exited');
    await expect(inFlight).rejects.toBeInstanceOf(BidiClosedError);
    expect(first.closed).toBe(true);
    expect(connection.closed).toBe(false);

    await expect(connection.send('browsingContext.getTree', {})).resolves.toEqual({ on: 'two' });
    expect(transport.reconnects).toBe(1);
    expect(second.methods()).toEqual(['session.subscribe', 'script.addPreloadScript', 'browsingContext.setViewport', 'browsingContext.getTree']);
    expect(second.received[2]?.params).toEqual({ context: 'tab', viewport: { width: 800, height: 600 } });

    // The engine still holds the first link's id; the new link knows the script by its own.
    await connection.send('script.removePreloadScript', { script });
    expect(second.received.at(-1)).toEqual({ method: 'script.removePreloadScript', params: { script: 'two-script-2' } });

    second.emit('browsingContext.load', { context: 'tab' });
    expect(events).toEqual([{ context: 'tab' }]);

    // A removed script is no longer sent again after a second drop.
    const third = fakeLink('three');
    (transport as unknown as { options: { reopen: () => Promise<BidiLink> } }).options.reopen = async () => third.link;
    second.drop('again');
    await connection.send('browsingContext.getTree', {});
    expect(third.methods()).toEqual(['session.subscribe', 'browsingContext.setViewport', 'browsingContext.getTree']);
  });

  it('names intercepts in events, and collectors in commands, by the ids the engine holds after a reconnect', async () => {
    const first = fakeLink('one');
    const second = fakeLink('two');
    const { connection } = connect(first, async () => second.link);
    const held: unknown[] = [];
    connection.on('network.beforeRequestSent', (event) => held.push(event.intercepts));
    await connection.send('session.subscribe', { events: ['network.beforeRequestSent'] });
    const { intercept } = await connection.send('network.addIntercept', { phases: ['beforeRequestSent'] });
    const { collector } = await connection.send('network.addDataCollector', { dataTypes: ['request'], maxEncodedDataSize: 1 });
    expect([intercept, collector]).toEqual(['one-intercept', 'one-collector']);

    first.drop('the mapper exited');
    await connection.send('browsingContext.getTree', {});
    // A request the new link blocks names the intercept the engine added, so its handler takes it.
    second.emit('network.beforeRequestSent', { context: 'tab', isBlocked: true, intercepts: ['two-intercept', 'other'], request: { request: 'r1' } });
    expect(held).toEqual([[intercept, 'other']]);

    await connection.send('network.getData', { dataType: 'request', request: 'r1', collector });
    expect(second.received.at(-1)).toEqual({ method: 'network.getData', params: { dataType: 'request', request: 'r1', collector: 'two-collector' } });

    // An event the browser sent before the removal still names the engine's id.
    await connection.send('network.removeIntercept', { intercept });
    expect(second.received.at(-1)).toEqual({ method: 'network.removeIntercept', params: { intercept: 'two-intercept' } });
    second.emit('network.beforeRequestSent', { context: 'tab', isBlocked: true, intercepts: ['two-intercept'], request: { request: 'r2' } });
    expect(held.at(-1)).toEqual([intercept]);
  });

  it('delivers what the new link sends while the state is sent again once it is in place, before the queued commands', async () => {
    const first = fakeLink('one');
    const order: string[] = [];
    // The restored intercept holds a page request before the rest of the state (the viewport) is sent again.
    const second = fakeLink('two', new Set(), (method) => {
      order.push(`sent ${method}`);
      if (method === 'browsingContext.setViewport') second.emit('network.beforeRequestSent', { context: 'tab', isBlocked: true, intercepts: ['two-intercept'], request: { request: 'r1' } });
    });
    const { connection } = connect(first, async () => second.link);
    connection.on('network.beforeRequestSent', (event) => order.push(`event ${JSON.stringify(event.intercepts)}`));
    await connection.send('session.subscribe', { events: ['network.beforeRequestSent'] });
    const { intercept } = await connection.send('network.addIntercept', { phases: ['beforeRequestSent'] });
    await connection.send('browsingContext.setViewport', { context: 'tab', viewport: { width: 800, height: 600 } });

    first.drop('the mapper exited');
    await connection.send('browsingContext.getTree', {});
    expect(order).toEqual([
      'sent session.subscribe',
      'sent network.addIntercept',
      'sent browsingContext.setViewport',
      `event ${JSON.stringify([intercept])}`,
      'sent browsingContext.getTree',
    ]);
  });

  it('queues the commands sent while it reconnects and sends them in order once the state is in place', async () => {
    const first = fakeLink('one');
    const second = fakeLink('two');
    let open: (link: BidiLink) => void = () => undefined;
    const { connection } = connect(first, () => new Promise((resolve) => (open = resolve)));
    await connection.send('session.subscribe', { events: ['log.entryAdded'] });
    first.drop('gone');
    const a = connection.send('browsingContext.getTree', { maxDepth: 1 });
    const b = connection.send('browsingContext.getTree', { maxDepth: 2 });
    await Promise.resolve();
    open(second.link);
    await expect(Promise.all([a, b])).resolves.toEqual([{ on: 'two' }, { on: 'two' }]);
    expect(second.received.map((each) => `${each.method} ${JSON.stringify(each.params)}`)).toEqual([
      'session.subscribe {"events":["log.entryAdded"]}',
      'browsingContext.getTree {"maxDepth":1}',
      'browsingContext.getTree {"maxDepth":2}',
    ]);
  });

  it('closes the connection for good, saying why, when the reconnect fails', async () => {
    const first = fakeLink('one');
    const { connection } = connect(first, async () => {
      throw new Error('the browser is gone');
    });
    const reasons: (string | undefined)[] = [];
    connection.onClose((reason) => reasons.push(reason));
    first.drop('code 1006');
    await expect(connection.send('browsingContext.getTree', {})).rejects.toThrow(/dropped \(code 1006\) and reconnecting failed: the browser is gone/);
    expect(connection.closed).toBe(true);
    expect(reasons).toHaveLength(1);
  });

  it('gives up a reconnect that takes longer than its timeout', async () => {
    const first = fakeLink('one');
    const { connection } = connect(first, () => new Promise(() => undefined), 50);
    first.drop('gone');
    await expect(connection.send('browsingContext.getTree', {})).rejects.toThrow(/no new connection within 50ms/);
  });

  it('closes the current link and never reconnects once the engine closed it', async () => {
    const first = fakeLink('one');
    let reopened = 0;
    const { connection } = connect(first, async () => {
      reopened += 1;
      return fakeLink('two').link;
    });
    connection.close();
    expect(first.closed).toBe(true);
    first.drop('closed');
    await expect(connection.send('browsingContext.getTree', {})).rejects.toBeInstanceOf(BidiClosedError);
    expect(reopened).toBe(0);
  });

  it('stops sending the state again and closes the new link when the engine closes it during a reconnect', async () => {
    const first = fakeLink('one');
    const second = fakeLink('two', new Set(['session.subscribe']));
    const { connection, transport } = connect(first, async () => second.link);
    await connection.send('session.subscribe', { events: ['browsingContext.load'] });
    await connection.send('script.addPreloadScript', { functionDeclaration: '() => {}' });
    first.drop('the mapper exited');
    const queued = connection.send('browsingContext.getTree', {});
    await expect.poll(() => second.methods()).toEqual(['session.subscribe']);
    connection.close();
    await expect(queued).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(second.closed).toBe(true);
    expect(second.methods()).toEqual(['session.subscribe']);
    expect((transport as unknown as { link: unknown }).link).toBeUndefined();
  });

  it('drops a command queued while the link is down once its operation timed out, and reports no input sent', async () => {
    const first = fakeLink('one');
    const second = fakeLink('two');
    let release: (link: BidiLink) => void = () => undefined;
    const { connection } = connect(first, () => new Promise((resolve) => (release = resolve)));
    first.drop('the mapper exited');
    const call: EngineCall = { signal: new AbortController().signal, timeoutMs: 100, origin: 'test' };
    const failure = await withBudget(call, 'context.goto', (budget) =>
      budget.send(() => connection.send('browsingContext.navigate', { context: 'tab', url: 'https://example.test/', wait: 'complete' })),
    ).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(failure).toBeInstanceOf(EngineError);
    expect((failure as EngineError).code).toBe('OPERATION_TIMEOUT');

    release(second.link);
    await expect(connection.send('browsingContext.getTree', {})).resolves.toEqual({ on: 'two' });
    expect(second.methods()).toEqual(['browsingContext.getTree']);
  });

  it('sends a command queued while the link is down when its operation still runs, and counts it as sent', async () => {
    const first = fakeLink('one');
    const second = fakeLink('two', new Set(['browsingContext.navigate']));
    let release: (link: BidiLink) => void = () => undefined;
    const { connection } = connect(first, () => new Promise((resolve) => (release = resolve)));
    first.drop('the mapper exited');
    const call: EngineCall = { signal: new AbortController().signal, timeoutMs: 200, origin: 'test' };
    const navigating = withBudget(call, 'context.goto', (budget) =>
      budget.send(() => connection.send('browsingContext.navigate', { context: 'tab', url: 'https://example.test/', wait: 'complete' })),
    ).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    setTimeout(() => release(second.link), 20);
    const failure = await navigating;
    expect(second.methods()).toEqual(['browsingContext.navigate']);
    expect((failure as EngineError).code).toBe('ACTION_MAY_HAVE_COMMITTED');
  });

  it('drops replayed state only on no-such-context errors and fails reconnect on other protocol errors', async () => {
    const first = fakeLink('one');
    let replyError = 'no such frame';
    const secondReceived: string[] = [];
    let secondReceive: (message: string) => void = () => undefined;
    const second: BidiLink = {
      transport: {
        send: (text) => {
          const { id, method } = JSON.parse(text) as { id: number; method: string };
          secondReceived.push(method);
          const response =
            method === 'browsingContext.setViewport'
              ? { type: 'error', id, error: replyError, message: 'failed' }
              : { type: 'success', id, result: method === 'session.subscribe' ? { subscription: 'two-sub' } : { ok: true } };
          void Promise.resolve().then(() => secondReceive(JSON.stringify(response)));
        },
        onMessage: (handler) => {
          secondReceive = handler;
        },
        onClose: () => undefined,
        close: () => undefined,
      },
      close: () => undefined,
    };
    const { connection } = connect(first, async () => second);
    await connection.send('session.subscribe', { events: ['browsingContext.load'] });
    await connection.send('browsingContext.setViewport', { context: 'closed-tab', viewport: { width: 800, height: 600 } });
    first.drop('dropped');
    await expect(connection.send('browsingContext.getTree', {})).resolves.toEqual({ ok: true });
    expect(secondReceived).toEqual(['session.subscribe', 'browsingContext.setViewport', 'browsingContext.getTree']);

    // Non-stale errors (such as invalid argument) fail the reconnect instead of silently dropping state.
    const thirdFirst = fakeLink('a');
    replyError = 'invalid argument';
    const { connection: failing } = connect(thirdFirst, async () => second);
    await failing.send('browsingContext.setViewport', { context: 'tab', viewport: { width: 800, height: 600 } });
    thirdFirst.drop('dropped');
    await expect(failing.send('browsingContext.getTree', {})).rejects.toThrow(/invalid argument/);
    expect(failing.closed).toBe(true);
  });

  it('rejects malformed responses to replay commands instead of treating them as success', async () => {
    const first = fakeLink('one');
    let secondReceive: (message: string) => void = () => undefined;
    const malformed: BidiLink = {
      transport: {
        send: (text) => {
          const { id } = JSON.parse(text) as { id: number };
          // Missing `result` and invalid shape for a BiDi success response.
          void Promise.resolve().then(() => secondReceive(JSON.stringify({ id, type: 'success' })));
        },
        onMessage: (handler) => {
          secondReceive = handler;
        },
        onClose: () => undefined,
        close: () => undefined,
      },
      close: () => undefined,
    };
    const { connection } = connect(first, async () => malformed);
    await connection.send('session.subscribe', { events: ['browsingContext.load'] });
    first.drop('dropped');
    await expect(connection.send('browsingContext.getTree', {})).rejects.toThrow(/malformed BiDi response/);
    expect(connection.closed).toBe(true);
  });

  it('keeps replay state transactional when the underlying link throws during send', async () => {
    const first = fakeLink('one');
    const second = fakeLink('two');
    let failNextWrite = false;
    const originalSend = first.link.transport.send;
    first.link.transport.send = (text) => {
      if (failNextWrite) {
        failNextWrite = false;
        throw new Error('broken pipe');
      }
      return originalSend(text);
    };
    const { connection } = connect(first, async () => second.link);
    const { script } = await connection.send('script.addPreloadScript', { functionDeclaration: '() => {}' });
    failNextWrite = true;
    await expect(connection.send('script.removePreloadScript', { script })).rejects.toThrow('broken pipe');
    failNextWrite = true;
    await expect(connection.send('browsingContext.setViewport', { context: 'tab', viewport: { width: 100, height: 100 } })).rejects.toThrow('broken pipe');

    first.drop('dropped');
    await connection.send('browsingContext.getTree', {});
    // The failed removal did not forget the preload script, and the failed setter is not replayed.
    expect(second.methods()).toEqual(['script.addPreloadScript', 'browsingContext.getTree']);
  });

  it('restores acknowledged pointer coordinates before dependent pointerDown after reconnect, without replaying clicks', async () => {
    const first = fakeLink('one');
    const second = fakeLink('two');
    const { connection } = connect(first, async () => second.link);
    await connection.send('input.performActions', {
      context: 'tab',
      actions: [{ type: 'pointer', id: 'e2e-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', x: 100, y: 100, origin: 'viewport' }] }],
    });

    first.drop('mapper exited');
    await connection.send('input.performActions', {
      context: 'tab',
      actions: [{ type: 'pointer', id: 'e2e-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerDown', button: 0, pressure: 0.5 }] }],
    });
    expect(second.received).toEqual([
      {
        method: 'input.performActions',
        params: {
          context: 'tab',
          actions: [
            {
              type: 'pointer',
              id: 'e2e-mouse',
              parameters: { pointerType: 'mouse' },
              actions: [
                { type: 'pointerMove', x: 100, y: 100, origin: 'viewport' },
                { type: 'pointerDown', button: 0, pressure: 0.5 },
              ],
            },
          ],
        },
      },
    ]);

    // A follow-up pointerUp on the same link does not prepend a duplicate move.
    await connection.send('input.performActions', {
      context: 'tab',
      actions: [{ type: 'pointer', id: 'e2e-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerUp', button: 0 }] }],
    });
    expect(second.received.at(-1)?.params).toEqual({
      context: 'tab',
      actions: [{ type: 'pointer', id: 'e2e-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerUp', button: 0 }] }],
    });
  });

  it('rejects releasing a mouse button that was held across a mapper drop instead of succeeding silently', async () => {
    const first = fakeLink('one');
    const second = fakeLink('two');
    const { connection } = connect(first, async () => second.link);
    await connection.send('input.performActions', {
      context: 'tab',
      actions: [{ type: 'pointer', id: 'e2e-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerDown', button: 0, pressure: 0.5 }] }],
    });
    first.drop('mapper exited');
    await expect(
      connection.send('input.performActions', {
        context: 'tab',
        actions: [{ type: 'pointer', id: 'e2e-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerUp', button: 0 }] }],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining('pointer gesture was interrupted') });
    // The connection remains usable for fresh gestures after reporting the interruption.
    await expect(connection.send('browsingContext.getTree', {})).resolves.toEqual({ on: 'two' });
    expect(second.methods()).toEqual(['browsingContext.getTree']);
  });

  it('reports OPERATION_TIMEOUT through withBudget when synchronous replay event delivery crosses the deadline before flush', async () => {
    const first = fakeLink('one');
    const second = fakeLink('two', new Set(), (method) => {
      if (method === 'session.subscribe') second.emit('browsingContext.load', { context: 'tab', url: 'https://example.test/' });
    });
    const { connection } = connect(first, async () => second.link);
    await connection.send('session.subscribe', { events: ['browsingContext.load'] });
    connection.on('browsingContext.load', () => {
      // Busy-wait synchronously past the 15ms call deadline so the timer callback cannot run before flush.
      const end = Date.now() + 25;
      while (Date.now() < end) {
        // wait
      }
    });
    first.drop('mapper exited');
    const call: EngineCall = { signal: new AbortController().signal, timeoutMs: 15, origin: 'test' };
    await expect(
      withBudget(call, 'context.goto', (budget) =>
        budget.send(() => connection.send('browsingContext.navigate', { context: 'tab', url: 'https://example.test/', wait: 'complete' })),
      ),
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(second.methods()).toEqual(['session.subscribe']);
  });

  it('preserves interrupted pointer buttons across repeated reconnects until a fresh press succeeds', async () => {
    const first = fakeLink('one');
    const second = fakeLink('two');
    const third = fakeLink('three');
    const links = [second.link, third.link];
    const { connection } = connect(first, async () => links.shift()!);
    await connection.send('input.performActions', {
      context: 'tab',
      actions: [{ type: 'pointer', id: 'e2e-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerDown', button: 0, pressure: 0.5 }] }],
    });
    first.drop('first drop');
    await connection.send('browsingContext.getTree', {});
    second.drop('second drop');
    await expect(
      connection.send('input.performActions', {
        context: 'tab',
        actions: [{ type: 'pointer', id: 'e2e-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerUp', button: 0 }] }],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining('pointer gesture was interrupted') });
    // A fresh press clears the interruption and lets a subsequent release succeed normally.
    await connection.send('input.performActions', {
      context: 'tab',
      actions: [{ type: 'pointer', id: 'e2e-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerDown', button: 0, pressure: 0.5 }] }],
    });
    await expect(
      connection.send('input.performActions', {
        context: 'tab',
        actions: [{ type: 'pointer', id: 'e2e-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerUp', button: 0 }] }],
      }),
    ).resolves.toEqual({ on: 'three' });
  });

  it('preserves the pointer restore marker when a post-reconnect pointerMove is rejected by the mapper', async () => {
    const first = fakeLink('one');
    const secondReceived: { method: string; params: Record<string, unknown> }[] = [];
    let secondReceive: (message: string) => void = () => undefined;
    const second: BidiLink = {
      transport: {
        send: (text) => {
          const { id, method, params } = JSON.parse(text) as { id: number; method: string; params: Record<string, unknown> };
          secondReceived.push({ method, params });
          const firstStep = ((params.actions as { actions?: { x?: number }[] }[] | undefined)?.[0]?.actions ?? [])[0];
          const response =
            method === 'input.performActions' && typeof firstStep?.x === 'number' && firstStep.x < 0
              ? { type: 'error', id, error: 'invalid argument', message: 'negative coordinate' }
              : { type: 'success', id, result: {} };
          void Promise.resolve().then(() => secondReceive(JSON.stringify(response)));
        },
        onMessage: (handler) => {
          secondReceive = handler;
        },
        onClose: () => undefined,
        close: () => undefined,
      },
      close: () => undefined,
    };
    const { connection } = connect(first, async () => second);
    await connection.send('input.performActions', {
      context: 'tab',
      actions: [{ type: 'pointer', id: 'e2e-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', x: 100, y: 100, origin: 'viewport' }] }],
    });
    first.drop('mapper exited');
    await expect(
      connection.send('input.performActions', {
        context: 'tab',
        actions: [{ type: 'pointer', id: 'e2e-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', x: -1, y: 0, origin: 'viewport' }] }],
      }),
    ).rejects.toThrow(/invalid argument/);
    await connection.send('input.performActions', {
      context: 'tab',
      actions: [{ type: 'pointer', id: 'e2e-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerDown', button: 0, pressure: 0.5 }] }],
    });
    expect(secondReceived.at(-1)?.params).toEqual({
      context: 'tab',
      actions: [
        {
          type: 'pointer',
          id: 'e2e-mouse',
          parameters: { pointerType: 'mouse' },
          actions: [
            { type: 'pointerMove', x: 100, y: 100, origin: 'viewport' },
            { type: 'pointerDown', button: 0, pressure: 0.5 },
          ],
        },
      ],
    });
  });

  it('fails dependent keyboard input and release after a held modifier is interrupted by reconnect until fresh key state is established', async () => {
    const first = fakeLink('one');
    const second = fakeLink('two');
    const third = fakeLink('three');
    const links = [second.link, third.link];
    const { connection } = connect(first, async () => links.shift()!);
    const SHIFT = '\uE008';
    await connection.send('input.performActions', {
      context: 'tab',
      actions: [{ type: 'key', id: 'e2e-keyboard', actions: [{ type: 'keyDown', value: SHIFT }] }],
    });
    first.drop('first drop');
    await connection.send('browsingContext.getTree', {});
    second.drop('second drop');
    // Pressing 'a' while Shift was interrupted must fail instead of silently delivering an unmodified 'a'.
    await expect(
      connection.send('input.performActions', {
        context: 'tab',
        actions: [
          {
            type: 'key',
            id: 'e2e-keyboard',
            actions: [
              { type: 'keyDown', value: 'a' },
              { type: 'keyUp', value: 'a' },
            ],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining('held keyboard state was interrupted') });
    // Releasing the interrupted Shift must also fail instead of pretending Shift keyup was delivered.
    await expect(
      connection.send('input.performActions', {
        context: 'tab',
        actions: [{ type: 'key', id: 'e2e-keyboard', actions: [{ type: 'keyUp', value: SHIFT }] }],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining('held key was interrupted') });
    // After the stale release failed and cleared the interrupted key, fresh input succeeds normally.
    await expect(
      connection.send('input.performActions', {
        context: 'tab',
        actions: [
          {
            type: 'key',
            id: 'e2e-keyboard',
            actions: [
              { type: 'keyDown', value: 'a' },
              { type: 'keyUp', value: 'a' },
            ],
          },
        ],
      }),
    ).resolves.toEqual({ on: 'three' });
  });

  it('allows re-pressing an interrupted modifier to re-establish key state for subsequent input', async () => {
    const first = fakeLink('one');
    const second = fakeLink('two');
    const { connection } = connect(first, async () => second.link);
    const SHIFT = '\uE008';
    await connection.send('input.performActions', {
      context: 'tab',
      actions: [{ type: 'key', id: 'e2e-keyboard', actions: [{ type: 'keyDown', value: SHIFT }] }],
    });
    first.drop('mapper dropped');
    // Re-pressing Shift clears its interruption and re-establishes modifier state on the replacement mapper.
    await connection.send('input.performActions', {
      context: 'tab',
      actions: [{ type: 'key', id: 'e2e-keyboard', actions: [{ type: 'keyDown', value: SHIFT }] }],
    });
    await expect(
      connection.send('input.performActions', {
        context: 'tab',
        actions: [
          {
            type: 'key',
            id: 'e2e-keyboard',
            actions: [
              { type: 'keyDown', value: 'a' },
              { type: 'keyUp', value: 'a' },
            ],
          },
        ],
      }),
    ).resolves.toEqual({ on: 'two' });
    await expect(
      connection.send('input.performActions', {
        context: 'tab',
        actions: [{ type: 'key', id: 'e2e-keyboard', actions: [{ type: 'keyUp', value: SHIFT }] }],
      }),
    ).resolves.toEqual({ on: 'two' });
  });
});
