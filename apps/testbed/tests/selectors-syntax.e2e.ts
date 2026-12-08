/**
 * The selector language `browser.locator` takes: Playwright's, whichever
 * engine runs it. `@e2e-dev/web` hands the selector to Playwright, and
 * `@e2e-dev/bidi` evaluates the same syntax in the page, so each case here
 * pins what Playwright answers and both engines must agree.
 *
 * Not covered: a `*` capture, which web()'s own read step appended to the
 * selector breaks.
 */

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content } from './helpers.ts';

/** The ids of the current matches, in document order. */
async function ids(locator: { all(): Promise<{ getAttribute(name: string): Promise<string | null> }[]> }): Promise<(string | null)[]> {
  return Promise.all((await locator.all()).map((match) => match.getAttribute('id')));
}

/** The error code a call rejected with, undefined when it resolved. */
async function codeOf(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
    return undefined;
  } catch (error) {
    return (error as { code?: unknown }).code;
  }
}

const page = `
  <section id=s1>
    <div id=d1><p id=p1>Alpha</p><span id=x1>one</span></div>
    <div id=d2><p id=p2>Beta <b>bold</b></p><p id=p3>Gamma</p></div>
  </section>
  <section id=s2>
    <div id=d3 data-testid=third><p id=p4 style="display:none">Hidden</p><p id=p5>Delta</p></div>
  </section>
`;

