import type { LocatorExpression, TextPattern } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import type { RawObservedNode } from '@e2e-dev/dom';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { locateInTab, observeTab, type ReadContext } from '../../src/read.ts';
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

/** One document a fake page answers a read of: its nodes, their ids, and what each selector matched. */
interface FakeDocument {
  readonly nodes: readonly RawObservedNode[];
  readonly ids: readonly string[];
  readonly href?: string;
  readonly truncated?: boolean;
  readonly selected?: Readonly<Record<string, readonly string[]>>;
  /** How many elements each selector matched in the whole document (`ReadAnswer.counts`); a selector left out has none. */
  readonly counts?: Readonly<Record<string, number>>;
  /** The browsing context of each iframe node, by its `frame` index. */
  readonly frames?: readonly string[];
  /** What the page reports for role queries when the read asks (`ReadAnswer.roles`). */
  readonly roles?: { readonly hidden: string[]; readonly mixedChecked: string[]; readonly mixedPressed: string[] };
  /** The labels in Playwright's precedence the page reports when the read asks (`ReadAnswer.labels`). */
  readonly labels?: Readonly<Record<string, readonly string[]>>;
  /** What a scoped selector matches from the elements whose ids it is given: `queryWithin`'s answer. */
  readonly scoped?: Readonly<Record<string, (scopes: readonly string[]) => { ids: string[]; unlisted: number; invalid?: string }>>;
  /** A protocol error the read of this document answers instead of its nodes. */
  readonly fails?: { readonly error: string; readonly message: string };
  /** The read of this document never answers, as a stalled page's does not. */
  readonly hangs?: boolean;
}

/** The selectors a `read` call asked for: its second argument is the JSON of `[options, selectors]`. */
function requested(args: readonly { value: string }[] | undefined): readonly string[] {
  const [, selectors] = JSON.parse(args?.[1]?.value ?? '[]') as [unknown, unknown];
  return Array.isArray(selectors) ? selectors.filter((each): each is string => typeof each === 'string') : [];
}

/** A page whose browsing contexts answer reads with `documents`, and `browsingContext.getTree` with `urls`. */
function fakePage(documents: Readonly<Record<string, FakeDocument>>, urls: Readonly<Record<string, string>> = {}): BidiTransport {
  let receive: (message: string) => void = () => undefined;
  return {
    send: (message) => {
      const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { target?: { context: string }; root?: string; arguments?: { value: string }[] } };
      let answer: unknown;
      if (method === 'script.callFunction') {
        const document = documents[params.target!.context]!;
        if (document.hangs === true) return;
        if (document.fails !== undefined) {
          queueMicrotask(() => receive(JSON.stringify({ type: 'error', id, ...document.fails })));
          return;
        }
        if (params.arguments === undefined) {
          queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'object', handle: `lib-${params.target!.context}` } } })));
          return;
        }
        if (params.arguments[0]?.value === 'queryWithin') {
          const [queries] = JSON.parse(params.arguments[1]!.value) as [[string, string[]][]];
          const found = queries.map(([selector, scopes]) => document.scoped?.[selector]?.(scopes) ?? { ids: [], unlisted: 0 });
          queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify(found) } } })));
          return;
        }
        const parsedArgs = JSON.parse(params.arguments[1]?.value ?? '[]') as unknown[];
        const meta = {
          nodes: document.nodes,
          ids: document.ids,
          truncated: document.truncated ?? false,
          href: document.href ?? 'http://localhost/',
          title: '',
          baseURI: 'http://localhost/',
          viewport: { width: 800, height: 600 },
          // Only what the read asked for: a selector the engine left out of the request answers nothing.
          selected: Object.fromEntries(Object.entries(document.selected ?? {}).filter(([selector]) => requested(params.arguments).includes(selector))),
          counts: Object.fromEntries(Object.entries(document.counts ?? {}).filter(([selector]) => requested(params.arguments).includes(selector))),
          invalid: {},
          ...(parsedArgs[2] === true && document.roles !== undefined ? { roles: document.roles } : {}),
          ...(parsedArgs[3] === true && document.labels !== undefined ? { labels: document.labels } : {}),
        };
        const windows = (document.frames ?? []).map((context) => ({ type: 'window', value: { context } }));
        answer = { type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(meta) }, ...windows] } } };
      } else {
        answer = { type: 'success', id, result: { contexts: [{ context: params.root, url: urls[params.root!] ?? '', children: null }] } };
      }
      queueMicrotask(() => receive(JSON.stringify(answer)));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
}

function readContext(): ReadContext {
  let next = 1;
  return {
    testIdAttribute: 'data-testid',
    site: 'localhost',
    reserveIds: (count) => {
      const first = next;
      next += count;
      return first;
    },
  };
}

const IFRAME = { frameSelector: '#f', frame: 0, frameInset: { x: 0, y: 0, width: 300, height: 150 } };

describe('observeTab and frames', () => {
  it('leaves out a frame document that turned off-site between the URL check and the read', async () => {
    const page = fakePage(
      {
        top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ...IFRAME })], ids: ['1', '2'], frames: ['frame-1'] },
        'frame-1': { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Pay' })], ids: ['3', '4'], href: 'https://elsewhere.example/' },
      },
      { 'frame-1': 'http://localhost/pay' },
    );
    const snapshot = await observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 5_000);
    expect(snapshot.truncated).toBeUndefined();
    expect(snapshot.root.children?.[0]?.role).toBe('iframe');
    expect(snapshot.root.children?.[0]?.children).toBeUndefined();
  });

  /** A page whose frame holds a frame whose read answers `fails`. */
  function nestedFramePage(fails: { error: string; message: string }): BidiTransport {
    return fakePage({
      top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ...IFRAME })], ids: ['1', '2'], frames: ['frame-1'] },
      'frame-1': { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ...IFRAME })], ids: ['3', '4'], frames: ['frame-2'] },
      'frame-2': { nodes: [], ids: [], fails },
    });
  }

  it('marks the tree truncated when a nested frame closes under the read', async () => {
    const page = nestedFramePage({ error: 'no such frame', message: 'Context frame-2 not found' });
    const snapshot = await observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 5_000);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.root.children?.[0]?.children?.[0]?.children?.[0]?.role).toBe('iframe');
  });

  it('fails the read when a nested frame answers another protocol error', async () => {
    const page = nestedFramePage({ error: 'unknown error', message: 'the script module crashed' });
    await expect(observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 5_000)).rejects.toThrow(/the script module crashed/);
  });

  it('fails the read when a nested frame answers that the session is gone', async () => {
    const page = nestedFramePage({ error: 'unknown error', message: 'Session with given id not found' });
    await expect(observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 5_000)).rejects.toThrow(/Session with given id not found/);
  });

  it('gives a stalled frame three seconds and marks the tree truncated, keeping the rest', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const page = fakePage(
        {
          top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ...IFRAME }), node({ parent: 0, role: 'button', name: 'Next' })], ids: ['1', '2', '3'], frames: ['frame-1'] },
          'frame-1': { nodes: [], ids: [], hangs: true },
        },
        { 'frame-1': 'http://localhost/ad' },
      );
      const read = observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 30_000);
      await vi.advanceTimersByTimeAsync(2_900);
      let settled = false;
      void read.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      const snapshot = await read;
      expect(snapshot.truncated).toBe(true);
      expect(snapshot.root.children?.map((child) => child.role)).toEqual(['iframe', 'button']);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails with OPERATION_TIMEOUT when the tab's own document does not answer by the deadline", async () => {
    const page = fakePage({ top: { nodes: [], ids: [], hangs: true } });
    await expect(observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 50)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('keeps siblings in document order', async () => {
    const page = fakePage({
      top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'list' }), node({ parent: 1, role: 'listitem', name: 'a' }), node({ parent: 1, role: 'listitem', name: 'b' }), node({ parent: 0, role: 'button', name: 'c' })], ids: ['1', '2', '3', '4', '5'] },
    });
    const snapshot = await observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 5_000);
    expect(snapshot.root.children?.map((child) => child.role)).toEqual(['list', 'button']);
    expect(snapshot.root.children?.[0]?.children?.map((child) => child.name)).toEqual(['a', 'b']);
  });
});

