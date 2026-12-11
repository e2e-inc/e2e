/**
 * Locators on a real page, on the engine's pinned Chromium and Firefox:
 * what Playwright's selector engine answers that a fake page cannot, such as
 * where a CSS ancestor walk stops when a `filter({ has })` locator is
 * searched from each match.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LocatorExpression } from '@e2e-dev/core/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureBrowser } from '../../src/install/index.ts';
import { launchBrowser, type LaunchedBrowser } from '../../src/launch/launch.ts';
import { installPreloadScripts } from '../../src/page-lib.ts';
import { locateInTab, type ReadContext } from '../../src/read.ts';
import { Tab } from '../../src/tab.ts';

/** The page every test reads: lists inside and around sections, and a frame of its own list. */
const PAGE = `<!doctype html><title>locate</title>
<section><ul><li id="outer-section"><b>in a section the item is in</b></li></ul></section>
<ul><li id="inner-section"><section><b>in a section inside the item</b></section></li><li id="plain">plain</li></ul>
<iframe id="f" srcdoc="<ul><li id=bold><b>bold</b></li><li id=quiet>quiet</li></ul>"></iframe>`;

/** A long list, every other item with a bold word, for a `filter({ has })` over many matches. */
const ROWS = `<!doctype html><title>rows</title><ul>${Array.from({ length: 750 }, (_, row) => (row % 2 === 0 ? `<li id="r${row}"><b>${row}</b></li>` : `<li id="r${row}">${row}</li>`)).join('')}</ul>`;

let server: Server;
let origin: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(request.url === '/rows' ? ROWS : PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
});

/** A read context that numbers ids from 1. */
function readContext(): ReadContext {
  let next = 1;
  return {
    testIdAttribute: 'data-testid',
    site: origin,
    reserveIds: (count) => {
      const first = next;
      next += count;
      return first;
    },
  };
}

const css = (selector: string, scope?: LocatorExpression): LocatorExpression => ({ kind: 'custom', type: 'selector', value: selector, ...(scope === undefined ? {} : { scope }) });
const frame = (selector: string, source: LocatorExpression): LocatorExpression => ({ kind: 'custom', type: 'frame', value: selector, source });

