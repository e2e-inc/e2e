import { afterEach, describe, expect, it, vi } from 'vitest';
import { querySelectorAllFunction } from '../../src/in-page/selectors.ts';

// The selector engine runs in a browser; this fake DOM gives it trees of elements whose native CSS is a tag name, `#id`, `.class`, or `*`.

/** Whether one native compound (`tag`, `#id`, `.class`, `*`, or a tag with one id or class) matches; an id may hold CSS escapes and non-ASCII characters. */
function nativeMatches(el: FakeElement, css: string): boolean {
  const match = /^([a-z*][a-z0-9-]*)?(?:#((?:[\w\u0080-\uffff-]|\\[0-9a-fA-F]{1,6} ?|\\[^0-9a-fA-F])+))?(?:\.([\w-]+))?$/.exec(css);
  if (match === null) throw new SyntaxError(`'${css}' is not a valid selector`);
  const [, tag, id, cls] = match;
  if (tag !== undefined && tag !== '*' && el.tagName.toLowerCase() !== tag) return false;
  const unescaped = id?.replace(/\\([0-9a-fA-F]{1,6}) ?|\\(.)/g, (_, hex: string | undefined, char: string | undefined) => (hex === undefined ? char! : String.fromCodePoint(Number.parseInt(hex, 16))));
  if (unescaped !== undefined && el.id !== unescaped) return false;
  return cls === undefined || el.className.split(' ').includes(cls);
}

class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  nodeType = 1;
  nodeValue: string | null = null;
  ownerDocument: FakeDocument | null = null;
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get children(): FakeElement[] {
    return this.childNodes.filter((node): node is FakeElement => node instanceof FakeElement);
  }
  /** Every element under this node in its own tree, in document order. */
  descendants(): FakeElement[] {
    return this.children.flatMap((child) => [child, ...child.descendants()]);
  }
  querySelectorAll(css: string): FakeElement[] {
    const lists = css.split(',').map((part) => part.replace(/^[ \t\n\r\f]+|[ \t\n\r\f]+$/g, ''));
    // A browser parses the selector before it looks at any element.
    for (const list of lists) nativeMatches(new FakeElement('probe'), list);
    return this.descendants().filter((el) => lists.some((list) => nativeMatches(el, list)));
  }
  querySelector(css: string): FakeElement | null {
    return this.querySelectorAll(css)[0] ?? null;
  }
  contains(node: FakeNode | null): boolean {
    for (let at = node; at !== null; at = at.parentNode) if (at === this) return true;
    return false;
  }
}

class FakeElement extends FakeNode {
  shadowRoot: FakeShadowRoot | null = null;
  id = '';
  className = '';
  constructor(readonly tagName: string) {
    super();
  }
  get nodeName(): string {
    return this.tagName.toUpperCase();
  }
  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }
  get previousElementSibling(): FakeElement | null {
    const siblings = this.parentNode?.children ?? [];
    return siblings[siblings.indexOf(this) - 1] ?? null;
  }
  matches(css: string): boolean {
    return nativeMatches(this, css);
  }
}

class FakeShadowRoot extends FakeNode {
  override nodeType = 11;
  constructor(readonly host: FakeElement) {
    super();
  }
}

class FakeText extends FakeNode {
  override nodeType = 3;
  constructor(text: string) {
    super();
    this.nodeValue = text;
  }
}

