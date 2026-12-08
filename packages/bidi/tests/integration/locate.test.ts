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

const css = (selector: string, scope?: LocatorExpression): LocatorExpression => ({ kind: 'selector', selector, ...(scope === undefined ? {} : { scope }) });
const frame = (selector: string, source: LocatorExpression): LocatorExpression => ({ kind: 'frame', selector, source });

describe.each(['chromium', 'firefox'] as const)('locate on %s', (name) => {
  let browser: LaunchedBrowser;
  let tab: Tab;

  beforeAll(async () => {
    const signal = AbortSignal.timeout(300_000);
    const executable = await ensureBrowser(name, false, { env: process.env, log: (line) => console.log(line), signal });
    browser = await launchBrowser({ browser: name, executable, headed: false, args: [], env: process.env, timeoutMs: 60_000, signal });
    const { userContext } = await browser.connection.send('browser.createUserContext', {});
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
});
