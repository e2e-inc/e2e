/**
 * A locate that reads only the elements a locator can answer with (a
 * selector's matches, a chain's, the elements with a test id) answers
 * exactly what the read of the whole page answers: the same nodes, in the
 * same order, with the same states, and the same errors. Each expression
 * runs both ways on one page of the cases where the two reads could part:
 * hidden and `aria-hidden` subtrees, an input drawn by its label, open and
 * closed shadow roots, a slot inside a hidden part of a shadow tree,
 * elements the whole read lists only when a locator asks (`<head>`, SVG,
 * a canvas's fallback), a frame, and a form whose controls shadow its
 * `parentNode`.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LocatorExpression, SemanticNode, TextPattern } from '@e2e-dev/core/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureBrowser } from '../../src/install/index.ts';
import { launchBrowser, type LaunchedBrowser } from '../../src/launch/launch.ts';
import { installPreloadScripts } from '../../src/page-lib.ts';
import type { BidiConnection } from '../../src/protocol/connection.ts';
import { locateInTab, type ReadContext } from '../../src/read.ts';
import { Tab } from '../../src/tab.ts';

const PAGE = `<!doctype html><html><head><title>narrow</title><meta name="m" data-testid="head-meta"></head><body>
<main id="main" data-testid="main">
  <ul id="list">
    <li class="item" data-testid="row-1">one <b>bold</b></li>
    <li class="item" style="display:none" data-testid="row-2">two</li>
    <li class="item" style="visibility:hidden" data-testid="row-3">three</li>
    <li class="item" aria-hidden="true" data-testid="row-4">four <b>bold</b></li>
    <li class="item" inert data-testid="row-5">five <b>bold</b></li>
  </ul>
  <details><summary>more</summary><p class="folded" data-testid="folded">folded</p></details>
  <label class="drawn"><input type="checkbox" id="drawn" style="opacity:0;position:absolute;width:1px;height:1px"> drawn by its label</label>
  <form id="form"><input name="parentNode" class="field"><input name="children" class="field" data-testid="field-children"></form>
  <div id="open-host"></div>
  <div id="closed-host"></div>
  <div id="slot-host"><span class="slotted" slot="s" data-testid="slotted">slotted</span></div>
  <svg width="10" height="10"><g class="shape" data-testid="shape"><title>shape</title><rect width="5" height="5"></rect></g></svg>
  <canvas><button class="fallback" data-testid="fallback">fallback</button></canvas>
  <section class="nest"><div class="box"><div class="box inner"><span>deep</span></div></div></section>
  <iframe id="f" data-testid="frame" srcdoc="<p class=inframe data-testid=inframe>in the frame</p>"></iframe>
  <div style="display:none"><span class="under-none" data-testid="under-none">gone</span></div>
  <div aria-hidden="true"><button class="under-aria" data-testid="under-aria">muted</button></div>
</main>
<script>
  document.getElementById('open-host').attachShadow({ mode: 'open' }).innerHTML = '<p class="shadow-open" data-testid="shadow-open">open shadow</p><b>open bold</b>';
  document.getElementById('closed-host').attachShadow({ mode: 'closed' }).innerHTML = '<p class="shadow-closed" data-testid="shadow-closed">closed shadow</p>';
  document.getElementById('f').appendChild(document.createElement('em')).className = 'iframe-child';
  document.getElementById('slot-host').attachShadow({ mode: 'open' }).innerHTML = '<div style="display:none"><slot name="s"></slot></div>';
</script>
</body></html>`;

let server: Server;
let origin: string;

beforeAll(async () => {
  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
});

const css = (selector: string, scope?: LocatorExpression): LocatorExpression => ({ kind: 'selector', selector, ...(scope === undefined ? {} : { scope }) });
const nth = (source: LocatorExpression, index: number | 'first' | 'last'): LocatorExpression => ({ kind: 'index', source, index });
const text = (value: string): TextPattern => ({ kind: 'string', value, exact: false });
const testId = (value: string | RegExp, options: { visible?: boolean; scope?: LocatorExpression } = {}): LocatorExpression => ({
  kind: 'query',
  query: {
    kind: 'testId',
    value: typeof value === 'string' ? { kind: 'string', value, exact: true } : { kind: 'regexp', source: value.source, flags: value.flags },
    ...(options.visible === true ? { visible: true } : {}),
  },
  ...(options.scope === undefined ? {} : { scope: options.scope }),
});

/** Every shape the narrowed read answers, each with what it reaches on the page. */
const NARROWED: readonly LocatorExpression[] = [
  css('li'),
  css('.item'),
  css('#missing'),
  css('b'),
  css('html'),
  css('body'),
  css('head'),
  css('meta'),
  css('title'),
  css('.field'),
  css('#drawn'),
  css('.shadow-open'),
  css('.shadow-closed'),
  css('.slotted'),
  css('.shape'),
  css('svg title'),
  css('.fallback'),
  css('iframe'),
  css('.inframe'),
  css('.under-none'),
  css('.under-aria'),
  css('.folded'),
  css('li >> nth=1'),
  css('li >> visible=true'),
  css('li:has(b)'),
  css('li:has-text("bold")'),
  css('text=bold'),
  css('xpath=//li'),
  css('.box'),
  css('.box', css('.nest')),
  css('span', css('.box')),
  css('b', css('li')),
  css('.missing', css('#list')),
  css('b', nth(css('li'), 3)),
  css('b', nth(css('li'), 'last')),
  css('b', nth(css('b', nth(css('li'), 'first')), 0)),
  css('b >> nth=1', css('li')),
  css('p', css('#open-host')),
  { kind: 'union', left: css('b'), right: css('li') },
  { kind: 'union', left: css('#missing'), right: css('.box') },
  nth(css('li'), 'first'),
  nth(css('li'), 'last'),
  nth(css('li'), 2),
  nth(css('li'), 10),
  { kind: 'filter', source: css('li'), has: css('b') },
  { kind: 'filter', source: css('li'), hasNot: css('b') },
  { kind: 'filter', source: css('li'), hasText: text('bold') },
  { kind: 'filter', source: css('li'), hasNotText: text('bold') },
  { kind: 'filter', source: css('li'), has: testId('row-1') },
  { kind: 'filter', source: css('.box'), has: css('span') },
  testId('row-1'),
  testId(/row/),
  testId(/row/, { visible: true }),
  testId('shadow-open'),
  testId('shadow-closed'),
  testId('head-meta'),
  testId('frame'),
  testId('inframe'),
  testId('fallback'),
  testId('shape'),
  testId('slotted'),
  testId('under-none'),
  testId('under-aria'),
  testId('field-children'),
  testId(/row/, { scope: css('#list') }),
  testId('folded', { scope: css('details') }),
  // Searched from each item, the test id scope matches nothing under it, so nothing it reaches is left out.
  { kind: 'filter', source: css('li'), has: css('b', testId('row-1')) },
];