class FakeDocument extends FakeNode {
  override nodeType = 9;
  head = null;
  createDocumentFragment(): FakeNode {
    return new FakeNode();
  }
  get documentElement(): FakeElement | null {
    return this.children[0] ?? null;
  }
  /** The XPath expressions evaluated, in order. */
  readonly evaluated: string[] = [];
  /** Validates an XPath expression without touching `evaluated`, as DOM `Document.prototype.createExpression` does. */
  createExpression(expression: string): object {
    let brackets = 0;
    for (const ch of expression) {
      if (ch === '[') brackets += 1;
      else if (ch === ']') brackets -= 1;
    }
    if (expression.trim() === '' || brackets !== 0) throw new SyntaxError(`invalid XPath: ${expression}`);
    return {};
  }
  /** Records the expression and answers with the elements under the context whose tag is the expression's last name step. */
  evaluate(expression: string, context: FakeNode): { snapshotLength: number; snapshotItem(index: number): FakeElement | null } {
    this.evaluated.push(expression);
    const tag = /([a-z]+)[^a-z]*$/.exec(expression)?.[1];
    const found = context.descendants().filter((el) => el.tagName === tag);
    return { snapshotLength: found.length, snapshotItem: (index) => found[index] ?? null };
  }
}

/** A node of a fake document: a text node's string, or an element's tag, attributes, and children. */
type Spec = string | ElementSpec;
interface ElementSpec extends Array<string | { id?: string; class?: string; shadow?: Spec[] } | Spec> {
  0: string;
  1: { id?: string; class?: string; shadow?: Spec[] };
}

/** Builds a fake document from a nested spec: `[tag, { id, class, shadow }, ...children]`, a string a text node. */
function build(spec: Spec[]): FakeDocument {
  const document = new FakeDocument();
  const append = (parent: FakeNode, child: Spec): void => {
    let node: FakeNode;
    if (typeof child === 'string') node = new FakeText(child);
    else {
      const [tag, attributes, ...rest] = child;
      const children = rest as Spec[];
      const el = new FakeElement(tag);
      el.id = attributes.id ?? '';
      el.className = attributes.class ?? '';
      for (const inner of children) append(el, inner);
      if (attributes.shadow !== undefined) {
        el.shadowRoot = new FakeShadowRoot(el);
        el.shadowRoot.ownerDocument = document;
        for (const inner of attributes.shadow) append(el.shadowRoot, inner);
      }
      node = el;
    }
    node.ownerDocument = document;
    node.parentNode = parent;
    parent.childNodes.push(node);
  };
  for (const child of spec) append(document, child);
  return document;
}

/** The ids of what `selector` matches from `root`, or from each of `scopes`. */
function query(selector: string, root: FakeNode, scopes?: FakeElement[]): string[] {
  return (querySelectorAllFunction(selector, root as unknown as Document, scopes as unknown as Element[] | undefined) as unknown as FakeElement[]).map((el) => el.id);
}

const sections = build([
  [
    'html',
    {},
    [
      'body',
      {},
      ['section', { id: 's1' }, ['div', { id: 'd1' }, ['p', { id: 'p1' }, 'Alpha']], ['div', { id: 'd2' }, ['p', { id: 'p2' }, 'Beta'], ['p', { id: 'p3' }, 'Gamma']]],
      ['section', { id: 's2' }, ['div', { id: 'd3', shadow: [['p', { id: 'p4', class: 'inner' }, 'Delta'], ['div', { id: 'd4' }, ['p', { id: 'p5', class: 'inner' }, 'Epsilon']]] }]],
    ],
  ],
]);