test.describe('selector syntax', { platforms: ['web'] }, () => {
  test('chains parts with >>, each from the matches of the one before', async ({ browser }) => {
    await browser.goto(content(page));
    expect(await ids(browser.locator('section >> div >> p'))).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
    expect(await ids(browser.locator('css=section >> css=div >> nth=1 >> p'))).toEqual(['p2', 'p3']);
    expect(await ids(browser.locator('p >> nth=-1'))).toEqual(['p5']);
    expect(await ids(browser.locator('p >> nth=-2'))).toEqual(['p4']);
    expect(await ids(browser.locator('p >> nth=-6'))).toEqual([]);
    expect(await ids(browser.locator('#s2 >> p'))).toEqual(['p4', 'p5']);
  });

  test('reads a part that starts with a combinator from the matches of the one before', async ({ browser }) => {
    await browser.goto(content(page));
    expect(await ids(browser.locator('#s1 >> > div'))).toEqual(['d1', 'd2']);
    expect(await ids(browser.locator('#d1 >> + div'))).toEqual(['d2']);
    expect(await ids(browser.locator('#d1 >> ~ div > p'))).toEqual(['p2', 'p3']);
    expect(await ids(browser.locator('> p', { within: browser.locator('#d2') }))).toEqual(['p2', 'p3']);
  });

  test('matches text with text= and a quoted part', async ({ browser }) => {
    await browser.goto(content(page));
    expect(await ids(browser.locator('text=alpha'))).toEqual(['p1']);
    expect(await ids(browser.locator('text="Alpha"'))).toEqual(['p1']);
    expect(await ids(browser.locator('text="alpha"'))).toEqual([]);
    expect(await ids(browser.locator("'Gamma'"))).toEqual(['p3']);
    expect(await ids(browser.locator('text=/^beta/i'))).toEqual(['p2']);
    expect(await ids(browser.locator('#s1 >> text=beta'))).toEqual(['p2']);
    expect(await ids(browser.locator('#s1 >> text=bold'))).toEqual([null]);
  });

  test('takes Playwright pseudo-classes in CSS', async ({ browser }) => {
    await browser.goto(content(page));
    expect(await ids(browser.locator('div:has-text("gamma")'))).toEqual(['d2']);
    expect(await ids(browser.locator('section:has-text("delta") p'))).toEqual(['p4', 'p5']);
    expect(await ids(browser.locator('#d3 p:visible'))).toEqual(['p5']);
    expect(await ids(browser.locator('#d3 p >> visible=false'))).toEqual(['p4']);
    expect(await ids(browser.locator('p:text-is("Gamma")'))).toEqual(['p3']);
    expect(await ids(browser.locator('p:text-matches("^D", "")'))).toEqual(['p5']);
    expect(await ids(browser.locator('div p:text("bet")'))).toEqual(['p2']);
  });

  test('takes Playwright pseudo-classes inside :has(), :is(), :not(), and :where()', async ({ browser }) => {
    await browser.goto(content(page));
    expect(await ids(browser.locator('div:has(p:visible)'))).toEqual(['d1', 'd2', 'd3']);
    expect(await ids(browser.locator('div:has(> p:text-is("Gamma"))'))).toEqual(['d2']);
    expect(await ids(browser.locator('section:has(p:visible:text-is("Delta"))'))).toEqual(['s2']);
    expect(await ids(browser.locator('#d3 p:not(:visible)'))).toEqual(['p4']);
    expect(await ids(browser.locator('p:is(:text("alpha"), :text("delta"))'))).toEqual(['p1', 'p5']);
    expect(await ids(browser.locator('#s1 :where(p:has-text("gamma"))'))).toEqual(['p3']);
    expect(await ids(browser.locator('div:has(> span)'))).toEqual(['d1']);
  });

  test('drops a selector the browser refuses from :is() and :where()', async ({ browser }) => {
    await browser.goto(content('<div id=d><button id=ok class=ok>OK</button><p id=p>Text</p></div>'));
    // `:-moz-focusring` is Firefox's alone: Chromium refuses it, and the list keeps `.ok`.
    expect(await ids(browser.locator('button:is(.ok, :-moz-focusring)'))).toEqual(['ok']);
    expect(await ids(browser.locator('button:where(.ok, :-moz-focusring)'))).toEqual(['ok']);
    // A refused part inside a nested `:not()` drops its branch too.
    expect(await ids(browser.locator('button:is(.ok, :not(:-moz-focusring))'))).toEqual(['ok']);
  });

  test('reads a CSS hex escape, the space that ends it included', async ({ browser }) => {
    await browser.goto(content('<div id=d><p id=123>One</p><p id=1a>Two</p></div>'));
    // `CSS.escape('123')`: the space ends the escape and is no descendant combinator.
    expect(await ids(browser.locator('#\\31 23'))).toEqual(['123']);
    expect(await ids(browser.locator('#d > #\\31 23'))).toEqual(['123']);
    expect(await ids(browser.locator('#\\31 a'))).toEqual(['1a']);
  });

  test('reads U+00A0 as part of an identifier, not as whitespace', async ({ browser }) => {
    await browser.goto(content('<div id=d><button id="tier&nbsp;one">Tier</button><button id=one>One</button></div>'));
    expect(await ids(browser.locator('#tier\u00a0one'))).toEqual(['tier\u00a0one']);
    expect(await ids(browser.locator('#d > #tier\u00a0one'))).toEqual(['tier\u00a0one']);
  });

  test('drops a CSS comment, and keeps one inside a quoted string', async ({ browser }) => {
    await browser.goto(content('<section><div id=d class=box><span id=s1>a /* b */ c</span><span id=s2>a c</span></div></section>'));
    expect(await ids(browser.locator('div/* note */.box'))).toEqual(['d']);
    expect(await ids(browser.locator('section /* comment */ > div > span'))).toEqual(['s1', 's2']);
    expect(await ids(browser.locator('span:text-is("a /* b */ c")'))).toEqual(['s1']);
  });

  test('reads attribute engines', async ({ browser }) => {
    await browser.goto(content(page));
    expect(await ids(browser.locator('id=p3'))).toEqual(['p3']);
    expect(await ids(browser.locator('data-testid=third >> p'))).toEqual(['p4', 'p5']);
  });

  test('runs XPath from the scope', async ({ browser }) => {
    await browser.goto(content(page));
    expect(await ids(browser.locator('//section[2]//p'))).toEqual(['p4', 'p5']);
    expect(await ids(browser.locator('xpath=//p', { within: browser.locator('#d2') }))).toEqual(['p2', 'p3']);
    expect(await ids(browser.locator('#d1 >> xpath=..'))).toEqual(['s1']);
    expect(await ids(browser.locator('#p2 >> xpath=following-sibling::p'))).toEqual(['p3']);
  });

  test('scopes CSS to the within locator, :scope included', async ({ browser }) => {
    await browser.goto(content(page));
    expect(await ids(browser.locator('section p', { within: browser.locator('#d2') }))).toEqual([]);
    expect(await ids(browser.locator(':scope > p', { within: browser.locator('#d2') }))).toEqual(['p2', 'p3']);
    expect(await ids(browser.locator('div >> p', { within: browser.locator('#s1') }))).toEqual(['p1', 'p2', 'p3']);
  });

  test('positions a within selector among the matches of every within match', async ({ browser }) => {
    await browser.goto(
      content(`
        <div class=row><p id=outer class=price>1</p><div class=row><p id=inner class=price>2</p></div><p id=tail class=price>3</p></div>
        <div class=row><p id=last class=price>4</p></div>
      `),
    );
    const rows = browser.locator('.row');
    expect(await ids(browser.locator('.price >> nth=0', { within: rows }))).toEqual(['outer']);
    expect(await ids(browser.locator('.price', { within: rows }).nth(1))).toEqual(['inner']);
    // What the first row reaches, then what the next one adds: under nested rows, not document order.
    expect(await ids(browser.locator(':scope > .price', { within: rows }))).toEqual(['outer', 'tail', 'inner', 'last']);
    expect(await ids(browser.locator(':scope > .price', { within: rows }).nth(1))).toEqual(['tail']);
    // A chain answers in the same order, for nth() and all() as for nth=.
    expect(await ids(browser.locator('.row >> > .price'))).toEqual(['outer', 'tail', 'inner', 'last']);
    expect(await ids(browser.locator('.row >> > .price').nth(1))).toEqual(['tail']);
    expect(await ids(browser.locator('.row >> > .price >> nth=1'))).toEqual(['tail']);
  });

  test('runs a scoped selector inside the frame of its within locator', async ({ browser }) => {
    const inner = content('<section><p id=inside>Inside</p></section><p id=beside>Beside</p>');
    await browser.goto(content(`<section><p id=outside>Outside</p></section><iframe id=f src="${inner}"></iframe>`));
    const within = browser.frameLocator('#f').locator('section');
    await expect(browser.locator('p', { within })).toHaveCount(1);
    expect(await ids(browser.locator('p', { within }))).toEqual(['inside']);
  });

  test('crosses open shadow roots but not closed ones', async ({ browser }) => {
    await browser.goto(content(`
      <div id=open-host></div>
      <div id=closed-host></div>
      <script>
        const open = document.getElementById('open-host').attachShadow({ mode: 'open' });
        open.innerHTML = '<span id=o1 class=inner>open</span><div><span id=o2 class=inner>nested</span></div>';
        const closed = document.getElementById('closed-host').attachShadow({ mode: 'closed' });
        closed.innerHTML = '<span id=c1 class=inner>closed</span>';
      </script>
    `));
    expect(await ids(browser.locator('.inner'))).toEqual(['o1', 'o2']);
    expect(await ids(browser.locator('#open-host > .inner'))).toEqual(['o1']);
    expect(await ids(browser.locator('#open-host .inner'))).toEqual(['o1', 'o2']);
    expect(await ids(browser.locator('css:light=.inner'))).toEqual([]);
    expect(await ids(browser.locator('text=nested'))).toEqual(['o2']);
    expect(await ids(browser.locator('div:has(.inner)'))).toEqual(['open-host', null]);
    expect(await ids(browser.locator('#open-host:has(> span)'))).toEqual(['open-host']);
    expect(await ids(browser.locator('#open-host >> > .inner'))).toEqual(['o1']);
  });

  test('walks the combinators inside :is(), :not(), and :where() across open shadow roots', async ({ browser }) => {
    await browser.goto(content(`
      <section><x-wrap id=host></x-wrap></section>
      <script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<button id=b>Go</button>';</script>
    `));
    expect(await ids(browser.locator('x-wrap :not(section button)'))).toEqual([]);
    expect(await ids(browser.locator('x-wrap :not(div button)'))).toEqual(['b']);
    expect(await ids(browser.locator('button:is(section *)'))).toEqual(['b']);
    expect(await ids(browser.locator('button:where(section > x-wrap > *)'))).toEqual(['b']);
  });

  test('orders combined matches with an open shadow root after its host\'s light subtree', async ({ browser }) => {
    await browser.goto(content(`
      <div id=host><span id=light>Light</span></div><ul><li id=after>After</li></ul>
      <script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<span id=inner>Inner</span><slot></slot>';</script>
    `));
    expect(await ids(browser.locator('span, li >> nth=1'))).toEqual(['inner']);
    expect(await ids(browser.locator('li, span >> nth=2'))).toEqual(['after']);
    expect(await ids(browser.locator('li >> internal:or="span" >> nth=1'))).toEqual(['inner']);
  });

  test('refuses a selector it cannot parse', async ({ browser }) => {
    await browser.goto(content(page));
    expect(await codeOf(() => browser.locator('div[').count())).toBe('INVALID_LOCATOR');
    expect(await codeOf(() => browser.locator('nosuchengine=foo').count())).toBe('INVALID_LOCATOR');
    expect(await codeOf(() => browser.locator('text=/(/').count())).toBe('INVALID_LOCATOR');
  });
});