/**
 * Shapes the narrowed read starts and the whole read answers: a selector
 * searched from a test id's or a filter's matches reaches elements the
 * narrowed read did not list, since the page runs no such chain, and a
 * match inside an `<iframe>` element, which no read lists, is one only the
 * whole read can tell apart from one the narrowed walk missed.
 */
const FALLS_BACK: readonly LocatorExpression[] = [
  css('b', testId('row-1')),
  { kind: 'filter', source: css('ul'), has: css('b', testId('row-1')) },
  css('b', { kind: 'filter', source: css('li'), hasText: text('four') }),
  css('.iframe-child'),
];

/** Shapes that read the whole page: a role, text, or label query reads the tree around its matches, and a frame reads its document. */
const WHOLE: readonly LocatorExpression[] = [
  { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'listitem', exact: true } } },
  { kind: 'query', query: { kind: 'text', value: text('bold') } },
  { kind: 'frame', selector: '#f', source: css('p') },
];

/** Locators the page refuses, which the narrowed read refuses alike. */
const REFUSED: readonly LocatorExpression[] = [
  css('div['),
  css('.absent >> left-of=div'),
  css('li', css('div[')),
  { kind: 'filter', source: css('li'), has: css('div[') },
];

describe.each(['chromium', 'firefox'] as const)('a narrowed locate on %s', (name) => {
  let browser: LaunchedBrowser;
  let tab: Tab;
  /** How many reads went to the page, narrowed and whole, since the last `reads()`. */
  let narrowedReads = 0;
  let wholeReads = 0;

  beforeAll(async () => {
    const signal = AbortSignal.timeout(300_000);
    const executable = await ensureBrowser(name, false, { env: process.env, log: (line) => console.log(line), signal });
    browser = await launchBrowser({ browser: name, executable, headed: false, args: [], env: process.env, timeoutMs: 60_000, signal });
    const { userContext } = await browser.connection.send('browser.createUserContext', {});
    await installPreloadScripts(browser.connection, userContext);
    const { context } = await browser.connection.send('browsingContext.create', { type: 'tab', userContext });
    await browser.connection.send('browsingContext.navigate', { context, url: `${origin}/`, wait: 'complete' });
    const counted = new Proxy(browser.connection, {
      get(target, property) {
        if (property === 'send') {
          return (method: string, params: { arguments?: { value?: unknown }[] }) => {
            if (method === 'script.callFunction' && params.arguments?.[0]?.value === 'read') {
              const args = JSON.parse(String(params.arguments[1]?.value)) as unknown[];
              if (args[4] === null) wholeReads += 1;
              else narrowedReads += 1;
            }
            return (target.send as (method: string, params: unknown) => Promise<unknown>)(method, params);
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as BidiConnection;
    tab = new Tab(counted, context);
  }, 300_000);

  afterAll(async () => {
    await browser?.close();
  });

  let next = 1;
  const context: ReadContext = {
    testIdAttribute: 'data-testid',
    site: 'http://127.0.0.1',
    reserveIds: (count) => {
      const first = next;
      next += count;
      return first;
    },
  };

  /** What a locate answers, nodes or the error's code and message, and which reads it made. */
  async function locate(expression: LocatorExpression, whole: boolean): Promise<{ answer: readonly SemanticNode[] | { code: unknown; message: unknown }; narrowed: number; read: number }> {
    narrowedReads = 0;
    wholeReads = 0;
    let answer: readonly SemanticNode[] | { code: unknown; message: unknown };
    try {
      answer = (await locateInTab(tab, context, expression, Date.now() + 10_000, { whole })).nodes;
    } catch (cause) {
      const { code, message } = cause as { code?: unknown; message?: unknown };
      answer = { code, message };
    }
    return { answer, narrowed: narrowedReads, read: wholeReads };
  }

  it.each(NARROWED.map((expression) => [JSON.stringify(expression), expression] as const))('answers %s as the whole read does, from the narrowed read alone', async (_label, expression) => {
    const whole = await locate(expression, true);
    const narrowed = await locate(expression, false);
    expect(narrowed.answer).toEqual(whole.answer);
    expect({ narrowed: narrowed.narrowed, whole: narrowed.read }).toEqual({ narrowed: 1, whole: 0 });
  });

  it.each(FALLS_BACK.map((expression) => [JSON.stringify(expression), expression] as const))('answers %s as the whole read does, after the narrowed read', async (_label, expression) => {
    const whole = await locate(expression, true);
    const narrowed = await locate(expression, false);
    expect(narrowed.answer).toEqual(whole.answer);
    expect({ narrowed: narrowed.narrowed, whole: narrowed.read }).toEqual({ narrowed: 1, whole: 1 });
  });

  it('finds something for most shapes, so the comparison is not of empty answers', async () => {
    const found = await Promise.all(NARROWED.map(async (expression) => (await locate(expression, true)).answer));
    expect(found.filter((answer) => Array.isArray(answer) && answer.length > 0).length).toBeGreaterThan(NARROWED.length * 0.7);
  });

  it.each(WHOLE.map((expression) => [JSON.stringify(expression), expression] as const))('reads the whole page for %s', async (_label, expression) => {
    const located = await locate(expression, false);
    expect(located.narrowed).toBe(0);
    expect(located.read).toBeGreaterThan(0);
  });

  it.each(REFUSED.map((expression) => [JSON.stringify(expression), expression] as const))('refuses %s as the whole read does', async (_label, expression) => {
    const whole = await locate(expression, true);
    const narrowed = await locate(expression, false);
    expect(Array.isArray(whole.answer)).toBe(false);
    expect(narrowed.answer).toEqual(whole.answer);
  });
});