describe('querySelectorAll in the page', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('chains parts with >>, each from the matches of the part before', () => {
    expect(query('section >> div >> p', sections)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
    expect(query('div >> nth=1 >> p', sections)).toEqual(['p2', 'p3']);
    expect(query('p >> nth=-1', sections)).toEqual(['p5']);
    expect(query('p >> nth=-2', sections)).toEqual(['p4']);
    expect(query('p >> nth=-5', sections)).toEqual(['p1']);
    expect(query('p >> nth=-6', sections)).toEqual([]);
  });

  it('walks CSS combinators across open shadow roots', () => {
    expect(query('#d3 > .inner', sections)).toEqual(['p4']);
    expect(query('#d3 .inner', sections)).toEqual(['p4', 'p5']);
    // A shadow root's child has the host for its parent.
    expect(query('section > div > p', sections)).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(query('css:light=.inner', sections)).toEqual([]);
  });

  it('reads a part that starts with a combinator from the matches of the part before', () => {
    expect(query('section >> > div', sections)).toEqual(['d1', 'd2', 'd3']);
    expect(query('#d3 >> > .inner', sections)).toEqual(['p4']);
    expect(query('#d1 >> + div', sections)).toEqual(['d2']);
    expect(query('#d1 >> ~ div > p', sections)).toEqual(['p2', 'p3']);
    expect(query('> p', sections.querySelector('#d2')!)).toEqual(['p2', 'p3']);
  });

  it('runs each part over the combined matches of every scope, in their order', () => {
    const document = build([
      [
        'html',
        {},
        [
          'body',
          {},
          ['div', { id: 'r1', class: 'row' }, ['p', { id: 'outer', class: 'price' }], ['div', { id: 'r2', class: 'row' }, ['p', { id: 'inner', class: 'price' }]], ['p', { id: 'tail', class: 'price' }]],
          ['div', { id: 'r3', class: 'row' }, ['p', { id: 'last', class: 'price' }]],
        ],
      ],
    ]);
    const rows = document.querySelectorAll('.row');
    // A position counts the matches of all scopes, not of each one.
    expect(query('.price >> nth=0', document, rows)).toEqual(['outer']);
    expect(query('.price >> nth=-1', document, rows)).toEqual(['last']);
    // What the first scope reaches, then what the next one adds: not document order under nested scopes.
    expect(query(':scope > .price', document, rows)).toEqual(['outer', 'tail', 'inner', 'last']);
    expect(query('.price', document, rows)).toEqual(['outer', 'inner', 'tail', 'last']);
    // A leading nth= picks among the scopes themselves.
    expect(query('nth=1 >> .price', document, rows)).toEqual(['inner']);
  });

  it('searches from the scope, never matching the scope itself', () => {
    const d2 = sections.querySelector('#d2')!;
    expect(query('p', d2)).toEqual(['p2', 'p3']);
    // The ancestor walk stops at the scope, as Playwright's does.
    expect(query('section p', d2)).toEqual([]);
    expect(query('div', d2)).toEqual([]);
  });

  it('matches text as Playwright does: lax, exact in quotes, or a regular expression', () => {
    expect(query('text=gamma', sections)).toEqual(['p3']);
    expect(query('text="Gamma"', sections)).toEqual(['p3']);
    expect(query('text="gamma"', sections)).toEqual([]);
    expect(query('"Beta"', sections)).toEqual(['p2']);
    expect(query('text=/^eps/i', sections)).toEqual(['p5']);
    expect(query('div:has-text("beta")', sections)).toEqual(['d2']);
  });

  it('evaluates :has(), :is(), :not(), and :where() whose argument holds a custom pseudo-class', () => {
    expect(query('div:has(p:has-text("gamma"))', sections)).toEqual(['d2']);
    // Shadow roots count: d3 holds p4 in its own, and d4 sits in it.
    expect(query('div:has(p:visible)', sections)).toEqual(['d1', 'd2', 'd3', 'd4']);
    // Plain :has() looks into open shadow roots too, which native CSS does not.
    expect(query('div:has(.inner)', sections)).toEqual(['d3', 'd4']);
    expect(query('#d3:has(> .inner)', sections)).toEqual(['d3']);
    // A leading combinator is relative to the element.
    expect(query('section:has(> div > p:text-is("Alpha"))', sections)).toEqual(['s1']);
    expect(query('section:has(> p:text-is("Alpha"))', sections)).toEqual([]);
    expect(query('div:not(:has-text("beta"))', sections)).toEqual(['d1', 'd3', 'd4']);
    expect(query('p:is(:text("alpha"), :text("delta"))', sections)).toEqual(['p1', 'p4']);
    expect(query('section p:where(:text("gamma"))', sections)).toEqual(['p3']);
    expect(query('div:is(:not(:has(p:text("alpha"))))', sections)).toEqual(['d2', 'd3', 'd4']);
    // A leading combinator in :is() is relative to the scope, as in Playwright.
    expect(query('div:is(> div)', sections.querySelector('#s1')!)).toEqual(['d1', 'd2']);
  });

  it('walks the combinators inside :is(), :not(), and :where() across open shadow roots', () => {
    const document = build([['html', {}, ['section', { id: 's' }, ['x-wrap', { id: 'w', shadow: [['button', { id: 'b' }]] }]]]]);
    // Native CSS stops at the shadow root: the button would have no section above it.
    expect(query('x-wrap :not(section button)', document)).toEqual([]);
    expect(query('x-wrap :not(div button)', document)).toEqual(['b']);
    expect(query('button:is(section *)', document)).toEqual(['b']);
    expect(query('button:where(section > x-wrap > *)', document)).toEqual(['b']);
  });

  it('orders combined matches as Playwright does: a host, its light subtree, its open shadow root, then its next sibling', () => {
    const document = build([
      ['html', {}, ['body', {}, ['div', { id: 'host', shadow: [['span', { id: 'inner' }], ['li', { id: 'inner-li' }]] }, ['span', { id: 'light' }]], ['li', { id: 'after' }]]],
    ]);
    expect(query('span, li', document)).toEqual(['light', 'inner', 'inner-li', 'after']);
    expect(query('li, span >> nth=2', document)).toEqual(['inner-li']);
    expect(query('span >> internal:or="li" >> nth=3', document)).toEqual(['after']);
  });

  it('finds the current element for a :scope inside :is() or :where(), as Playwright does', () => {
    const document = build([['html', {}, ['section', { id: 'outer' }, ['div', { id: 'wrapper', class: 'w' }, ['p', { id: 'a' }, 'a'], ['div', { id: 'inner' }, ['p', { id: 'b' }, 'b']]], ['p', { id: 'sib' }, 'sib']]]]);
    // Each answer is Playwright's on the same page.
    expect(query('#wrapper >> :is(:scope)', document)).toEqual(['wrapper']);
    expect(query('#wrapper >> :where(:scope)', document)).toEqual(['wrapper']);
    expect(query('#wrapper >> :is(:is(:scope))', document)).toEqual(['wrapper']);
    expect(query('#wrapper >> :is(:scope, p)', document)).toEqual(['wrapper', 'a', 'b']);
    expect(query('#wrapper >> :is(:scope ~ p)', document)).toEqual(['sib']);
    expect(query('#wrapper >> :is(:scope > p)', document)).toEqual(['a']);
    expect(query('#wrapper >> :scope > p', document)).toEqual(['a']);
    // Only a compound of pseudo-classes alone finds the scope: native CSS, or a compound before a combinator, searches under it.
    expect(query('#wrapper >> div:is(:scope)', document)).toEqual([]);
    expect(query('#wrapper >> :is(:scope) > p', document)).toEqual([]);
    expect(query('#wrapper >> :is(:scope) p', document)).toEqual([]);
    expect(query('#wrapper >> :is(.w)', document)).toEqual([]);
    expect(query('#wrapper >> :not(:scope)', document)).toEqual(['a', 'inner', 'b']);
    expect(query('#wrapper >> :has(:scope)', document)).toEqual(['a', 'inner', 'b']);
  });

  it('reads a part that starts with /, (, or .. as XPath', () => {
    vi.stubGlobal('XPathResult', { ORDERED_NODE_SNAPSHOT_TYPE: 7 });
    const document = build([['html', {}, ['body', {}, ['ul', {}, ['li', { id: 'l1' }], ['li', { id: 'l2' }]]]]]);
    expect(query('/html/body/ul/li', document)).toEqual(['l1', 'l2']);
    expect(query('(//li)[1]', document)).toEqual(['l1', 'l2']);
    expect(query('//ul >> ../ul/li', document)).toEqual(['l1', 'l2']);
    expect(document.evaluated).toEqual(['/html/body/ul/li', '(//li)[1]', '//ul', '../ul/li']);
  });

  it('keeps a >> inside quotes as part of the text', () => {
    const document = build([['html', {}, ['p', { id: 'q' }, 'a >> b']]]);
    expect(query('text="a >> b"', document)).toEqual(['q']);
    expect(query('html >> text="a >> b"', document)).toEqual(['q']);
  });

  it('reads a CSS hex escape with the whitespace that ends it', () => {
    const document = build([['html', {}, ['div', { id: 'd' }, ['p', { id: '123' }, 'One'], ['p', { id: '1a' }, 'Two']]]]);
    // `CSS.escape('123')`: the space ends the escape and is no descendant combinator.
    expect(query('#\\31 23', document)).toEqual(['123']);
    expect(query('div > #\\31 23', document)).toEqual(['123']);
    expect(query('#\\31 a', document)).toEqual(['1a']);
  });

  it('decodes the escapes of a text pseudo-class argument as a CSS string, as Playwright does', () => {
    const document = build([['html', {}, ['div', { id: 'd' }, ['p', { id: 'h' }, 'hello'], ['p', { id: 'x' }, '68 ello']]]]);
    // A hex escape takes up to six digits and one whitespace after them.
    expect(query('p:has-text("\\68 ello")', document)).toEqual(['h']);
    expect(query('p:text-is("\\000068ello")', document)).toEqual(['h']);
    expect(query('p:text("\\68\\65llo")', document)).toEqual(['h']);
    expect(query('p:text-matches("^\\68\tel+o$")', document)).toEqual(['h']);
    // An escaped line break is removed; any other escaped character is itself.
    expect(query('p:text-is("hel\\\nlo")', document)).toEqual(['h']);
    expect(query('p:text-is("he\\l\\lo")', document)).toEqual(['h']);
    // A text= body keeps each escaped character as Playwright's cssUnquote does, a hex digit too.
    expect(query('text="\\68 ello"', document)).toEqual(['x']);
  });

  it('reads U+00A0 as part of an identifier, never as a combinator', () => {
    const document = build([['html', {}, ['div', { id: 'd' }, ['button', { id: 'tier\u00a0one' }], ['button', { id: 'one' }]]]]);
    expect(query('#tier\u00a0one', document)).toEqual(['tier\u00a0one']);
    expect(query('div > #tier\u00a0one', document)).toEqual(['tier\u00a0one']);
    // CSS whitespace still separates compounds: space, tab, and the line breaks.
    expect(query('div\t>\n#one', document)).toEqual(['one']);
  });

  it('drops a CSS comment, keeping one inside a quoted string as text', () => {
    vi.stubGlobal('XPathResult', { ORDERED_NODE_SNAPSHOT_TYPE: 7 });
    const document = build([['html', {}, ['div', { id: 'd', class: 'box' }, ['p', { id: 'p' }, 'a /* b */ c'], ['p', { id: 'q' }, 'a c']]]]);
    expect(query('/* note */ .box', document)).toEqual(['d']);
    expect(query('/* a */ /* b */ div >> /* inner */ > p', document)).toEqual(['p', 'q']);
    expect(query('div/* note */.box', document)).toEqual(['d']);
    expect(query('div /* comment */ > p', document)).toEqual(['p', 'q']);
    expect(query('div/* a */ /* b */p/**/', document)).toEqual(['p', 'q']);
    expect(query('p:text-is("a /* b */ c")', document)).toEqual(['p']);
    expect(() => query('/* nothing */', document)).toThrow(/^invalid: /);
    expect(() => query('p:has(/* nothing */)', document)).toThrow(/^invalid: /);
    // Explicit xpath= still reads a path starting with `/*` as XPath.
    query('xpath=/*/div', document);
    expect(document.evaluated).toEqual(['/*/div']);
  });

  it('drops a selector the browser refuses from :is() and :where(), refusing it anywhere else', () => {
    const document = build([['html', {}, ['div', { id: 'd' }, ['button', { id: 'ok', class: 'ok' }], ['button', { id: 'other' }]]]]);
    expect(query('button:is(.ok, :-moz-focusring)', document)).toEqual(['ok']);
    expect(query('button:where(:-moz-focusring, .ok)', document)).toEqual(['ok']);
    expect(query('button:is(:-moz-focusring)', document)).toEqual([]);
    for (const selector of ['button:not(.ok, :-moz-focusring)', 'div:has(.ok, :-moz-focusring)', 'button, :-moz-focusring', 'div:has(button:is(.ok, :-moz-focusring), :-moz-focusring)']) {
      expect(() => query(selector, document), selector).toThrow(/^invalid: /);
    }
  });

  it('drops the branch of :is() and :where() that holds a refused selector in a nested :not() or :has()', () => {
    const document = build([['html', {}, ['div', { id: 'd' }, ['button', { id: 'ok', class: 'ok' }], ['button', { id: 'other' }]]]]);
    expect(query('button:is(.ok, :not(:-moz-focusring))', document)).toEqual(['ok']);
    expect(query('button:where(:not(.x, :-moz-focusring), .ok)', document)).toEqual(['ok']);
    expect(query('div:is(:has(:-moz-focusring), #d)', document)).toEqual(['d']);
    expect(query('button:is(.ok, :not(:not(:-moz-focusring)))', document)).toEqual(['ok']);
    expect(query('button:is(:not(:-moz-focusring))', document)).toEqual([]);
    // A strict list stays strict at the top, and a syntax error is refused inside a forgiving list, as Playwright refuses it.
    for (const selector of ['button:not(:is(.ok), :not(:-moz-focusring))', 'button:is(.ok,,.other)', 'button:is(.ok, )', 'button:is(, .ok)', 'button:is(.ok, :not(:text(ok)))', 'button:is(.ok, :not(.x >))']) {
      expect(() => query(selector, document), selector).toThrow(/^invalid: /);
    }
  });

  it('takes only quoted strings as the arguments of :has-text(), :text(), :text-is(), and :text-matches(), as Playwright does', () => {
    // Playwright reads an unquoted argument as a selector: a regular expression literal is a token error, a word not a string.
    for (const selector of ['p:has-text(/gam+a/i)', 'p:text(/gamma/)', 'p:text-is(/Gamma/)', 'p:text-matches(/gam+a/)', 'p:has-text(gamma)', 'p:text-matches("gam+a", i)', 'p:has-text(12)', 'p:has-text()', 'p:has-text("gamma",)', 'p:has-text("a" "b")', 'p:has-text("a", "b")', 'p:visible()', 'p:visible("x")', 'p:scope("x")', '.absent >> p:has-text(gamma)']) {
      expect(() => query(selector, sections), selector).toThrow(/^invalid: /);
    }
    expect(query('p:has-text("gam")', sections)).toEqual(['p3']);
    expect(query("p:text-is('Gamma')", sections)).toEqual(['p3']);
    expect(query('p:text-matches("^GAM", "i")', sections)).toEqual(['p3']);
    // Text that looks like a regular expression, quoted, is text.
    expect(query('p:has-text("/gam+a/")', sections)).toEqual([]);
  });

  it('refuses what it cannot parse with an invalid: message', () => {
    for (const selector of ['div[', 'p::', 'unknown-engine=x', 'text=/(/', 'div >>', 'div >', ', p', 'nth=one', 'internal:has=div']) {
      expect(() => query(selector, sections), selector).toThrow(/^invalid: /);
    }
  });

  it('refuses Playwright syntax it does not implement with an unsupported: message', () => {
    for (const selector of ['left-of=div', 'internal:role=button', 'p:nth-match(div, 2)', 'p:right-of(div)']) {
      expect(() => query(selector, sections), selector).toThrow(/^unsupported: /);
    }
  });

  it('checks every part and nested selector before it searches, so a part after one that matches nothing is still refused', () => {
    for (const selector of ['.absent >> left-of=div', '.absent >> internal:has="left-of=div"', 'p >> nth=5 >> internal:role=button', '.absent >> p:nth-match(div, 2)', '.absent >> left-of:light=div']) {
      expect(() => query(selector, sections), selector).toThrow(/^unsupported: /);
    }
    for (const selector of ['.absent >> div[', '.absent >> unknown-engine=x', '.absent >> internal:chain="p >> div["', '.absent >> xpath:light=//p', '.absent >> internal:has:light="p"']) {
      expect(() => query(selector, sections), selector).toThrow(/^invalid: /);
    }
  });

  it('preserves trailing non-ASCII whitespace such as U+00A0 in CSS identifiers', () => {
    const document = build([['html', {}, ['div', { id: 'd' }, ['button', { id: 'row' }], ['button', { id: 'row\u00a0' }]]]]);
    expect(query('#row\u00a0', document)).toEqual(['row\u00a0']);
    expect(query('#row', document)).toEqual(['row']);
  });

  it('validates :text-matches() regexes and XPath syntax at parse time even when nothing matches', () => {
    expect(() => query('#missing:text-matches("[")', sections)).toThrow(/^invalid: /);
    expect(() => query('xpath=//*[', sections, [])).toThrow(/^invalid: /);
    expect(() => query('.absent >> xpath=//*[', sections)).toThrow(/^invalid: /);
    expect(query('xpath=.//p', sections, [])).toEqual([]);
  });

  it('memoizes ancestor walks so deep descendant chains do not blow up exponentially', () => {
    let inner: Spec = ['span', { id: 'leaf' }];
    for (let depth = 0; depth < 40; depth += 1) inner = ['div', { id: `d${depth}` }, inner];
    const deep = build([['html', {}, inner]]);
    expect(query('section div div div div div div div div div span', deep)).toEqual([]);
    const matching = build([['html', {}, ['section', { id: 's' }, inner]]]);
    expect(query('section div div div div div div div div div span', matching)).toEqual(['leaf']);
  });

  it('validates text engine regexes at parse time even when scopes are empty or a preceding part matches nothing', () => {
    for (const selector of ['text=/[/', 'internal:text=/[/', 'internal:has-text=/[/', 'internal:has-not-text=/[/']) {
      expect(() => query(selector, sections, []), selector).toThrow(/^invalid: /);
      expect(() => query(`.absent >> ${selector}`, sections), selector).toThrow(/^invalid: /);
    }
  });

  it('memoizes general sibling (~) scans so thousands of siblings finish in linear time', () => {
    const count = 5_000;
    const siblings: Spec[] = Array.from({ length: count }, (_, i) => ['p', { id: `p${i}` }]);
    const none = build([['html', {}, ['div', { id: 'wrap' }, ...siblings]]]);
    expect(query('span ~ p', none)).toEqual([]);
    // Sharing the memo across :is()/:where()/:not() keeps nested sibling scans linear too.
    expect(query('p:is(span ~ p)', none)).toEqual([]);
    expect(query('p:not(span ~ p)', none)).toHaveLength(count);
    const withMatch = build([['html', {}, ['div', { id: 'wrap' }, ...siblings.slice(0, 2_500), ['span', { id: 'mid' }], ...siblings.slice(2_500)]]]);
    const found = query('span ~ p', withMatch);
    expect(found).toHaveLength(2_500);
    expect(found[0]).toBe('p2500');
    expect(found[found.length - 1]).toBe(`p${count - 1}`);
    expect(query('p:is(span ~ p)', withMatch)).toEqual(found);
    expect(query('p:not(span ~ p)', withMatch)).toHaveLength(2_500);
  });
});