describe.each(['chromium', 'firefox'] as const)('locate on %s', (name) => {
  let browser: LaunchedBrowser;
  let tab: Tab;
  let userContext: string;

  beforeAll(async () => {
    const signal = AbortSignal.timeout(300_000);
    const executable = await ensureBrowser(name, false, { env: process.env, log: (line) => console.log(line), signal });
    browser = await launchBrowser({ browser: name, executable, headed: false, args: [], env: process.env, timeoutMs: 60_000, signal });
    ({ userContext } = await browser.connection.send('browser.createUserContext', {}));
    await installPreloadScripts(browser.connection, userContext);
    const { context } = await browser.connection.send('browsingContext.create', { type: 'tab', userContext });
    await browser.connection.send('browsingContext.navigate', { context, url: `${origin}/`, wait: 'complete' });
    tab = new Tab(browser.connection, context);
  }, 300_000);

  afterAll(async () => {
    await browser?.close();
  });

  /** The ids of the elements `expression` matches, in the order it found them. */
  async function ids(expression: LocatorExpression): Promise<string[]> {
    const { nodes } = await locateInTab(tab, readContext(), expression, Date.now() + 10_000);
    return nodes.map((node) => node.attributes?.['id'] ?? node.role ?? '');
  }

  it('searches a filter({ has }) locator from each match, so an ancestor outside the match does not count', async () => {
    const items = css('li');
    // Playwright's answers for each: a CSS ancestor walk stops at the match, a chain starts there, and XPath runs from it.
    expect(await ids({ kind: 'filter', source: items, has: css('section b') })).toEqual(['inner-section']);
    expect(await ids({ kind: 'filter', source: items, has: css('b', css('section')) })).toEqual(['inner-section']);
    expect(await ids({ kind: 'filter', source: items, has: css('xpath=//section') })).toEqual(['inner-section']);
    expect(await ids({ kind: 'filter', source: items, has: css('b') })).toEqual(['outer-section', 'inner-section']);
    expect(await ids({ kind: 'filter', source: items, hasNot: css('section b') })).toEqual(['outer-section', 'plain']);
  });

  it('keeps self-matching :scope results inside filter({ has }) and filter({ hasNot })', async () => {
    const items = css('li');
    expect(await ids({ kind: 'filter', source: items, has: css(':scope') })).toEqual(['outer-section', 'inner-section', 'plain']);
    expect(await ids({ kind: 'filter', source: items, has: css(':scope#plain') })).toEqual(['plain']);
    expect(await ids({ kind: 'filter', source: items, hasNot: css(':scope') })).toEqual([]);
    expect(await ids({ kind: 'filter', source: items, has: css('b', css(':scope')) })).toEqual(['outer-section', 'inner-section']);
  });

  it('searches a filter({ has }) locator from 750 matches with one page call', async () => {
    const { context } = await browser.connection.send('browsingContext.create', { type: 'tab', userContext });
    try {
      await browser.connection.send('browsingContext.navigate', { context, url: `${origin}/rows`, wait: 'complete' });
      const connection = browser.connection;
      let scoped = 0;
      const counted = new Proxy(connection, {
        get(target, property) {
          if (property === 'send') {
            return (method: string, params: { arguments?: { value?: unknown }[] }) => {
              if (method === 'script.callFunction' && params.arguments?.[0]?.value === 'queryWithin') scoped += 1;
              return (target.send as (method: string, params: unknown) => Promise<unknown>)(method, params);
            };
          }
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const { nodes } = await locateInTab(new Tab(counted, context), readContext(), { kind: 'filter', source: css('li'), has: css('b') }, Date.now() + 10_000);
      expect(nodes).toHaveLength(375);
      expect(nodes[1]?.attributes?.['id']).toBe('r2');
      expect(scoped).toBe(1);
    } finally {
      await browser.connection.send('browsingContext.close', { context });
    }
  });

  it('reads a filter({ has }) locator built through the same frame as the filtered one inside that frame', async () => {
    const items = frame('#f', css('li'));
    expect(await ids({ kind: 'filter', source: items, has: frame('#f', css('b')) })).toEqual(['bold']);
    expect(await ids({ kind: 'filter', source: items, hasNot: frame('#f', css('b')) })).toEqual(['quiet']);
    // A locator through a frame the filtered one is not in looks for an element of another document.
    await expect(ids({ kind: 'filter', source: css('li'), has: frame('#f', css('b')) })).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
  });

  it('refuses an engine it does not implement after a part that matches nothing', async () => {
    await expect(ids(css('.absent >> left-of=div'))).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(ids(css('.absent >> internal:has="left-of=div"'))).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(ids(css('.absent >> div['))).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
  });

  it('refuses a regular expression literal in a text pseudo-class, as Playwright does', async () => {
    await expect(ids(css('li:has-text(/pla+in/i)'))).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    await expect(ids(css('li:text(/plain/)'))).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    expect(await ids(css('li:has-text("plain")'))).toEqual(['plain']);
    expect(await ids(css('li:text-matches("pla+in", "i")'))).toEqual(['plain']);
  });

  it('finds the current element of a chain for a :scope inside :is(), as Playwright does', async () => {
    expect(await ids(css('#plain >> :is(:scope)'))).toEqual(['plain']);
    expect(await ids(css('#plain >> :where(:scope, b)'))).toEqual(['plain']);
    expect(await ids(css('#inner-section >> :is(:scope) > b'))).toEqual([]);
  });

  it('drops the branch of :is() or :where() whose nested :not() or :has() holds a selector the browser refuses', async () => {
    // Chromium refuses Firefox's own pseudo-class; neither browser knows the made-up one.
    const refused = name === 'chromium' ? ':-moz-focusring' : ':-e2e-unknown';
    expect(await ids(css(`li:is(#plain, :not(${refused}))`))).toEqual(['plain']);
    expect(await ids(css(`li:where(:has(${refused}), #plain)`))).toEqual(['plain']);
    await expect(ids(css(`li:not(#plain, :not(${refused}))`))).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    await expect(ids(css('li:is(#plain,,b)'))).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
  });

  it('decodes a CSS hex escape in a text pseudo-class argument, as Playwright does', async () => {
    expect(await ids(css('li:has-text("\\70 lain")'))).toEqual(['plain']);
    expect(await ids(css('li:text-is("\\000070lain")'))).toEqual(['plain']);
  });

  it('finds skipped scoped matches such as <title> within <head> on a fresh page', async () => {
    const titleWithinHead = css('title', css('head'));
    expect(await ids(titleWithinHead)).toEqual(['']);
    // A second locate on the already-stamped <title> still resolves it.
    expect(await ids(titleWithinHead)).toEqual(['']);
  });

  it('resolves deeply nested unread scoped matches (>4 levels) without a fixed refresh cap', async () => {
    const { context } = await browser.connection.send('browsingContext.create', { type: 'tab', userContext });
    try {
      await browser.connection.send('browsingContext.navigate', {
        context,
        url: `data:text/html,${encodeURIComponent('<script>let parent = document.head; for (let i = 1; i <= 6; i += 1) { const d = document.createElement("div"); d.id = `u${i}`; parent.appendChild(d); parent = d; }</script>')}`,
        wait: 'complete',
      });
      let deep: LocatorExpression = css('head');
      for (let i = 1; i <= 6; i += 1) deep = css(`#u${i}`, deep);
      const { nodes } = await locateInTab(new Tab(browser.connection, context), readContext(), deep, Date.now() + 10_000);
      expect(nodes.map((node) => node.attributes?.['id'])).toEqual(['u6']);
    } finally {
      await browser.connection.send('browsingContext.close', { context });
    }
  });

  it('refreshes when two queries in the same batch hit the same unread element and isolates pins from concurrent reads', async () => {
    const { context } = await browser.connection.send('browsingContext.create', { type: 'tab', userContext });
    try {
      await browser.connection.send('browsingContext.navigate', {
        context,
        url: `data:text/html,${encodeURIComponent('<!doctype html><html id="h"><head><title>t</title></head><body id="bd"><button id="b">Go</button></body></html>')}`,
        wait: 'complete',
      });
      const pageTab = new Tab(browser.connection, context);
      const expr: LocatorExpression = {
        kind: 'filter',
        source: css('html, body'),
        has: {
          kind: 'union',
          left: { kind: 'filter', source: css('head'), has: css('xpath=./title') },
          right: { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } },
        },
        hasNot: css('xpath=../head/title'),
      };
      // Deterministically interleave: let locate #1's pin-producing `queryWithin` complete in the page,
      // hold its reply while locate #2 runs its initial `read` to completion, then release locate #1 to refresh.
      let heldQuery = false;
      let releaseQuery: (() => void) | undefined;
      let onQueryPinned: (() => void) | undefined;
      const queryPinned = new Promise<void>((resolve) => {
        onQueryPinned = resolve;
      });
      const intercepted = new Proxy(browser.connection, {
        get(target, property) {
          if (property === 'send') {
            return (method: string, params: { arguments?: { value?: unknown }[] }) => {
              const pending = (target.send as (method: string, params: unknown) => Promise<unknown>)(method, params);
              if (!heldQuery && method === 'script.callFunction' && params.arguments?.[0]?.value === 'queryWithin') {
                heldQuery = true;
                return pending.then(
                  (answer) =>
                    new Promise((resolve) => {
                      onQueryPinned?.();
                      releaseQuery = () => resolve(answer);
                    }),
                );
              }
              return pending;
            };
          }
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const firstPending = locateInTab(new Tab(intercepted, context), readContext(), expr, Date.now() + 10_000);
      await queryPinned;
      // Also run 35 intervening locates to verify active locates are never evicted by a fixed map cap.
      let second = await locateInTab(pageTab, readContext(), css('#b'), Date.now() + 10_000);
      for (let i = 0; i < 34; i += 1) second = await locateInTab(pageTab, readContext(), css('#b'), Date.now() + 10_000);
      releaseQuery?.();
      const first = await firstPending;
      expect(first.nodes.map((node) => node.attributes?.['id'])).toEqual(['h']);
      expect(second.nodes.map((node) => node.attributes?.['id'])).toEqual(['b']);
    } finally {
      await browser.connection.send('browsingContext.close', { context });
    }
  });

  it('orders selector matches inside a form with an input named children', async () => {
    const { context } = await browser.connection.send('browsingContext.create', { type: 'tab', userContext });
    try {
      await browser.connection.send('browsingContext.navigate', {
        context,
        url: `data:text/html,${encodeURIComponent('<form><input name="children"><button id="first" class="first">1</button><button id="second" class="second">2</button></form>')}`,
        wait: 'complete',
      });
      const { nodes } = await locateInTab(new Tab(browser.connection, context), readContext(), css('.second, .first >> nth=0'), Date.now() + 10_000);
      expect(nodes.map((node) => node.attributes?.['id'])).toEqual(['first']);
    } finally {
      await browser.connection.send('browsingContext.close', { context });
    }
  });

  it('keeps XPath locators working when the page replaces window.XPathResult', async () => {
    const { context } = await browser.connection.send('browsingContext.create', { type: 'tab', userContext });
    try {
      await browser.connection.send('browsingContext.navigate', {
        context,
        url: `data:text/html,${encodeURIComponent('<script>window.XPathResult = undefined; Document.prototype.createExpression = () => { throw new Error("hijacked"); }; Document.prototype.evaluate = () => { throw new Error("hijacked"); }; document.createExpression = () => { throw new Error("hijacked"); };</script><div id="panel"><button id="btn">Go</button></div>')}`,
        wait: 'complete',
      });
      const { nodes } = await locateInTab(new Tab(browser.connection, context), readContext(), css('xpath=.//button', css('#panel')), Date.now() + 10_000);
      expect(nodes.map((node) => node.attributes?.['id'])).toEqual(['btn']);
    } finally {
      await browser.connection.send('browsingContext.close', { context });
    }
  });

  it('handles aria-hidden on display:contents, indeterminate on text inputs, and ariaLabelledByElements for pattern labels', async () => {
    const { context } = await browser.connection.send('browsingContext.create', { type: 'tab', userContext });
    try {
      await browser.connection.send('browsingContext.navigate', {
        context,
        url: `data:text/html,${encodeURIComponent(`
          <div id="hidden-btn" style="display: contents" aria-hidden="true" role="button">Hidden</div>
          <div id="shown-btn" style="display: contents" role="button">Shown</div>
          <input id="text-cb" type="text" role="checkbox" aria-checked="false">
          <span id="lbl">Email address</span>
          <input id="reflected" type="text">
          <script>
            document.getElementById('text-cb').indeterminate = true;
            const el = document.getElementById('reflected');
            if ('ariaLabelledByElements' in el) el.ariaLabelledByElements = [document.getElementById('lbl')];
          </script>
        `)}`,
        wait: 'complete',
      });
      const pageTab = new Tab(browser.connection, context);
      const buttons = await locateInTab(pageTab, readContext(), { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } }, Date.now() + 10_000);
      expect(buttons.nodes.map((node) => node.attributes?.['id'])).toEqual(['shown-btn']);
      const unchecked = await locateInTab(
        pageTab,
        readContext(),
        { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'checkbox', exact: true }, states: { checked: false } } },
        Date.now() + 10_000,
      );
      expect(unchecked.nodes.map((node) => node.attributes?.['id'])).toEqual(['text-cb']);
      const hasReflection = await browser.connection.send('script.evaluate', {
        expression: `'ariaLabelledByElements' in document.getElementById('reflected')`,
        target: { context },
        awaitPromise: false,
      });
      if (hasReflection.type === 'success' && hasReflection.result.type === 'boolean' && hasReflection.result.value) {
        const byLabel = await locateInTab(pageTab, readContext(), { kind: 'query', query: { kind: 'label', value: { kind: 'regexp', source: 'Email', flags: '' } } }, Date.now() + 10_000);
        expect(byLabel.nodes.map((node) => node.attributes?.['id'])).toEqual(['reflected']);
      }
    } finally {
      await browser.connection.send('browsingContext.close', { context });
    }
  });

  it('keeps both a labelled group and a nested labelled input for getByLabel', async () => {
    const { context } = await browser.connection.send('browsingContext.create', { type: 'tab', userContext });
    try {
      await browser.connection.send('browsingContext.navigate', {
        context,
        url: `data:text/html,${encodeURIComponent('<div id="grp" role="group" aria-label="Account"><input id="inp" aria-label="Account" /></div>')}`,
        wait: 'complete',
      });
      const pageTab = new Tab(browser.connection, context);
      const byPattern = await locateInTab(pageTab, readContext(), { kind: 'query', query: { kind: 'label', value: { kind: 'regexp', source: 'Account', flags: '' } } }, Date.now() + 10_000);
      expect(byPattern.nodes.map((node) => node.attributes?.['id'])).toEqual(['grp', 'inp']);
      const byExact = await locateInTab(pageTab, readContext(), { kind: 'query', query: { kind: 'label', value: { kind: 'string', value: 'Account', exact: true } } }, Date.now() + 10_000);
      expect(byExact.nodes.map((node) => node.attributes?.['id'])).toEqual(['grp', 'inp']);
    } finally {
      await browser.connection.send('browsingContext.close', { context });
    }
  });

  it('reads a leading CSS comment as CSS while keeping explicit xpath= unchanged', async () => {
    expect(await ids(css('/* note */ #plain'))).toEqual(['plain']);
    expect(await ids(css('/* outer */ ul >> /* inner */ > #plain'))).toEqual(['plain']);
    expect(await ids(css('xpath=/*//*[@id="plain"]'))).toEqual(['plain']);
  });
});
