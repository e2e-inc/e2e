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
