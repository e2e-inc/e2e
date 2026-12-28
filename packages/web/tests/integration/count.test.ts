import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorExpression, SemanticQuery } from '@e2e-dev/core/engine';
import { call, openHandle, startWorker, testPage, type AnySurface, type AnyWorker, type OpenedHandle } from '../helpers/harness.ts';

const op = call({ timeoutMs: 15_000 });

const selector = (value: string, scope?: LocatorExpression): LocatorExpression => ({
  kind: 'custom',
  type: 'selector',
  value,
  ...(scope === undefined ? {} : { scope }),
});
const frame = (value: string, source: LocatorExpression): LocatorExpression => ({ kind: 'custom', type: 'frame', value, source });
const query = (semantic: SemanticQuery): LocatorExpression => ({ kind: 'query', query: semantic });
const exact = (value: string) => ({ kind: 'string', value, exact: true }) as const;

describe('count', () => {
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let handle: AnySurface;

  beforeAll(async () => {
    ({ worker } = await startWorker({}));
    opened = await openHandle(worker);
    handle = opened.handle;
    await handle.navigate({ url: 'about:blank' }, op);
  });

  afterAll(async () => {
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  });

  it('counts the nodes locate returns, without reading them, across hidden nodes, shadow roots, and frames', async () => {
    const tab = await testPage(handle);
    await tab.setContent(`
      <ul>
        <li class="item" data-testid="row">Alpha <b class="tag">x</b></li>
        <li class="item" data-testid="row" style="display:none">Hidden</li>
        <li class="item" data-testid="row" aria-hidden="true">Muted</li>
        <li class="item"><button>Buy</button> <input placeholder="Qty"></li>
      </ul>
      <div id="open"></div><div id="closed"></div>
      <input placeholder="Qty" type="password">
      <iframe id="frame" srcdoc="<li class='item' data-testid='row'>Framed Alpha</li><li class='item'>Framed</li>"></iframe>
    `);
    await tab.evaluate(() => {
      document.getElementById('open')!.attachShadow({ mode: 'open' }).innerHTML = '<li class="item" data-testid="row">Shadow Alpha</li>';
      document.getElementById('closed')!.attachShadow({ mode: 'closed' }).innerHTML = '<li class="item" data-testid="row">Closed Alpha</li><button>Buy</button>';
    });
    await expect.poll(() => handle.count(frame('#frame', selector('li')), op), { timeout: 10_000 }).toBe(2);

    const items = selector('.item');
    const cases: readonly (readonly [string, LocatorExpression, number | string])[] = [
      ['selector', items, 5],
      ['test id', query({ kind: 'testId', value: exact('row') }), 5],
      ['placeholder', query({ kind: 'placeholder', value: exact('Qty') }), 2],
      ['text', query({ kind: 'text', value: { kind: 'string', value: 'Alpha', exact: false } }), 3],
      ['has text', { kind: 'filter', source: items, hasText: { kind: 'string', value: 'alpha', exact: false } }, 2],
      ['has', { kind: 'filter', source: items, has: selector('.tag') }, 1],
      ['scoped selector', selector('button', items), 1],
      ['union', { kind: 'union', left: selector('.tag'), right: selector('button') }, 2],
      ['index', { kind: 'index', source: items, index: 'last' }, 1],
      ['frame', frame('#frame', query({ kind: 'testId', value: exact('row') })), 1],
      ['role', query({ kind: 'role', value: exact('button'), name: exact('Buy') }), 2],
      ['visible test id', query({ kind: 'testId', value: exact('row'), visible: true }), 4],
      ['missing frame', frame('#none', selector('li')), 'FRAME_NOT_FOUND'],
    ];
    const counted: Record<string, number | string> = {};
    const located: Record<string, number | string> = {};
    for (const [name, expression] of cases) {
      counted[name] = await handle.count(expression, op).catch((error: { code?: string }) => `${error.code}`);
      located[name] = await handle.locate(expression, op).then((nodes) => nodes.length, (error: { code?: string }) => `${error.code}`);
    }
    const expected = Object.fromEntries(cases.map(([name, , count]) => [name, count]));
    expect(located).toEqual(expected);
    expect(counted).toEqual(expected);
  });
});
