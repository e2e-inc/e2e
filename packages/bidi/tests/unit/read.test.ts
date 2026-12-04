import { describe, expect, it } from 'vitest';
import type { RawObservedNode } from '../../src/in-page/read-types.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { observeTab, type ReadContext } from '../../src/read.ts';
import { Tab } from '../../src/tab.ts';

function node(fields: Partial<RawObservedNode> & Pick<RawObservedNode, 'parent' | 'role'>): RawObservedNode {
  return {
    name: null,
    labels: null,
    text: null,
    value: null,
    selection: null,
    inputPurpose: 'none',
    states: { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: false, secure: false, readonly: null, empty: null },
    level: null,
    attributes: {},
    testId: null,
    rect: { x: 0, y: 0, width: 800, height: 600 },
    origin: null,
    ...fields,
  };
}

/** A page with one iframe, whose browsing context is gone by the time the read asks where it is. */
function pageWithVanishedFrame(): BidiTransport {
  let receive: (message: string) => void = () => undefined;
  const meta = {
    nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', frameSelector: 'iframe', frame: 0, frameInset: { x: 0, y: 0, width: 300, height: 150 } })],
    ids: ['1', '2'],
    truncated: false,
    href: 'http://localhost/',
    title: '',
    baseURI: 'http://localhost/',
    viewport: { width: 800, height: 600 },
    selected: {},
    invalid: {},
  };
  return {
    send: (message) => {
      const { id, method } = JSON.parse(message) as { id: number; method: string };
      const answer =
        method === 'script.callFunction'
          ? { type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(meta) }, { type: 'window', value: { context: 'frame-1' } }] } } }
          : { type: 'error', id, error: 'no such frame', message: 'Context frame-1 not found' };
      queueMicrotask(() => receive(JSON.stringify(answer)));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
}

describe('observeTab', () => {
  it('marks the tree truncated when a frame closes before the read asks for its URL', async () => {
    const tab = new Tab(new BidiConnection(pageWithVanishedFrame()), 'top');
    let next = 1;
    const context: ReadContext = {
      testIdAttribute: 'data-testid',
      site: 'http://localhost',
      reserveIds: (count) => {
        const first = next;
        next += count;
        return first;
      },
    };
    const snapshot = await observeTab(tab, context, Date.now() + 5_000);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.root.children?.[0]?.role).toBe('iframe');
  });
});