describe('locateInTab', () => {
  const button: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } };

  /** A page with one iframe `#f`, whose document holds a form with a button and a button outside it. */
  function framedPage(): BidiTransport {
    return fakePage({
      top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ...IFRAME })], ids: ['1', '2'], frames: ['frame-1'], selected: { '#f': ['2'], form: [], button: [] } },
      'frame-1': {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'form' }), node({ parent: 1, role: 'button', name: 'Pay' }), node({ parent: 0, role: 'button', name: 'Cancel' })],
        ids: ['3', '4', '5', '6'],
        selected: { '#f': [], form: ['4'] },
        scoped: { button: (scopes) => ({ ids: scopes.includes('4') ? ['5'] : [], unlisted: 0 }) },
      },
    });
  }

  it('answers a page selector within a frame locator in the frame document', async () => {
    const expression: LocatorExpression = { kind: 'custom', type: 'selector', value: 'button', scope: { kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'form' } } };
    const { nodes } = await locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), expression, Date.now() + 5_000);
    expect(nodes.map((found) => found.name)).toEqual(['Pay']);
  });

  it('refuses a selector scoped to or() of locators through different frames', async () => {
    const union: LocatorExpression = {
      kind: 'union',
      left: { kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'form' } },
      right: { kind: 'custom', type: 'frame', value: '#missing', source: { kind: 'custom', type: 'selector', value: 'form' } },
    };
    const expression: LocatorExpression = { kind: 'custom', type: 'selector', value: 'button', scope: union };
    await expect(locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), expression, Date.now() + 5_000)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: /same document/ });
  });

  it('answers a query scoped to a frame locator in the frame document', async () => {
    const expression: LocatorExpression = { ...button, scope: { kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'form' } } };
    const { nodes } = await locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), expression, Date.now() + 5_000);
    expect(nodes.map((found) => found.name)).toEqual(['Pay']);
  });

  it('refuses a query chained from or() of locators in two documents', async () => {
    const union: LocatorExpression = { kind: 'union', left: { kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'form' } }, right: { kind: 'custom', type: 'selector', value: 'form' } };
    const expression: LocatorExpression = { ...button, scope: union };
    await expect(locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), expression, Date.now() + 5_000)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('refuses or() of locators through different frames before it reads the page', async () => {
    let sent = 0;
    const page = framedPage();
    const counting: BidiTransport = {
      ...page,
      send: (message) => {
        sent += 1;
        page.send(message);
      },
    };
    const union: LocatorExpression = {
      kind: 'union',
      left: { kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'div' } },
      right: { kind: 'custom', type: 'frame', value: '#missing', source: { kind: 'custom', type: 'selector', value: 'span' } },
    };
    await expect(locateInTab(new Tab(new BidiConnection(counting), 'top'), readContext(), union, Date.now() + 5_000)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false, message: /same document/ });
    expect(sent).toBe(0);
  });

  it('answers or() of locators through the same frame with the matches of both sides', async () => {
    const union: LocatorExpression = {
      kind: 'union',
      left: { kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'form' } },
      right: { kind: 'custom', type: 'frame', value: '#f', source: button },
    };
    const { nodes } = await locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), union, Date.now() + 5_000);
    expect(nodes.map((found) => found.name ?? found.role)).toEqual(['form', 'Pay', 'Cancel']);
  });

  it('answers a filter of a frame locator in the frame document', async () => {
    const expression: LocatorExpression = { kind: 'filter', source: { kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'form' } }, has: button };
    const { nodes } = await locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), expression, Date.now() + 5_000);
    expect(nodes.map((found) => found.role)).toEqual(['form']);
  });

  it('refuses a filter whose has locator goes through a frame the filtered locator is not in', async () => {
    const throughFrame: LocatorExpression = { kind: 'custom', type: 'frame', value: '#f', source: button };
    for (const expression of [
      { kind: 'filter', source: { kind: 'custom', type: 'selector', value: 'form' }, has: throughFrame },
      { kind: 'filter', source: { kind: 'custom', type: 'selector', value: 'form' }, hasNot: throughFrame },
    ] satisfies LocatorExpression[]) {
      await expect(locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), expression, Date.now() + 5_000)).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    }
  });

  it('leaves a node under aria-hidden out of a role query, in the page and in a frame, and in no other query', async () => {
    const page = fakePage({
      top: {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Copy', ariaHidden: true }), node({ parent: 0, role: 'button', name: 'Save' }), node({ parent: 0, role: 'iframe', ...IFRAME })],
        ids: ['1', '2', '3', '4'],
        frames: ['frame-1'],
        selected: { '#f': ['4'], button: ['2', '3'] },
      },
      'frame-1': { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Inner', ariaHidden: true })], ids: ['5', '6'], selected: { '#f': [], button: ['6'] } },
    });
    const locate = async (expression: LocatorExpression): Promise<(string | undefined)[]> => (await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), expression, Date.now() + 5_000)).nodes.map((found) => found.name);
    expect(await locate(button)).toEqual(['Save']);
    expect(await locate({ kind: 'custom', type: 'frame', value: '#f', source: button })).toEqual([]);
    expect(await locate({ kind: 'custom', type: 'selector', value: 'button' })).toEqual(['Copy', 'Save']);
    expect(await locate({ kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'button' } })).toEqual(['Inner']);
  });

  it('leaves a frame under aria-hidden out of a role query with every frame inside it', async () => {
    const page = fakePage({
      top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ariaHidden: true, ...IFRAME })], ids: ['1', '2'], frames: ['frame-1'], selected: { '#f': ['2'], button: [] } },
      'frame-1': {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Inner' }), node({ parent: 0, role: 'iframe', ...IFRAME })],
        ids: ['3', '4', '5'],
        frames: ['frame-2'],
        selected: { '#f': ['5'], button: ['4'] },
      },
      'frame-2': { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Deep' })], ids: ['6', '7'], selected: { '#f': [], button: ['7'] } },
    });
    const locate = async (expression: LocatorExpression): Promise<(string | undefined)[]> => (await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), expression, Date.now() + 5_000)).nodes.map((found) => found.name);
    expect(await locate(button)).toEqual([]);
    expect(await locate({ kind: 'custom', type: 'frame', value: '#f', source: button })).toEqual([]);
    expect(await locate({ kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'button' } })).toEqual(['Inner']);
  });

  it('refuses a custom locator of a type it did not make, or a selector that is no string, before it reads the page', async () => {
    let sent = 0;
    const page = framedPage();
    const counting: BidiTransport = {
      ...page,
      send: (message) => {
        sent += 1;
        page.send(message);
      },
    };
    const tab = new Tab(new BidiConnection(counting), 'top');
    await expect(locateInTab(tab, readContext(), { kind: 'custom', type: 'webview', value: 'main' }, Date.now() + 5_000)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: /type "webview"/ });
    await expect(locateInTab(tab, readContext(), { kind: 'custom', type: 'selector', value: { css: 'form' } }, Date.now() + 5_000)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(locateInTab(tab, readContext(), { kind: 'custom', type: 'frame', value: '#f' }, Date.now() + 5_000)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(sent).toBe(0);
  });

  it('searches a scoped selector from the matches of its scope, in the page', async () => {
    const asked: string[][] = [];
    const page = fakePage({
      top: {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'group', name: 'A' }), node({ parent: 1, role: 'paragraph', name: 'a' }), node({ parent: 0, role: 'group', name: 'B' }), node({ parent: 3, role: 'paragraph', name: 'b' })],
        ids: ['1', '2', '3', '4', '5'],
        selected: { div: ['2', '4'] },
        scoped: {
          'xpath=./p': (scopes) => {
            asked.push([...scopes]);
            return { ids: scopes.map((scope) => String(Number(scope) + 1)), unlisted: 0 };
          },
        },
      },
    });
    const tab = new Tab(new BidiConnection(page), 'top');
    const scoped: LocatorExpression = { kind: 'custom', type: 'selector', value: 'xpath=./p', scope: { kind: 'index', index: 'last', source: { kind: 'custom', type: 'selector', value: 'div' } } };
    const { nodes } = await locateInTab(tab, readContext(), scoped, Date.now() + 5_000);
    expect(nodes.map((found) => found.name)).toEqual(['b']);
    // The read queries the scope's selector, never the scoped one from the document.
    expect(asked).toEqual([['4']]);
  });

  it("keeps the order the page found a scoped selector's matches in", async () => {
    const page = fakePage({
      top: {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'group', name: 'outer' }), node({ parent: 1, role: 'group', name: 'inner' }), node({ parent: 1, role: 'paragraph', name: 'tail' })],
        ids: ['1', '2', '3', '4'],
        selected: { div: ['2', '3'] },
        // Playwright's order: what the first scope reaches, then what the next adds, which is not document order.
        scoped: { ':scope > *': () => ({ ids: ['4', '3'], unlisted: 0 }) },
      },
    });
    const scoped: LocatorExpression = { kind: 'custom', type: 'selector', value: ':scope > *', scope: { kind: 'custom', type: 'selector', value: 'div' } };
    const locate = async (expression: LocatorExpression): Promise<(string | undefined)[]> => (await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), expression, Date.now() + 5_000)).nodes.map((found) => found.name);
    expect(await locate(scoped)).toEqual(['tail', 'inner']);
    expect(await locate({ kind: 'index', index: 0, source: scoped })).toEqual(['tail']);
  });

  it("keeps the order the page found a selector's matches in, for a position too", async () => {
    const page = fakePage({
      top: {
        nodes: [
          node({ parent: -1, role: 'document' }),
          node({ parent: 0, role: 'group', name: 'row' }),
          node({ parent: 1, role: 'paragraph', name: 'outer' }),
          node({ parent: 1, role: 'group', name: 'nested row' }),
          node({ parent: 3, role: 'paragraph', name: 'inner' }),
          node({ parent: 1, role: 'paragraph', name: 'tail' }),
        ],
        ids: ['1', '2', '3', '4', '5', '6'],
        // `.row >> > .price` under nested rows: what the first row reaches, then what the nested one adds.
        selected: { '.row >> > .price': ['3', '6', '5'] },
      },
    });
    const chain: LocatorExpression = { kind: 'custom', type: 'selector', value: '.row >> > .price' };
    const locate = async (expression: LocatorExpression): Promise<(string | undefined)[]> => (await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), expression, Date.now() + 5_000)).nodes.map((found) => found.name);
    expect(await locate(chain)).toEqual(['outer', 'tail', 'inner']);
    expect(await locate({ kind: 'index', index: 1, source: chain })).toEqual(['tail']);
  });

  it('reads again when a scoped selector matches what the read never listed', async () => {
    const page = fakePage({
      top: {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'group' })],
        ids: ['1', '2'],
        selected: { div: ['2'] },
        scoped: { p: () => ({ ids: [], unlisted: 1 }), 'p[': () => ({ ids: [], unlisted: 0, invalid: 'invalid: "p[" is not a valid selector' }) },
      },
    });
    const locate = (selector: string): Promise<unknown> =>
      locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), { kind: 'custom', type: 'selector', value: selector, scope: { kind: 'custom', type: 'selector', value: 'div' } }, Date.now() + 5_000);
    await expect(locate('p')).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    await expect(locate('p[')).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
  });

  it('refuses an invalid scoped selector when its scope matches nothing, and finds nothing for a valid one', async () => {
    const page = fakePage({
      top: {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'group' })],
        ids: ['1', '2'],
        selected: { '#missing': [] },
        scoped: { 'p[': () => ({ ids: [], unlisted: 0, invalid: 'invalid: "p[" is not a valid selector' }) },
      },
    });
    const locate = async (selector: string): Promise<readonly unknown[]> =>
      (await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), { kind: 'custom', type: 'selector', value: selector, scope: { kind: 'custom', type: 'selector', value: '#missing' } }, Date.now() + 5_000)).nodes;
    await expect(locate('p[')).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    await expect(locate('p')).resolves.toEqual([]);
  });

  it("searches a filter's has locator from every match in one page call per document", async () => {
    const rows = 750;
    const nodes = [node({ parent: -1, role: 'document' })];
    const ids = ['1'];
    const items: string[] = [];
    const bolds = new Map<string, string>();
    for (let row = 0; row < rows; row += 1) {
      nodes.push(node({ parent: 0, role: 'listitem', name: `row ${row}` }));
      ids.push(String(ids.length + 1));
      const item = ids.at(-1)!;
      items.push(item);
      if (row % 2 === 0) {
        nodes.push(node({ parent: nodes.length - 1, role: 'generic', name: `bold ${row}` }));
        ids.push(String(ids.length + 1));
        bolds.set(item, ids.at(-1)!);
      }
    }
    const page = fakePage({
      top: {
        nodes,
        ids,
        selected: { li: items, b: [...bolds.values()] },
        scoped: { b: (scopes) => ({ ids: scopes.flatMap((scope) => bolds.get(scope) ?? []), unlisted: 0 }) },
      },
    });
    const calls: string[] = [];
    const counted: BidiTransport = {
      ...page,
      send: (message) => {
        const { params } = JSON.parse(message) as { params: { arguments?: { value: string }[] } };
        const name = params.arguments?.[0]?.value;
        if (name !== undefined) calls.push(name);
        page.send(message);
      },
    };
    const filtered: LocatorExpression = { kind: 'filter', source: { kind: 'custom', type: 'selector', value: 'li' }, has: { kind: 'custom', type: 'selector', value: 'b' } };
    const { nodes: found } = await locateInTab(new Tab(new BidiConnection(counted), 'top'), readContext(), filtered, Date.now() + 5_000);
    expect(found.map((each) => each.ref.id).toSorted((a, b) => Number(a) - Number(b))).toEqual([...bolds.keys()]);
    expect(calls).toEqual(['read', 'queryWithin']);
  });

  it('reads hidden and mixed states for a role query as Playwright does', async () => {
    const hidden = { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: true, secure: false, readonly: null, empty: null };
    const page = fakePage({
      top: {
        nodes: [
          node({ parent: -1, role: 'document' }),
          // No box, so hidden to the tree, but in the accessibility tree: an empty button, or an option of a closed select.
          node({ parent: 0, role: 'button', name: 'Empty', states: hidden }),
          // Shown, but hidden for ARIA.
          node({ parent: 0, role: 'button', name: 'Gone' }),
          node({ parent: 0, role: 'checkbox', name: 'Off' }),
          node({ parent: 0, role: 'checkbox', name: 'Mixed' }),
        ],
        ids: ['1', '2', '3', '4', '5'],
        roles: { hidden: ['3'], mixedChecked: ['5'], mixedPressed: [] },
      },
    });
    const locate = async (expression: LocatorExpression): Promise<(string | undefined)[]> => (await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), expression, Date.now() + 5_000)).nodes.map((found) => found.name);
    expect(await locate(button)).toEqual(['Empty']);
    expect(await locate({ kind: 'query', query: { ...button.query, visible: true } } as LocatorExpression)).toEqual([]);
    const checkbox = (checked: boolean | undefined): LocatorExpression => ({
      kind: 'query',
      query: { kind: 'role', value: { kind: 'string', value: 'checkbox', exact: true }, ...(checked === undefined ? {} : { states: { checked } }) },
    });
    expect(await locate(checkbox(false))).toEqual(['Off']);
    expect(await locate(checkbox(true))).toEqual([]);
    expect(await locate(checkbox(undefined))).toEqual(['Off', 'Mixed']);
  });

  it('answers a label query from the labels of a control, not from accessible names', async () => {
    const page = fakePage({
      top: {
        nodes: [
          node({ parent: -1, role: 'document' }),
          node({ parent: 0, role: 'textbox', name: 'Email', labels: ['Email', 'Work address'] }),
          // Named by its text, which labels nothing.
          node({ parent: 0, role: 'button', name: 'Email' }),
          // An aria-label, an aria-labelledby target, and a <label>, in the reader's order.
          node({ parent: 0, role: 'textbox', name: 'New Label', labels: ['Old Label', 'New Label', 'Native Label'] }),
        ],
        ids: ['1', '2', '3', '4'],
        // Playwright's precedence: the aria-labelledby target over the aria-label, the aria-label over a <label>.
        labels: { '2': ['Work address'], '4': ['New Label'] },
      },
    });
    const label = (value: TextPattern): LocatorExpression => ({ kind: 'query', query: { kind: 'label', value } });
    const locate = async (expression: LocatorExpression): Promise<(string | undefined)[]> => (await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), expression, Date.now() + 5_000)).nodes.map((found) => found.role);
    expect(await locate(label({ kind: 'string', value: 'Email', exact: true }))).toEqual(['textbox']);
    expect(await locate(label({ kind: 'regexp', source: '^work', flags: 'i' }))).toEqual(['textbox']);
    expect(await locate(label({ kind: 'string', value: 'Phone', exact: false }))).toEqual([]);
    // An exact string matches any label; a pattern only those Playwright's precedence picks.
    const named = async (expression: LocatorExpression): Promise<(string | undefined)[]> => (await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), expression, Date.now() + 5_000)).nodes.map((found) => found.ref.id);
    expect(await named(label({ kind: 'string', value: 'Old Label', exact: true }))).toEqual(['4']);
    expect(await named(label({ kind: 'string', value: 'Native Label', exact: true }))).toEqual(['4']);
    expect(await named(label({ kind: 'regexp', source: 'New', flags: '' }))).toEqual(['4']);
    expect(await named(label({ kind: 'regexp', source: 'Old', flags: '' }))).toEqual([]);
    expect(await named(label({ kind: 'string', value: 'native', exact: false }))).toEqual([]);
  });

  it('asks the page whether each match of a text filter has the text, as Playwright tests whole text', async () => {
    const asked: string[] = [];
    const page = fakePage({
      top: {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'group', text: 'helloworld' }), node({ parent: 1, role: 'generic', text: 'hello' }), node({ parent: 0, role: 'group', text: 'hello' })],
        ids: ['1', '2', '3', '4'],
        selected: { div: ['2', '4'] },
        scoped: {
          'internal:has-text=/^hello$/': (scopes) => {
            asked.push(...scopes);
            return { ids: scopes.filter((id) => id === '4'), unlisted: 0 };
          },
          'internal:has-not-text="world"i': (scopes) => ({ ids: scopes.filter((id) => id !== '2'), unlisted: 0 }),
          'internal:has-text=/a\\"b\\>\\>c/': () => ({ ids: [], unlisted: 0 }),
          'internal:has-text=/a\\x22b>\\x3ec/u': () => ({ ids: ['2'], unlisted: 0 }),
        },
      },
    });
    const locate = async (expression: LocatorExpression): Promise<string[]> => (await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), expression, Date.now() + 5_000)).nodes.map((found) => found.ref.id);
    const divs: LocatorExpression = { kind: 'custom', type: 'selector', value: 'div' };
    expect(await locate({ kind: 'filter', source: divs, hasText: { kind: 'regexp', source: '^hello$', flags: '' } })).toEqual(['4']);
    expect(asked).toEqual(['2', '4']);
    expect(await locate({ kind: 'filter', source: divs, hasNotText: { kind: 'string', value: 'world', exact: false } })).toEqual(['4']);
    // A quote or a >> in a regular expression never splits the selector the page reads.
    expect(await locate({ kind: 'filter', source: divs, hasText: { kind: 'regexp', source: 'a"b>>c', flags: '' } })).toEqual([]);
    expect(await locate({ kind: 'filter', source: divs, hasText: { kind: 'regexp', source: 'a"b>>c', flags: 'u' } })).toEqual(['2']);
  });

  it("counts a position inside a has locator's text filter from each match, as Playwright does", async () => {
    const page = fakePage({
      top: {
        nodes: [
          node({ parent: -1, role: 'document' }),
          node({ parent: 0, role: 'group' }),
          node({ parent: 1, role: 'button', name: 'Save' }),
          node({ parent: 1, role: 'button', name: 'Edit' }),
          node({ parent: 0, role: 'group' }),
          node({ parent: 4, role: 'button', name: 'Save' }),
          node({ parent: 4, role: 'button', name: 'Edit' }),
        ],
        ids: ['1', '2', '3', '4', '5', '6', '7'],
        selected: { '.row': ['2', '5'] },
        scoped: { 'internal:has-text="Save"i': (scopes) => ({ ids: scopes.filter((id) => id === '3' || id === '6'), unlisted: 0 }) },
      },
    });
    const firstSave: LocatorExpression = { kind: 'filter', source: { kind: 'index', index: 0, source: button }, hasText: { kind: 'string', value: 'Save', exact: false } };
    const rows = await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), { kind: 'filter', source: { kind: 'custom', type: 'selector', value: '.row' }, has: firstSave }, Date.now() + 5_000);
    expect(rows.nodes.map((found) => found.ref.id)).toEqual(['2', '5']);
  });

  it('reads again when a truncated read found no match', async () => {
    const page = fakePage({ top: { nodes: [node({ parent: -1, role: 'document' })], ids: ['1'], truncated: true, selected: { '#late': [] } } });
    const locate = locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), { kind: 'custom', type: 'selector', value: '#late' }, Date.now() + 5_000);
    await expect(locate).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
  });

  it('answers no match on a truncated read when the page counted none in the whole document', async () => {
    const page = fakePage({ top: { nodes: [node({ parent: -1, role: 'document' })], ids: ['1'], truncated: true, selected: { '#late': [], '#list': [] }, counts: { '#late': 0, '#list': 0 } } });
    const locate = async (expression: LocatorExpression): Promise<number> => (await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), expression, Date.now() + 5_000)).nodes.length;
    const late: LocatorExpression = { kind: 'custom', type: 'selector', value: '#late' };
    expect(await locate(late)).toBe(0);
    expect(await locate({ kind: 'filter', source: late, hasText: { kind: 'string', value: 'x', exact: false } })).toBe(0);
    expect(await locate({ ...button, scope: { kind: 'custom', type: 'selector', value: '#list' } })).toBe(0);
    expect(await locate({ kind: 'union', left: late, right: { kind: 'custom', type: 'selector', value: '#list' } })).toBe(0);
    // A role query with no scope, or a union with a side the counts cannot speak for, still reads again.
    await expect(locate(button)).rejects.toMatchObject({ code: 'NODE_STALE' });
    await expect(locate({ kind: 'union', left: late, right: button })).rejects.toMatchObject({ code: 'NODE_STALE' });
  });

  it('answers no match on a truncated read that listed every match of the selector it searched from', async () => {
    const page = fakePage({
      top: {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'list' })],
        ids: ['1', '2'],
        truncated: true,
        selected: { '#list': ['2'] },
        counts: { '#list': 1 },
        scoped: { '.missing': () => ({ ids: [], unlisted: 0 }) },
      },
    });
    const locate = async (expression: LocatorExpression): Promise<number> => (await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), expression, Date.now() + 5_000)).nodes.length;
    const list: LocatorExpression = { kind: 'custom', type: 'selector', value: '#list' };
    expect(await locate({ kind: 'custom', type: 'selector', value: '.missing', scope: list })).toBe(0);
    expect(await locate({ kind: 'index', source: list, index: 3 })).toBe(0);
    // A filter by has looks into a subtree the read may have cut.
    await expect(locate({ kind: 'filter', source: list, has: { kind: 'custom', type: 'selector', value: '#list' } })).rejects.toMatchObject({ code: 'NODE_STALE' });
  });

  it('reads again on a truncated read whose selector the page counted matches of', async () => {
    const page = fakePage({ top: { nodes: [node({ parent: -1, role: 'document' })], ids: ['1'], truncated: true, selected: { '#late': [] }, counts: { '#late': 1 } } });
    await expect(locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), { kind: 'custom', type: 'selector', value: '#late' }, Date.now() + 5_000)).rejects.toMatchObject({ code: 'NODE_STALE' });
  });

  it('answers with the matches a truncated read found', async () => {
    const page = fakePage({ top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Go' })], ids: ['1', '2'], truncated: true } });
    const { nodes, screen } = await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), button, Date.now() + 5_000);
    expect(nodes.map((found) => found.name)).toEqual(['Go']);
    expect(screen.truncated).toBe(true);
  });

  it('rejects scoped matches missing from this locate snapshot as retryable NODE_STALE', async () => {
    const page = fakePage({
      top: {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'list' })],
        ids: ['1', '2'],
        selected: { ul: ['2'] },
        scoped: { li: () => ({ ids: ['99'], unlisted: 0 }) },
      },
    });
    const scoped: LocatorExpression = { kind: 'custom', type: 'selector', value: 'li', scope: { kind: 'custom', type: 'selector', value: 'ul' } };
    await expect(locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), scoped, Date.now() + 5_000)).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
  });

  it('validates scoped filter selectors even when no candidate matches or has short-circuits hasNot', async () => {
    const page = fakePage({
      top: {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'listitem' })],
        ids: ['1', '2'],
        selected: { '.empty': [], li: ['2'], section: [] },
        scoped: {
          'div[': () => ({ ids: [], unlisted: 0, invalid: 'invalid: "div[" is not a valid selector' }),
          b: () => ({ ids: [], unlisted: 0 }),
        },
      },
    });
    const invalidScoped: LocatorExpression = { kind: 'custom', type: 'selector', value: 'div[', scope: { kind: 'custom', type: 'selector', value: 'section' } };
    await expect(
      locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), { kind: 'filter', source: { kind: 'custom', type: 'selector', value: '.empty' }, has: invalidScoped }, Date.now() + 5_000),
    ).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    await expect(
      locateInTab(
        new Tab(new BidiConnection(page), 'top'),
        readContext(),
        { kind: 'filter', source: { kind: 'custom', type: 'selector', value: 'li' }, has: { kind: 'custom', type: 'selector', value: 'b' }, hasNot: invalidScoped },
        Date.now() + 5_000,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
  });

  it('gives each sibling iframe its own read allowance within the overall deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const page = fakePage(
        {
          top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ...IFRAME, frameSelector: '#outer' })], ids: ['1', '2'], frames: ['outer'] },
          outer: {
            nodes: [
              node({ parent: -1, role: 'document' }),
              node({ parent: 0, role: 'iframe', ...IFRAME, frameSelector: '#slow', frame: 0 }),
              node({ parent: 0, role: 'iframe', ...IFRAME, frameSelector: '#fast', frame: 1 }),
            ],
            ids: ['3', '4', '5'],
            frames: ['slow', 'fast'],
          },
          slow: { nodes: [], ids: [], hangs: true },
          fast: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Found' })], ids: ['6', '7'] },
        },
        { outer: 'http://localhost/outer', slow: 'http://localhost/slow', fast: 'http://localhost/fast' },
      );
      const pending = observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 15_000);
      await vi.advanceTimersByTimeAsync(3_100);
      const snapshot = await pending;
      expect(snapshot.truncated).toBe(true);
      const outer = snapshot.root.children?.[0]?.children?.[0];
      const fast = outer?.children?.[1]?.children?.[0];
      expect(fast?.children?.[0]?.name).toBe('Found');
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops requesting frame URLs once the observation deadline expires', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let urlRequests = 0;
      let receive: (message: string) => void = () => undefined;
      const meta = {
        nodes: [
          node({ parent: -1, role: 'document' }),
          node({ parent: 0, role: 'iframe', ...IFRAME, frameSelector: '#a', frame: 0 }),
          node({ parent: 0, role: 'iframe', ...IFRAME, frameSelector: '#b', frame: 1 }),
        ],
        ids: ['1', '2', '3'],
        truncated: false,
        href: 'http://localhost/',
        title: '',
        baseURI: 'http://localhost/',
        viewport: { width: 800, height: 600 },
        selected: {},
        counts: {},
        invalid: {},
      };
      const transport: BidiTransport = {
        send: (message) => {
          const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { arguments?: unknown[] } };
          if (method === 'browsingContext.getTree') {
            urlRequests += 1;
            return;
          }
          const answer =
            params.arguments === undefined
              ? { type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'object', handle: 'lib-top' } } }
              : { type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(meta) }, { type: 'window', value: { context: 'fa' } }, { type: 'window', value: { context: 'fb' } }] } } };
          queueMicrotask(() => receive(JSON.stringify(answer)));
        },
        onMessage: (handler) => {
          receive = handler;
        },
        onClose: () => undefined,
        close: () => undefined,
      };
      const pending = observeTab(new Tab(new BidiConnection(transport), 'top'), readContext(), Date.now() + 1_000);
      await vi.advanceTimersByTimeAsync(1_100);
      const snapshot = await pending;
      expect(snapshot.truncated).toBe(true);
      expect(urlRequests).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops sending follow-up scoped selector queries once the locate is no longer live', async () => {
    let queryCalls = 0;
    let releaseFirst: (() => void) | undefined;
    let receive: (message: string) => void = () => undefined;
    const topMeta = {
      nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'listitem' })],
      ids: ['1', '2'],
      truncated: false,
      href: 'http://localhost/',
      title: '',
      baseURI: 'http://localhost/',
      viewport: { width: 800, height: 600 },
      selected: { li: ['2'] },
      counts: { li: 1 },
      invalid: {},
    };
    const transport: BidiTransport = {
      send: (message) => {
        const { id, params } = JSON.parse(message) as { id: number; params: { arguments?: { value: string }[] } };
        if (params.arguments === undefined) {
          queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'object', handle: 'lib-top' } } })));
          return;
        }
        if (params.arguments[0]?.value === 'queryWithin') {
          queryCalls += 1;
          releaseFirst = () => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify([{ ids: ['2'], unlisted: 0 }]) } } }));
          return;
        }
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(topMeta) }] } } })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    let alive = true;
    const filtered: LocatorExpression = {
      kind: 'filter',
      source: { kind: 'custom', type: 'selector', value: 'li' },
      hasText: { kind: 'string', value: 'a', exact: false },
      hasNotText: { kind: 'string', value: 'b', exact: false },
    };
    const pending = locateInTab(new Tab(new BidiConnection(transport), 'top'), readContext(), filtered, Date.now() + 5_000, () => alive);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(queryCalls).toBe(1);
    alive = false;
    releaseFirst?.();
    await expect(pending).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(queryCalls).toBe(1);
  });

  it('bounds a pending scoped selector query in a child frame by the 3-second frame deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'Date'] });
    try {
      let receive: (message: string) => void = () => undefined;
      const topMeta = {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ...IFRAME, frameSelector: '#f', frame: 0 })],
        ids: ['1', '2'],
        truncated: false,
        href: 'http://localhost/',
        title: '',
        baseURI: 'http://localhost/',
        viewport: { width: 800, height: 600 },
        selected: { '#f': ['2'] },
        counts: { '#f': 1 },
        invalid: {},
      };
      const frameMeta = {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'list' })],
        ids: ['3', '4'],
        truncated: false,
        href: 'http://localhost/frame',
        title: '',
        baseURI: 'http://localhost/frame',
        viewport: { width: 300, height: 150 },
        selected: { ul: ['4'] },
        counts: { ul: 1 },
        invalid: {},
      };
      const transport: BidiTransport = {
        send: (message) => {
          const { id, params } = JSON.parse(message) as { id: number; params: { target: { context: string }; arguments?: { value: string }[] } };
          if (params.arguments === undefined) {
            queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'object', handle: `lib-${params.target.context}` } } })));
            return;
          }
          if (params.arguments[0]?.value === 'queryWithin') return;
          const meta = params.target.context === 'top' ? topMeta : frameMeta;
          const windows = params.target.context === 'top' ? [{ type: 'window', value: { context: 'frame-1' } }] : [];
          queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(meta) }, ...windows] } } })));
        },
        onMessage: (handler) => {
          receive = handler;
        },
        onClose: () => undefined,
        close: () => undefined,
      };
      const expr: LocatorExpression = {
        kind: 'custom',
        type: 'frame',
        value: '#f',
        source: { kind: 'custom', type: 'selector', value: 'li', scope: { kind: 'custom', type: 'selector', value: 'ul' } },
      };
      const pending = locateInTab(new Tab(new BidiConnection(transport), 'top'), readContext(), expr, Date.now() + 15_000);
      let settled = false;
      void pending.then(
        () => (settled = true),
        () => (settled = true),
      );
      await vi.advanceTimersByTimeAsync(2_900);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      await expect(pending).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not send queryWithin after a stale-handle library reinstall finishes past the frame deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'Date'] });
    try {
      let receive: (message: string) => void = () => undefined;
      let querySent = 0;
      let releaseReinstall: (() => void) | undefined;
      let frameInstalls = 0;
      const topMeta = {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ...IFRAME, frameSelector: '#f', frame: 0 })],
        ids: ['1', '2'],
        truncated: false,
        href: 'http://localhost/',
        title: '',
        baseURI: 'http://localhost/',
        viewport: { width: 800, height: 600 },
        selected: { '#f': ['2'] },
        counts: { '#f': 1 },
        invalid: {},
      };
      const frameMeta = {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'list' })],
        ids: ['3', '4'],
        truncated: false,
        href: 'http://localhost/frame',
        title: '',
        baseURI: 'http://localhost/frame',
        viewport: { width: 300, height: 150 },
        selected: { ul: ['4'] },
        counts: { ul: 1 },
        invalid: {},
      };
      const transport: BidiTransport = {
        send: (message) => {
          const { id, params } = JSON.parse(message) as { id: number; params: { target: { context: string }; arguments?: { value: string }[] } };
          if (params.arguments === undefined) {
            if (params.target.context === 'frame-1') {
              frameInstalls += 1;
              if (frameInstalls === 2) {
                releaseReinstall = () => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'object', handle: 'lib-frame-2' } } }));
                return;
              }
            }
            queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'object', handle: `lib-${params.target.context}` } } })));
            return;
          }
          if (params.arguments[0]?.value === 'queryWithin') {
            querySent += 1;
            if (querySent === 1) {
              queueMicrotask(() => receive(JSON.stringify({ type: 'error', id, error: 'no such handle', message: 'Handle is gone' })));
            }
            return;
          }
          const meta = params.target.context === 'top' ? topMeta : frameMeta;
          const windows = params.target.context === 'top' ? [{ type: 'window', value: { context: 'frame-1' } }] : [];
          queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(meta) }, ...windows] } } })));
        },
        onMessage: (handler) => {
          receive = handler;
        },
        onClose: () => undefined,
        close: () => undefined,
      };
      const expr: LocatorExpression = {
        kind: 'custom',
        type: 'frame',
        value: '#f',
        source: { kind: 'custom', type: 'selector', value: 'li', scope: { kind: 'custom', type: 'selector', value: 'ul' } },
      };
      const pending = locateInTab(new Tab(new BidiConnection(transport), 'top'), readContext(), expr, Date.now() + 15_000);
      const outcome = expect(pending).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(3_100);
      await outcome;
      expect(querySent).toBe(1);
      // Reinstall finishes after the frame deadline: callFunction must not send a second queryWithin.
      releaseReinstall?.();
      await vi.advanceTimersByTimeAsync(10);
      expect(querySent).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels queued nested-has scoped queries when a sibling candidate fails with NODE_STALE', async () => {
    let receive: (message: string) => void = () => undefined;
    const queryBatches: string[][] = [];
    const meta = {
      nodes: [
        node({ parent: -1, role: 'document' }),
        node({ parent: 0, role: 'region', name: 's1' }),
        node({ parent: 1, role: 'generic', name: 'd1' }),
        node({ parent: 0, role: 'region', name: 's2' }),
      ],
      ids: ['1', '2', '3', '4'],
      truncated: false,
      href: 'http://localhost/',
      title: '',
      baseURI: 'http://localhost/',
      viewport: { width: 800, height: 600 },
      selected: { section: ['2', '4'] },
      counts: { section: 2 },
      invalid: {},
    };
    const transport: BidiTransport = {
      send: (message) => {
        const { id, params } = JSON.parse(message) as { id: number; params: { arguments?: { value: unknown }[] } };
        if (params.arguments === undefined) {
          queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'object', handle: 'lib-top' } } })));
          return;
        }
        const op = params.arguments[0]?.value;
        if (op === 'queryWithin') {
          const [pairs] = JSON.parse(String(params.arguments[1]?.value)) as [[string, string[]][]];
          queryBatches.push(pairs.map(([sel]) => sel));
          // Batch 1: div matches captured d1 in s1, unlisted new div in s2, plus empty validation calls.
          const results = pairs.map(([sel, scopes]) => {
            if (sel === 'div' && scopes[0] === '2') return { ids: ['3'], unlisted: 0, unread: 0, pinnedNew: 0 };
            if (sel === 'div' && scopes[0] === '4') return { ids: [], unlisted: 1, unread: 0, pinnedNew: 0 };
            return { ids: [], unlisted: 0, unread: 0, pinnedNew: 0 };
          });
          queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify(results) } } })));
          return;
        }
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(meta) }] } } })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const expr: LocatorExpression = {
      kind: 'filter',
      source: { kind: 'custom', type: 'selector', value: 'section' },
      has: {
        kind: 'filter',
        source: { kind: 'custom', type: 'selector', value: 'div' },
        has: { kind: 'custom', type: 'selector', value: 'xpath=./canvas/span' },
      },
    };
    await expect(locateInTab(new Tab(new BidiConnection(transport), 'top'), readContext(), expr, Date.now() + 5_000)).rejects.toMatchObject({ code: 'NODE_STALE' });
    // Drain macrotasks to verify the queued nested xpath batch was cancelled and never sent.
    await new Promise((resolve) => setImmediate(resolve));
    expect(queryBatches).toHaveLength(1);
  });

  it('waits for an already-sent queryWithin to settle before sending releasePins', async () => {
    let receive: (message: string) => void = () => undefined;
    let releaseInFlight: (() => void) | undefined;
    const events: string[] = [];
    const topMeta = {
      nodes: [
        node({ parent: -1, role: 'document' }),
        node({ parent: 0, role: 'iframe', ...IFRAME, frameSelector: '#f1', frame: 0 }),
      ],
      ids: ['1', '2'],
      truncated: false,
      href: 'http://localhost/',
      title: '',
      baseURI: 'http://localhost/',
      viewport: { width: 800, height: 600 },
      selected: { '#f1': ['2'] },
      counts: { '#f1': 1 },
      invalid: {},
    };
    const frameMeta = {
      nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'list' })],
      ids: ['10', '11'],
      truncated: false,
      href: 'http://localhost/f1',
      title: '',
      baseURI: 'http://localhost/f1',
      viewport: { width: 300, height: 150 },
      selected: { ul: ['11'] },
      counts: { ul: 1 },
      invalid: {},
    };
    const transport: BidiTransport = {
      send: (message) => {
        const { id, params } = JSON.parse(message) as { id: number; params: { target: { context: string }; arguments?: { value: unknown }[] } };
        const ctx = params.target.context;
        if (params.arguments === undefined) {
          queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'object', handle: `lib-${ctx}` } } })));
          return;
        }
        const op = params.arguments[0]?.value;
        if (op === 'queryWithin') {
          releaseInFlight = () => {
            events.push('f1-query-settled');
            receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify([{ ids: [], unlisted: 0, unread: 1, pinnedNew: 1 }]) } } }));
          };
          return;
        }
        if (op === 'releasePins') {
          events.push(`releasePins:${ctx}`);
          queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'undefined' } } })));
          return;
        }
        const meta = ctx === 'top' ? topMeta : frameMeta;
        const windows = ctx === 'top' ? [{ type: 'window', value: { context: 'f1' } }] : [];
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(meta) }, ...windows] } } })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const expr: LocatorExpression = {
      kind: 'custom',
      type: 'frame',
      value: '#f1',
      source: { kind: 'custom', type: 'selector', value: 'li', scope: { kind: 'custom', type: 'selector', value: 'ul' } },
    };
    const pending = locateInTab(new Tab(new BidiConnection(transport), 'top'), readContext(), expr, Date.now() + 25);
    await expect(pending).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    // Before f1's in-flight queryWithin settles, releasePins must not have fired yet.
    expect(events).toEqual([]);
    releaseInFlight?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual(['f1-query-settled', 'releasePins:f1']);
  });

  it('keeps self-matching :scope results inside filter({ has }) and filter({ hasNot })', async () => {
    const page = fakePage({
      top: {
        nodes: [
          node({ parent: -1, role: 'document' }),
          node({ parent: 0, role: 'listitem', name: 'first' }),
          node({ parent: 1, role: 'generic', name: 'child' }),
          node({ parent: 0, role: 'listitem', name: 'second' }),
        ],
        ids: ['1', '2', '3', '4'],
        selected: { li: ['2', '4'] },
        scoped: {
          ':scope': (scopes) => ({ ids: [...scopes], unlisted: 0 }),
          ':scope.first': (scopes) => ({ ids: scopes.filter((id) => id === '2'), unlisted: 0 }),
          'span': (scopes) => ({ ids: scopes.includes('2') ? ['3'] : [], unlisted: 0 }),
        },
      },
    });
    const locate = async (expression: LocatorExpression): Promise<string[]> =>
      (await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), expression, Date.now() + 5_000)).nodes.map((found) => found.ref.id);
    const li: LocatorExpression = { kind: 'custom', type: 'selector', value: 'li' };
    expect(await locate({ kind: 'filter', source: li, has: { kind: 'custom', type: 'selector', value: ':scope' } })).toEqual(['2', '4']);
    expect(await locate({ kind: 'filter', source: li, has: { kind: 'custom', type: 'selector', value: ':scope.first' } })).toEqual(['2']);
    expect(await locate({ kind: 'filter', source: li, hasNot: { kind: 'custom', type: 'selector', value: ':scope' } })).toEqual([]);
    expect(await locate({ kind: 'filter', source: li, has: { kind: 'custom', type: 'selector', value: 'span', scope: { kind: 'custom', type: 'selector', value: ':scope' } } })).toEqual(['2']);
  });

  it('keeps every element whose label matched, even when one contains another', async () => {
    const hidden = { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: true, secure: false, readonly: null, empty: null };
    const page = fakePage({
      top: {
        nodes: [
          node({ parent: -1, role: 'document' }),
          node({ parent: 0, role: 'group', name: 'Account', labels: ['Account'] }),
          node({ parent: 1, role: 'textbox', name: 'Account', labels: ['Account'] }),
          node({ parent: 1, role: 'textbox', name: 'Account hidden', labels: ['Account'], states: hidden }),
        ],
        ids: ['1', '2', '3', '4'],
        selected: { '#grp': ['2'] },
        labels: { '2': ['Account'], '3': ['Account'], '4': ['Account'] },
      },
    });
    const locate = async (expression: LocatorExpression): Promise<string[]> =>
      (await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), expression, Date.now() + 5_000)).nodes.map((found) => found.ref.id);
    expect(await locate({ kind: 'query', query: { kind: 'label', value: { kind: 'regexp', source: 'Account', flags: '' } } })).toEqual(['2', '3', '4']);
    expect(await locate({ kind: 'query', query: { kind: 'label', value: { kind: 'string', value: 'Account', exact: true } } })).toEqual(['2', '3', '4']);
    expect(await locate({ kind: 'query', query: { kind: 'label', value: { kind: 'regexp', source: 'Account', flags: '' }, visible: true } })).toEqual(['2', '3']);
    // Scoped to the group: only strict descendants match, not the group itself.
    expect(
      await locate({
        kind: 'query',
        scope: { kind: 'custom', type: 'selector', value: '#grp' },
        query: { kind: 'label', value: { kind: 'regexp', source: 'Account', flags: '' }, visible: true },
      }),
    ).toEqual(['3']);
  });

  it('does not cap a targeted frameLocator frame at FRAME_READ_MS while still capping non-targeted frames', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let receive: (raw: string) => void = () => undefined;
      const topMeta = {
        nodes: [
          node({ parent: -1, role: 'document' }),
          node({ parent: 0, role: 'iframe', frame: 0, frameSelector: '#target', frameInset: { x: 0, y: 0, width: 300, height: 150 } }),
          node({ parent: 0, role: 'iframe', frame: 1, frameSelector: '#ad', frameInset: { x: 0, y: 100, width: 300, height: 150 } }),
        ],
        ids: ['1', '2', '3'],
        truncated: false,
        href: 'http://localhost/',
        title: '',
        baseURI: 'http://localhost/',
        viewport: { width: 800, height: 600 },
        selected: { '#target': ['2'] },
        counts: { '#target': 1 },
        invalid: {},
      };
      const targetMeta = {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Slow Save' })],
        ids: ['10', '11'],
        truncated: false,
        href: 'http://localhost/target',
        title: '',
        baseURI: 'http://localhost/target',
        viewport: { width: 800, height: 600 },
        selected: {},
        counts: {},
        invalid: {},
        roles: { hidden: [], mixedChecked: [], mixedPressed: [] },
      };
      const transport: BidiTransport = {
        send: (message) => {
          const { id, params } = JSON.parse(message) as { id: number; params: { target: { context: string }; arguments?: { value?: unknown }[] } };
          const ctx = params.target.context;
          if (params.arguments === undefined) {
            queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'object', handle: `lib-${ctx}` } } })));
            return;
          }
          if (ctx === 'ad-frame') return; // Non-targeted frame hangs: must time out at FRAME_READ_MS (3s).
          if (ctx === 'target-frame') {
            // Targeted frame answers after 4s (past FRAME_READ_MS 3s, within DOCUMENT_READ_MS 15s).
            setTimeout(() => {
              receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(targetMeta) }] } } }));
            }, 4_000);
            return;
          }
          const windows = [
            { type: 'window', value: { context: 'target-frame' } },
            { type: 'window', value: { context: 'ad-frame' } },
          ];
          queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(topMeta) }, ...windows] } } })));
        },
        onMessage: (handler) => {
          receive = handler;
        },
        onClose: () => undefined,
        close: () => undefined,
      };
      const expr: LocatorExpression = { kind: 'custom', type: 'frame', value: '#target', source: button };
      const startedAt = Date.now();
      const locate = locateInTab(new Tab(new BidiConnection(transport), 'top'), readContext(), expr, startedAt + 30_000);
      await vi.advanceTimersByTimeAsync(7_100);
      const result = await locate;
      expect(result.nodes.map((found) => found.name)).toEqual(['Slow Save']);
      // 4s for targeted frame + 3s cap for non-targeted ad frame = ~7s (not 19s).
      expect(Date.now() - startedAt).toBeLessThan(8_000);
    } finally {
      vi.useRealTimers();
    }
  });
});
