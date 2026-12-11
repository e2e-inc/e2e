import { describe, expect, it } from 'vitest';
import { DragIntercept } from '../../src/html-drag.ts';
import type { BidiConnection } from '../../src/protocol/connection.ts';

/** A connection with a DevTools passthrough whose first `session.subscribe` fails, as one a reconnect dropped. */
function flakySubscribe(): { readonly connection: BidiConnection; readonly subscribes: () => number } {
  let subscribes = 0;
  const connection = {
    sendExtension: (method: string) => Promise.resolve(method === 'goog:cdp.getSession' ? { session: 's1' } : {}),
    send: (method: string) => {
      if (method !== 'session.subscribe') return Promise.resolve({ type: 'success', result: { type: 'undefined' } });
      subscribes += 1;
      return subscribes === 1 ? Promise.reject(new Error('the connection closed')) : Promise.resolve({});
    },
    onExtension: () => () => undefined,
  };
  return { connection: connection as unknown as BidiConnection, subscribes: () => subscribes };
}

describe('DragIntercept.start', () => {
  it('subscribes again after a subscription failed, and keeps one that succeeded', async () => {
    const { connection, subscribes } = flakySubscribe();
    expect(await DragIntercept.start(connection, 'tab')).toBeUndefined();
    expect(await DragIntercept.start(connection, 'tab')).toBeInstanceOf(DragIntercept);
    expect(await DragIntercept.start(connection, 'tab')).toBeInstanceOf(DragIntercept);
    expect(subscribes()).toBe(2);
  });
});

/** A connection recording CDP drag commands and letting the test emit `Input.dragIntercepted` or control `READ`/`dragEnter` replies. */
function scriptedDragConnection(hooks: {
  readonly readOutcome?: () => Promise<string>;
  readonly onDragCommand?: (type: string) => Promise<void> | void;
} = {}) {
  const commands: string[] = [];
  let emitIntercepted: (params: unknown) => void = () => undefined;
  const connection = {
    sendExtension: async (method: string, params: Record<string, unknown>) => {
      if (method === 'goog:cdp.getSession') return { session: 's1' };
      if (method === 'goog:cdp.sendCommand') {
        const command = params as { method: string; params: { type?: string; enabled?: boolean } };
        const label = command.params.type ?? `${command.method} ${String(command.params.enabled)}`;
        commands.push(label);
        if (command.params.type !== undefined) await hooks.onDragCommand?.(command.params.type);
      }
      return {};
    },
    send: async (method: string, params: Record<string, unknown>) => {
      if (method === 'session.subscribe') return {};
      if (method === 'script.callFunction' && params.awaitPromise === true && String(params.functionDeclaration).includes('outcome')) {
        const value = hooks.readOutcome === undefined ? 'started' : await hooks.readOutcome();
        return { type: 'success', result: { type: 'string', value } };
      }
      return { type: 'success', result: { type: 'undefined' } };
    },
    onExtension: (_event: string, listener: (params: unknown) => void) => {
      emitIntercepted = listener;
      return () => {
        emitIntercepted = () => undefined;
      };
    },
  };
  return {
    connection: connection as unknown as BidiConnection,
    commands,
    intercepted: () => emitIntercepted({ session: 's1', params: { data: { items: [] } } }),
  };
}

describe('DragIntercept.started cancellation', () => {
  it('stops waiting for dragIntercepted when aborted and sends no dragEnter or dragOver', async () => {
    const { connection, commands } = scriptedDragConnection();
    const controller = new AbortController();
    const intercept = await DragIntercept.start(connection, 'tab', {
      signal: controller.signal,
      check: () => {
        if (controller.signal.aborted) throw new Error('cancelled');
      },
    });
    expect(intercept).toBeInstanceOf(DragIntercept);
    const began = Date.now();
    const pending = intercept!.started(30, 30);
    controller.abort();
    await expect(pending).rejects.toThrow('cancelled');
    expect(Date.now() - began).toBeLessThan(500);
    expect(commands).toEqual(['Input.setInterceptDrags true']);
  });

  it('cancels an already-intercepted drag without sending dragEnter or dragOver when cancelled before dispatch', async () => {
    let resolveRead: (value: string) => void = () => undefined;
    const readOutcome = new Promise<string>((resolve) => {
      resolveRead = resolve;
    });
    const { connection, commands, intercepted } = scriptedDragConnection({ readOutcome: () => readOutcome });
    let cancelled = false;
    const intercept = await DragIntercept.start(connection, 'tab', {
      check: () => {
        if (cancelled) throw new Error('timed out');
      },
    });
    await intercept!.moveTo(30, 30);
    const pending = intercept!.started(30, 30);
    intercepted();
    cancelled = true;
    resolveRead('started');
    await expect(pending).rejects.toThrow('timed out');
    await intercept!.release();
    expect(commands).toEqual(['Input.setInterceptDrags true', 'mouseMoved', 'dragCancel']);
  });

  it('rechecks the budget between dragEnter and dragOver and cancels the drag if expired', async () => {
    let cancelled = false;
    const { connection, commands, intercepted } = scriptedDragConnection({
      onDragCommand: (type) => {
        if (type === 'dragEnter') cancelled = true;
      },
    });
    const intercept = await DragIntercept.start(connection, 'tab', {
      check: () => {
        if (cancelled) throw new Error('expired');
      },
    });
    await intercept!.moveTo(30, 30);
    intercepted();
    await expect(intercept!.started(30, 30)).rejects.toThrow('expired');
    await intercept!.release();
    expect(commands).toEqual(['Input.setInterceptDrags true', 'mouseMoved', 'dragEnter', 'dragCancel']);
  });
});
