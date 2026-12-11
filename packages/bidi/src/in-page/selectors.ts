/**
 * Playwright's selector language, evaluated in the page: the selectors a
 * test passes to `browser.locator` on `@e2e-dev/web` mean the same here.
 * The page library sends it as source text (`page-lib.ts`), so it is one
 * self-contained function: no imports beyond types, no module-scope
 * references, every helper inside the body.
 *
 * What it reads, as Playwright 1.65 reads it:
 *
 * - A chain of parts joined by `>>`, each searched from every match of the
 *   part before it; a quote keeps a `>>` inside it, and `*` before a part
 *   captures it (`a >> *b >> c` is `b` inside `a` with a `c` inside it).
 * - `css=` (the default): CSS that crosses into open shadow roots, its
 *   combinators included (`host > .inside`), never into closed ones, plus
 *   `:has-text()`, `:text()`, `:text-is()`, `:text-matches()`, `:visible`,
 *   and `:scope`, inside `:has()`, `:is()`, `:not()`, and `:where()` too,
 *   which this engine evaluates, so their combinators cross open shadow
 *   roots and `:has()` looks into those under the element as well.
 *   `css:light=` stays out of shadow roots.
 * - `xpath=` (the default for a part starting with `/`, `(`, or `..`, which
 *   no CSS selector can start with), from the scope: an absolute path
 *   searched from an element is made relative to it.
 * - `text=` (the default for a quoted part) and `internal:text=`,
 *   `internal:has-text=`, `internal:has-not-text=`, with Playwright's
 *   matching: a quoted body is exact, `/re/flags` a regular expression, and
 *   anything else a case-insensitive substring of the whitespace-normalized
 *   text.
 * - `nth=`, `visible=`, `id=`, `data-testid=`, `data-test-id=`,
 *   `data-test=`, and the nested `internal:has=`, `internal:has-not=`,
 *   `internal:and=`, `internal:or=`, and `internal:chain=`.
 *
 * With `scopes`, the first part searches from each of them in turn, as a
 * Playwright chain `within >> selector` does from the matches of `within`:
 * every part then runs over the combined, ordered matches of the part
 * before, so `nth=` picks among all of them. `root` stays the search root of
 * `internal:and=` and `internal:or=`, as in Playwright.
 *
 * A selector it cannot read throws an error whose message starts with
 * `invalid:`; one in Playwright's language it does not implement (a layout
 * part such as `left-of=`, `internal:role=`, `:nth-match()`), one that
 * starts with `unsupported:`.
 */
export const querySelectorAllFunction = (selector: string, root: Document | Element, scopes?: readonly Element[]): Element[] => {
  interface Part {
    readonly name: string;
    readonly body: string;
    readonly nested?: Parsed;
    /** A `css=` part's selector list, parsed once with the selector. */
    readonly css?: Complex[];
    /** A text engine part's matcher, compiled once when parsed so invalid regexes fail even when nothing matches. */
    readonly text?: { readonly matcher: TextMatcher; readonly kind: 'regex' | 'strict' | 'lax' };
  }
  interface Parsed {
    readonly parts: Part[];
  }
  interface Func {
    readonly name: string;
    /** A custom pseudo-class's quoted string arguments, checked against its arity when parsed. */
    readonly args: string[];
    /** The selector list of `:has()`, `:is()`, `:not()`, or `:where()`, which this engine evaluates. */
    readonly selectors?: Complex[];
    /** The compiled regular expression of `:text-matches()`, compiled when parsed so invalid syntax fails even when nothing matches. */
    readonly regex?: RegExp;
  }
  interface Compound {
    readonly css: string;
    readonly funcs: Func[];
    /** How this compound relates to the one before it: '' a descendant, '>' a child, '+' and '~' siblings. */
    readonly combinator: string;
  }
  type Complex = Compound[];
  interface Context {
    /** The element or document the search runs from; never a match itself, and an ancestor walk stops at it. */
    readonly scope: Document | Element;
    /** What `:scope` matches: the search root, or the document's root element. */
    readonly original: Document | Element;
    readonly pierce: boolean;
  }
  interface ElementText {
    full: string;
    normalized: string;
    immediate: string[];
  }
  type TextMatcher = (text: ElementText) => boolean;

  /** CSS whitespace: space, tab, and the line breaks, never U+00A0, which CSS reads as part of an identifier as it does any non-ASCII character. */
  const cssWhitespace = /[ \t\n\r\f]/;
  const trimCss = (text: string): string => text.replace(/^[ \t\n\r\f]+|[ \t\n\r\f]+$/g, '');

  const invalid = (message: string): Error => new Error(`invalid: ${message}`);
  const unsupported = (message: string): Error => new Error(`unsupported: ${message}`);

  const NESTED = ['internal:has', 'internal:has-not', 'internal:and', 'internal:or', 'internal:chain'];
  /** The engines that read a `:light` suffix: they stay out of shadow roots with it. */
  const LIGHT_ENGINES = ['css', 'text', 'id', 'data-testid', 'data-test-id', 'data-test'];
  /** Every engine this function reads; any other in Playwright's language is in `UNSUPPORTED_ENGINES`, and the rest is unknown. */
  const ENGINES = [...LIGHT_ENGINES, ...NESTED, 'xpath', 'internal:text', 'internal:has-text', 'internal:has-not-text', 'visible', 'internal:describe', 'nth'];
  const UNSUPPORTED_ENGINES = ['left-of', 'right-of', 'above', 'below', 'near', 'internal:role', 'internal:label', 'internal:attr', 'internal:testid', 'internal:control', 'role', 'aria-ref', 'aria-template'];
  const CUSTOM_PSEUDOS = ['has-text', 'text', 'text-is', 'text-matches', 'visible', 'scope'];
  /** The native pseudo-classes that take a selector list: always evaluated here, as Playwright does, so their combinators cross open shadow roots too. */
  const LIST_PSEUDOS = ['has', 'is', 'not', 'where'];
  const UNSUPPORTED_PSEUDOS = ['light', 'nth-match', 'left-of', 'right-of', 'above', 'below', 'near'];

  /**
   * One part's engine checked before anything is searched, as Playwright's
   * `parseSelector` checks every engine of the chain and of its nested
   * selectors and parses each CSS part: a part after one that matches
   * nothing is still refused. Returns a `css=` part's parsed selector list.
   */
  const normalizeWhiteSpace = (text: string): string => text.replace(/[​­]/g, '').trim().replace(/\s+/g, ' ');

  /** A quoted `text=` body's value, as Playwright's `cssUnquote` reads it: its quotes removed and each escaped character kept, a hex escape too. */
  const unquoteCss = (text: string): string => {
    const inner = text.substring(1, text.length - 1);
    let out = '';
    for (let index = 0; index < inner.length; index += 1) {
      if (inner[index] === '\\' && index + 1 < inner.length) index += 1;
      out += inner[index];
    }
    return out;
  };

  /** A text selector's body as Playwright's `createTextMatcher` reads it. */
  const textMatcher = (body: string, internal: boolean): { readonly matcher: TextMatcher; readonly kind: 'regex' | 'strict' | 'lax' } => {
    if (body[0] === '/' && body.lastIndexOf('/') > 0) {
      const slash = body.lastIndexOf('/');
      let re: RegExp;
      try {
        re = new RegExp(body.substring(1, slash), body.substring(slash + 1));
      } catch (error) {
        throw invalid(`${body} is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`);
      }
      return {
        kind: 'regex',
        matcher: (text) => {
          re.lastIndex = 0;
          return re.test(text.full);
        },
      };
    }
    const unquote = (text: string): string => {
      if (!internal) return unquoteCss(text);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw invalid(`malformed text selector: ${body}`);
      }
      if (typeof parsed !== 'string') throw invalid(`malformed text selector: ${body}`);
      return parsed;
    };
    let text = body;
    let strict = false;
    if (text.length > 1 && text[0] === '"' && text[text.length - 1] === '"') {
      text = unquote(text);
      strict = true;
    } else if (internal && text.length > 2 && text[0] === '"' && text[text.length - 2] === '"' && (text[text.length - 1] === 'i' || text[text.length - 1] === 's')) {
      strict = text[text.length - 1] === 's';
      text = unquote(text.substring(0, text.length - 1));
    } else if (text.length > 1 && text[0] === "'" && text[text.length - 1] === "'") {
      text = unquote(text);
      strict = true;
    }
    const wanted = normalizeWhiteSpace(text);
    if (strict) {
      if (internal) return { kind: 'strict', matcher: (value) => value.normalized === wanted };
      return {
        kind: 'strict',
        matcher: (value) => (wanted === '' && value.immediate.length === 0) || value.immediate.some((piece) => normalizeWhiteSpace(piece) === wanted),
      };
    }
    const lower = wanted.toLowerCase();
    return { kind: 'lax', matcher: (value) => value.normalized.toLowerCase().indexOf(lower) !== -1 };
  };

  const pristineRecord = Reflect.get(globalThis, 'e2e.pristine') as unknown;
  const pristineFn = <F extends (...args: never[]) => unknown>(name: string): F | undefined => {
    if (typeof pristineRecord !== 'object' || pristineRecord === null) return undefined;
    const value = Reflect.get(pristineRecord, name) as unknown;
    return typeof value === 'function' ? (value as F) : undefined;
  };
  const pristineCreateExpression = pristineFn<Document['createExpression']>('createExpression');
  const pristineEvaluateXPath = pristineFn<Document['evaluate']>('evaluateXPath');
  const validateXPath = (body: string): void => {
    const doc = root.ownerDocument ?? (root as Document);
    const nativeDoc = typeof Document !== 'undefined' && doc instanceof Document;
    const createExpr = nativeDoc ? (pristineCreateExpression ?? Document.prototype.createExpression) : doc.createExpression;
    if (typeof createExpr === 'function') {
      try {
        createExpr.call(doc, body, null);
      } catch (error) {
        throw invalid(`${JSON.stringify(body)} is not a valid XPath expression: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    const evalXPath = nativeDoc ? (pristineEvaluateXPath ?? Document.prototype.evaluate) : doc.evaluate;
    try {
      evalXPath.call(doc, body, doc.createDocumentFragment(), null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    } catch (error) {
      throw invalid(`${JSON.stringify(body)} is not a valid XPath expression: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const checkPart = (name: string, body: string): Pick<Part, 'css' | 'text'> => {
    const light = name.endsWith(':light');
    const engine = light ? name.substring(0, name.length - ':light'.length) : name;
    if (UNSUPPORTED_ENGINES.indexOf(engine) !== -1) throw unsupported(`the "${engine}" selector engine is not supported`);
    if (light ? LIGHT_ENGINES.indexOf(engine) === -1 : ENGINES.indexOf(engine) === -1) throw invalid(`unknown selector engine "${name}"`);
    if (engine === 'css') return { css: parseCss(body) };
    if (engine === 'xpath') validateXPath(body);
    if (engine === 'text' || engine === 'internal:text' || engine === 'internal:has-text' || engine === 'internal:has-not-text') {
      return { text: textMatcher(body, engine !== 'text') };
    }
    return {};
  };

  /** A selector string's parts, split at each `>>` outside quotes, as Playwright's `parseSelectorString` splits them. */
  const parseSelector = (source: string): Parsed => {
    const parts: Part[] = [];
    let capture = -1;
    let index = 0;
    let start = 0;
    let quote: string | undefined;
    const append = (): void => {
      const part = trimCss(source.substring(start, index));
      const eq = part.indexOf('=');
      let name: string;
      let body: string;
      if (eq !== -1 && /^[a-zA-Z_0-9-+:*]+$/.test(trimCss(part.substring(0, eq)))) {
        name = trimCss(part.substring(0, eq));
        body = part.substring(eq + 1);
      } else if (part.length > 1 && ((part[0] === '"' && part[part.length - 1] === '"') || (part[0] === "'" && part[part.length - 1] === "'"))) {
        name = 'text';
        body = part;
      } else if ((part.startsWith('/') && !part.startsWith('/*')) || part.startsWith('(') || part.startsWith('..')) {
        // Playwright takes `//` and `..`; a CSS selector cannot start with `/` (except a `/* ... */` comment) or `(`, so an absolute path and a parenthesized expression are XPath too, as this engine always read them.
        name = 'xpath';
        body = part;
      } else {
        name = 'css';
        body = part;
      }
      if (name.startsWith('*')) {
        if (capture !== -1) throw invalid('only one of the selectors can capture using the * modifier');
        capture = parts.length;
        name = name.substring(1);
      }
      if (part === '') throw invalid('a selector part is empty');
      if (NESTED.indexOf(name) !== -1) {
        let inner: unknown;
        try {
          inner = JSON.parse(`[${body}]`);
        } catch {
          throw invalid(`malformed selector: ${name}=${body}`);
        }
        if (!Array.isArray(inner) || inner.length !== 1 || typeof inner[0] !== 'string') throw invalid(`malformed selector: ${name}=${body}`);
        parts.push({ name, body, nested: parseSelector(inner[0]) });
      } else {
        const compiled = checkPart(name, body);
        parts.push({ name, body, ...compiled });
      }
    };
    if (source.indexOf('>>') === -1) {
      index = source.length;
      append();
    } else {
      // A `text=` body keeps its quotes literally, as Playwright's parser reads it.
      const ignoresQuote = (): boolean => {
        const match = /^\s*text\s*=(.*)$/.exec(source.substring(start, index));
        return match !== null && match[1] !== '';
      };
      while (index < source.length) {
        const c = source[index];
        if (c === '\\' && index + 1 < source.length) index += 2;
        else if (c === quote) {
          quote = undefined;
          index += 1;
        } else if (quote === undefined && (c === '"' || c === "'" || c === '`') && !ignoresQuote()) {
          quote = c;
          index += 1;
        } else if (quote === undefined && c === '>' && source[index + 1] === '>') {
          append();
          index += 2;
          start = index;
        } else index += 1;
      }
      append();
    }
    if (NESTED.indexOf(parts[0]!.name) !== -1) throw invalid(`"${parts[0]!.name}" selector cannot be first`);
    if (capture === -1 || capture === parts.length - 1) return { parts };
    // `a >> *b >> c` is `b` inside `a` with a `c` inside it.
    const rest: Parsed = { parts: parts.slice(capture + 1) };
    return { parts: [...parts.slice(0, capture + 1), { name: 'internal:has', body: '', nested: rest }] };
  };

  /** The index just past the quoted string that starts at `start`. */
  const endOfString = (text: string, start: number): number => {
    const quote = text[start];
    let index = start + 1;
    while (index < text.length && text[index] !== quote) index += text[index] === '\\' ? 2 : 1;
    if (index >= text.length) throw invalid(`unterminated string in ${JSON.stringify(text)}`);
    return index + 1;
  };

  /** The index of the bracket that closes the one at `start`, past nested brackets and quoted strings. */
  const closing = (text: string, start: number): number => {
    const open = text[start];
    const close = open === '(' ? ')' : ']';
    let depth = 0;
    let index = start;
    while (index < text.length) {
      const c = text[index];
      if (c === '\\') index += 2;
      else if (c === '"' || c === "'") index = endOfString(text, index);
      else {
        if (c === open) depth += 1;
        else if (c === close) {
          depth -= 1;
          if (depth === 0) return index;
        }
        index += 1;
      }
    }
    throw invalid(`unclosed ${open} in ${JSON.stringify(text)}`);
  };

  /**
   * A CSS string token's value, as Playwright's CSS tokenizer decodes the
   * argument of a pseudo-class (CSS Syntax, "consume a string token"): a hex
   * escape is one to six hex digits and the one whitespace that ends it
   * (`"\\68 ello"` is `hello`), a code point past U+10FFFF is U+FFFD, an
   * escaped line break is removed, and any other escaped character is kept.
   */
  const cssString = (text: string): string => {
    const inner = text.substring(1, text.length - 1);
    let out = '';
    let index = 0;
    while (index < inner.length) {
      const c = inner[index]!;
      index += 1;
      if (c !== '\\') {
        out += c;
        continue;
      }
      const next = inner[index];
      if (next === undefined) continue;
      if (next === '\n' || next === '\r' || next === '\f') {
        index += next === '\r' && inner[index + 1] === '\n' ? 2 : 1;
        continue;
      }
      const hex = /^[0-9a-fA-F]{1,6}/.exec(inner.substring(index, index + 6));
      if (hex === null) {
        out += next;
        index += 1;
        continue;
      }
      index += hex[0].length;
      const value = parseInt(hex[0], 16);
      out += String.fromCodePoint(value > 0x10ffff ? 0xfffd : value);
      const after = inner[index];
      if (after === '\r' && inner[index + 1] === '\n') index += 2;
      else if (after === ' ' || after === '\t' || after === '\n' || after === '\r' || after === '\f') index += 1;
    }
    return out;
  };

  /** How many arguments each custom pseudo-class takes, at least and at most. */
  const PSEUDO_ARITY: Record<string, readonly [number, number]> = { 'has-text': [1, 1], text: [1, 1], 'text-is': [1, 1], 'text-matches': [1, 2], visible: [0, 0], scope: [0, 0] };

  /**
   * The arguments of custom pseudo-class `name`, split at top-level commas.
   * Each must be a quoted string, as Playwright reads them: an unquoted
   * argument is a selector there, so `:has-text(hello)` and
   * `:has-text(/hel+o/)` are refused, never read as text or a regular
   * expression. An empty argument, as in `:visible()`, is refused too.
   */
  const pseudoArgs = (name: string, text: string): string[] => {
    const args: string[] = [];
    let start = 0;
    let index = 0;
    const push = (): void => {
      const arg = trimCss(text.substring(start, index));
      if (arg === '') throw invalid(`:${name}() has an empty argument`);
      const quote = arg[0];
      if ((quote !== '"' && quote !== "'") || endOfString(arg, 0) !== arg.length) throw invalid(`:${name}() takes quoted strings, not ${arg}`);
      args.push(cssString(arg));
    };
    while (index < text.length) {
      const c = text[index];
      if (c === '\\') index += 2;
      else if (c === '"' || c === "'") index = endOfString(text, index);
      else if (c === '(' || c === '[') index = closing(text, index) + 1;
      else if (c === ',') {
        push();
        index += 1;
        start = index;
      } else index += 1;
    }
    push();
    return args;
  };

  /**
   * The errors that mean the browser refused a selector's native CSS, as
   * opposed to a syntax error: a forgiving list drops the branch that raised
   * one, however deep in that branch it was raised.
   */
  const refusals: unknown[] = [];

  /** A selector list's selectors as text, split at each comma outside quotes, brackets, and parentheses. */
  const splitList = (text: string): string[] => {
    const branches: string[] = [];
    let start = 0;
    let index = 0;
    while (index < text.length) {
      const c = text[index];
      if (c === '\\') index += 2;
      else if (c === '"' || c === "'") index = endOfString(text, index);
      else if (c === '(' || c === '[') index = closing(text, index) + 1;
      else if (c === ',') {
        branches.push(text.substring(start, index));
        index += 1;
        start = index;
      } else index += 1;
    }
    branches.push(text.substring(start));
    return branches;
  };

  /**
   * A CSS selector list as complex selectors of compounds, the way
   * Playwright's evaluator walks them: each compound keeps its native CSS,
   * checked with `matches`, apart from the custom pseudo-classes, and the
   * combinators between compounds are walked here, so they cross shadow roots.
   * A complex selector that starts with a combinator is relative to the
   * scope, as Playwright's parser reads it: `> p` is `:scope > p`, in a part
   * (`host >> > p`) and in `:has(> p)` alike. A `forgiving` list, the
   * argument of `:is()` and `:where()`, drops a selector whose native CSS the
   * browser refuses, as CSS does, also one the browser refuses inside a
   * nested `:not()` or `:has()`, where any other list is refused whole. A
   * syntax error is refused in a forgiving list too, as Playwright refuses it.
   */
  const parseCss = (source: string, forgiving = false): Complex[] => {
    // A comment is no token, as in Playwright's CSS tokenizer: dropped before anything reads the text, so its whitespace is no combinator. One inside a quoted string is text.
    let text = '';
    for (let at = 0; at < source.length; ) {
      const c = source[at]!;
      if (c === '\\') {
        text += source.substring(at, at + 2);
        at += 2;
      } else if (c === '"' || c === "'") {
        const end = endOfString(source, at);
        text += source.substring(at, end);
        at = end;
      } else if (c === '/' && source[at + 1] === '*') {
        const end = source.indexOf('*/', at + 2);
        at = end === -1 ? source.length : end + 2;
      } else {
        text += c;
        at += 1;
      }
    }
    if (forgiving) {
      const kept: Complex[] = [];
      for (const branch of splitList(text)) {
        if (trimCss(branch) === '') throw invalid(`unexpected "," in ${JSON.stringify(text)}`);
        try {
          kept.push(...parseCss(branch));
        } catch (error) {
          if (refusals.indexOf(error) === -1) throw error;
        }
      }
      return kept;
    }
    const complexes: Complex[] = [];
    let compounds: Compound[] = [];
    let css = '';
    let funcs: Func[] = [];
    let combinator = '';
    const flush = (): boolean => {
      if (trimCss(css) === '' && funcs.length === 0) return false;
      compounds.push({ css: trimCss(css), funcs, combinator });
      css = '';
      funcs = [];
      combinator = '';
      return true;
    };
    let index = 0;
    while (index < text.length) {
      const c = text[index]!;
      if (c === '\\') {
        // A hex escape takes up to six digits and the one whitespace that ends it (`#\31 23` is the id `123`); any other escape, one character.
        const hex = /^\\[0-9a-fA-F]{1,6}(?:\r\n|[ \t\n\r\f])?/.exec(text.substring(index));
        const length = hex === null ? 2 : hex[0].length;
        css += text.substring(index, index + length);
        index += length;
      } else if (c === '"' || c === "'") {
        const end = endOfString(text, index);
        css += text.substring(index, end);
        index = end;
      } else if (c === '[') {
        const end = closing(text, index) + 1;
        css += text.substring(index, end);
        index = end;
      } else if (c === ':') {
        const match = /^(::?)([-a-zA-Z0-9_]+)/.exec(text.substring(index));
        const name = match === null ? '' : match[2]!.toLowerCase();
        if (match !== null && match[1] === ':' && UNSUPPORTED_PSEUDOS.indexOf(name) !== -1) throw unsupported(`the :${name}() pseudo-class is not supported`);
        if (match !== null && match[1] === ':' && LIST_PSEUDOS.indexOf(name) !== -1 && text[index + match[0].length] === '(') {
          const open = index + match[0].length;
          const end = closing(text, open);
          // Always here, as Playwright's evaluator does: native CSS neither looks into the open shadow roots under the element (`:has()`) nor walks an ancestor combinator past a shadow root (`:is()`, `:not()`, `:where()`).
          funcs.push({ name, args: [], selectors: parseCss(text.substring(open + 1, end), name === 'is' || name === 'where') });
          index = end + 1;
        } else if (match !== null && match[1] === ':' && CUSTOM_PSEUDOS.indexOf(name) !== -1) {
          index += match[0].length;
          let args: string[] = [];
          if (text[index] === '(') {
            const end = closing(text, index);
            args = pseudoArgs(name, text.substring(index + 1, end));
            index = end + 1;
          }
          const [least, most] = PSEUDO_ARITY[name]!;
          if (args.length < least || args.length > most) {
            if (most === 0) throw invalid(`:${name} takes no arguments`);
            throw invalid(name === 'text-matches' ? ':text-matches() expects a regular expression body and optional flags' : `:${name}() expects a single string`);
          }
          if (name === 'text-matches') {
            let regex: RegExp;
            try {
              regex = new RegExp(args[0]!, args[1]);
            } catch (error) {
              throw invalid(`:text-matches() has an invalid regular expression: ${error instanceof Error ? error.message : String(error)}`);
            }
            funcs.push({ name, args, regex });
          } else {
            funcs.push({ name, args });
          }
        } else {
          const head = match === null ? ':' : match[0];
          css += head;
          index += head.length;
          if (text[index] === '(') {
            const end = closing(text, index) + 1;
            css += text.substring(index, end);
            index = end;
          }
        }
      } else if (c === ',') {
        if (!flush()) throw invalid(`unexpected "," in ${JSON.stringify(text)}`);
        complexes.push(compounds);
        compounds = [];
        index += 1;
      } else if (cssWhitespace.test(c) || c === '>' || c === '+' || c === '~') {
        let next = index;
        let found = '';
        while (next < text.length && (cssWhitespace.test(text[next]!) || text[next] === '>' || text[next] === '+' || text[next] === '~')) {
          if (!cssWhitespace.test(text[next]!)) {
            if (found !== '') throw invalid(`two combinators in a row in ${JSON.stringify(text)}`);
            found = text[next]!;
          }
          next += 1;
        }
        const ended = next >= text.length || text[next] === ',';
        if (ended && found !== '') throw invalid(`a combinator with nothing after it in ${JSON.stringify(text)}`);
        if (!ended) {
          const had = trimCss(css) !== '' || funcs.length > 0;
          if (!had && compounds.length === 0) combinator = found;
          else {
            if (!flush()) throw invalid(`two combinators in a row in ${JSON.stringify(text)}`);
            combinator = found;
          }
        }
        index = next;
      } else {
        css += c;
        index += 1;
      }
    }
    if (!flush() && (compounds.length > 0 || complexes.length > 0)) throw invalid(`a selector ends with a combinator or comma: ${JSON.stringify(text)}`);
    if (compounds.length === 0) throw invalid(`an empty CSS selector`);
    complexes.push(compounds);
    // A leading combinator relates the first compound to the scope.
    for (const complex of complexes) if (complex[0]!.combinator !== '') complex.unshift({ css: '', funcs: [{ name: 'scope', args: [] }], combinator: '' });
    // A compound's native part must parse on its own; checked once here, so a selector that matches nothing is still refused.
    const probe = (root.ownerDocument ?? (root as Document)).createDocumentFragment();
    for (const complex of complexes) {
      for (const compound of complex) {
        try {
          if (compound.css !== '') probe.querySelector(compound.css);
        } catch {
          const refusal = invalid(`${JSON.stringify(text)} is not a valid selector`);
          refusals.push(refusal);
          throw refusal;
        }
      }
    }
    return complexes;
  };

  /** The parent an ancestor walk goes to: the element's parent, or the host of the shadow root it is in. */
  const parentOf = (el: Element, context: Context): Element | null => {
    if (el === context.scope) return null;
    if (el.parentElement !== null) return el.parentElement;
    const parent = el.parentNode;
    return context.pierce && parent !== null && parent.nodeType === 11 && (parent as ShadowRoot).host !== undefined ? (parent as ShadowRoot).host : null;
  };

  /** The elements a native selector matches under `scope`, and in every open shadow root below it when the context pierces. */
  const queryCss = (context: Context, css: string): Element[] => {
    const out: Element[] = [];
    const visit = (at: Document | Element | ShadowRoot): void => {
      for (const el of Array.from(at.querySelectorAll(css))) out.push(el);
      if (!context.pierce) return;
      if (at.nodeType === 1 && (at as Element).shadowRoot !== null) visit((at as Element).shadowRoot!);
      for (const el of Array.from(at.querySelectorAll('*'))) if (el.shadowRoot !== null) visit(el.shadowRoot);
    };
    visit(context.scope);
    return out;
  };

  const textCache = new Map<Node, ElementText>();
  const skipsText = (el: Element): boolean =>
    el.nodeName === 'SCRIPT' || el.nodeName === 'NOSCRIPT' || el.nodeName === 'STYLE' || (el.ownerDocument.head !== null && el.ownerDocument.head.contains(el));
  /** An element's text as Playwright's text engines read it: text nodes and child elements in order, an open shadow root's after. */
  const elementText = (node: Element | ShadowRoot): ElementText => {
    const known = textCache.get(node);
    if (known !== undefined) return known;
    let value: ElementText = { full: '', normalized: '', immediate: [] };
    if (node.nodeType !== 1 || !skipsText(node as Element)) {
      const input = node as HTMLInputElement;
      if (node.nodeName === 'INPUT' && (input.type === 'submit' || input.type === 'button' || input.type === 'reset')) {
        value = { full: input.value, normalized: normalizeWhiteSpace(input.value), immediate: [input.value] };
      } else {
        let immediate = '';
        for (let child = node.firstChild; child !== null; child = child.nextSibling) {
          if (child.nodeType === 3) {
            value.full += child.nodeValue ?? '';
            immediate += child.nodeValue ?? '';
          } else if (child.nodeType !== 8) {
            if (immediate !== '') value.immediate.push(immediate);
            immediate = '';
            if (child.nodeType === 1) value.full += elementText(child as Element).full;
          }
        }
        if (immediate !== '') value.immediate.push(immediate);
        if (node.nodeType === 1 && (node as Element).shadowRoot !== null) value.full += elementText((node as Element).shadowRoot!).full;
        if (value.full !== '') value.normalized = normalizeWhiteSpace(value.full);
      }
    }
    textCache.set(node, value);
    return value;
  };
  /** Whether the element's text matches, and whether a child element's text matches too. */
  const matchesText = (el: Element, matcher: TextMatcher): 'none' | 'self' | 'selfAndChildren' => {
    if (skipsText(el) || !matcher(elementText(el))) return 'none';
    for (let child = el.firstChild; child !== null; child = child.nextSibling) {
      if (child.nodeType === 1 && matcher(elementText(child as Element))) return 'selfAndChildren';
    }
    if (el.shadowRoot !== null && matcher(elementText(el.shadowRoot))) return 'selfAndChildren';
    return 'self';
  };

  /** Whether a text node paints: its range has a box. */
  const isVisibleText = (node: Node): boolean => {
    const range = node.ownerDocument!.createRange();
    range.selectNode(node);
    const rect = range.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  /** Playwright's `isElementVisible`: a box with a size, shown by `checkVisibility` and a `visible` visibility; `display: contents` by its children. */
  const isVisible = (el: Element): boolean => {
    const style = el.ownerDocument.defaultView?.getComputedStyle(el);
    if (style === undefined) return true;
    if (style.display === 'contents') {
      for (let child = el.firstChild; child !== null; child = child.nextSibling) {
        if (child.nodeType === 1 && isVisible(child as Element)) return true;
        if (child.nodeType === 3 && isVisibleText(child)) return true;
      }
      return false;
    }
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false;
    if (style.visibility !== 'visible') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  /** Whether `el` passes one custom pseudo-class. */
  const matchesFunc = (el: Element, func: Func, context: Context): boolean => {
    const text = (): string => func.args[0]!;
    switch (func.name) {
      case 'visible':
        return isVisible(el);
      case 'scope': {
        const original = context.original;
        return original.nodeType === 9 ? el === (original as Document).documentElement : el === original;
      }
      case 'has-text': {
        if (skipsText(el)) return false;
        const wanted = normalizeWhiteSpace(text()).toLowerCase();
        return elementText(el).normalized.toLowerCase().indexOf(wanted) !== -1;
      }
      case 'text': {
        const wanted = normalizeWhiteSpace(text()).toLowerCase();
        return matchesText(el, (value) => value.normalized.toLowerCase().indexOf(wanted) !== -1) === 'self';
      }
      case 'text-is': {
        const wanted = normalizeWhiteSpace(text());
        return matchesText(el, (value) => (wanted === '' && value.immediate.length === 0) || value.immediate.some((piece) => normalizeWhiteSpace(piece) === wanted)) !== 'none';
      }
      case 'is':
      case 'where':
        return (func.selectors ?? []).some((complex) => matchesComplex(el, complex, context));
      case 'not':
        return !(func.selectors ?? []).some((complex) => matchesComplex(el, complex, context));
      case 'has':
        return (func.selectors ?? []).some((complex) => queryComplex(el, complex, context.pierce).length > 0);
      case 'text-matches': {
        const re = func.regex!;
        return (
          matchesText(el, (value) => {
            re.lastIndex = 0;
            return re.test(value.full);
          }) === 'self'
        );
      }
      default:
        throw unsupported(`the :${func.name} pseudo-class is not supported`);
    }
  };

  const matchesCompound = (el: Element, compound: Compound, context: Context): boolean => {
    if (el === context.scope) return false;
    if (compound.css !== '' && !el.matches(compound.css)) return false;
    return compound.funcs.every((func) => matchesFunc(el, func, context));
  };

  /** Whether the compounds before `index` match the element's ancestors and siblings, as Playwright's `_matchesParents` walks them. */
  const matchesBefore = (el: Element, complex: Complex, index: number, context: Context, memo?: Map<Element, Map<number, boolean>>): boolean => {
    if (index < 0) return true;
    let perEl: Map<number, boolean> | undefined;
    if (memo !== undefined) {
      perEl = memo.get(el);
      const cached = perEl?.get(index);
      if (cached !== undefined) return cached;
    }
    const compound = complex[index]!;
    const relation = complex[index + 1]!.combinator;
    let matched = false;
    if (relation === '>') {
      const parent = parentOf(el, context);
      matched = parent !== null && matchesCompound(parent, compound, context) && matchesBefore(parent, complex, index - 1, context, memo);
    } else if (relation === '+') {
      const previous = el === context.scope ? null : el.previousElementSibling;
      matched = previous !== null && matchesCompound(previous, compound, context) && matchesBefore(previous, complex, index - 1, context, memo);
    } else if (relation === '~') {
      const trail: Element[] = [];
      for (let previous = el === context.scope ? null : el.previousElementSibling; previous !== null; previous = previous.previousElementSibling) {
        if (matchesCompound(previous, compound, context) && matchesBefore(previous, complex, index - 1, context, memo)) {
          matched = true;
          break;
        }
        if (previous === context.scope) break;
        const known = memo?.get(previous)?.get(index);
        if (known !== undefined) {
          matched = known;
          break;
        }
        trail.push(previous);
      }
      if (memo !== undefined) {
        for (const node of trail) {
          let perNode = memo.get(node);
          if (perNode === undefined) {
            perNode = new Map<number, boolean>();
            memo.set(node, perNode);
          }
          perNode.set(index, matched);
        }
      }
    } else {
      const trail: Element[] = [];
      for (let parent = parentOf(el, context); parent !== null; parent = parentOf(parent, context)) {
        if (matchesCompound(parent, compound, context) && matchesBefore(parent, complex, index - 1, context, memo)) {
          matched = true;
          break;
        }
        const known = memo?.get(parent)?.get(index);
        if (known !== undefined) {
          matched = known;
          break;
        }
        trail.push(parent);
      }
      if (memo !== undefined) {
        for (const node of trail) {
          let perNode = memo.get(node);
          if (perNode === undefined) {
            perNode = new Map<number, boolean>();
            memo.set(node, perNode);
          }
          perNode.set(index, matched);
        }
      }
    }
    if (memo !== undefined) {
      if (perEl === undefined) {
        perEl = new Map<number, boolean>();
        memo.set(el, perEl);
      }
      perEl.set(index, matched);
    }
    return matched;
  };

  /** The element an ancestor walk for `:scope` runs to: the scope's parent, or the host of its shadow root; null for a document. */
  const widen = (scope: Document | Element): Element | null =>
    scope.nodeType === 1 ? (scope as Element).parentElement ?? ((scope as Element).parentNode as ShadowRoot | null)?.host ?? null : null;

  const needsMemo = (complex: Complex): boolean => complex.length > 2 || complex.some((compound, idx) => idx > 0 && (compound.combinator === '' || compound.combinator === '~'));
  type BeforeMemo = Map<Element, Map<number, boolean>>;
  /**
   * Shared ancestor/sibling memos per `(complex, scope, original, pierce)` within one `querySelectorAll` call,
   * so candidates checked by `:is()`, `:where()`, or `:not()` reuse prior scans without crossing scope boundaries.
   */
  const complexMemos = new WeakMap<Complex, Map<Document | Element, Map<Document | Element, [BeforeMemo | undefined, BeforeMemo | undefined]>>>();
  const memoFor = (complex: Complex, context: Context): BeforeMemo | undefined => {
    if (!needsMemo(complex)) return undefined;
    let byScope = complexMemos.get(complex);
    if (byScope === undefined) {
      byScope = new Map();
      complexMemos.set(complex, byScope);
    }
    let byOriginal = byScope.get(context.scope);
    if (byOriginal === undefined) {
      byOriginal = new Map();
      byScope.set(context.scope, byOriginal);
    }
    let pair = byOriginal.get(context.original);
    if (pair === undefined) {
      pair = [undefined, undefined];
      byOriginal.set(context.original, pair);
    }
    const slot = context.pierce ? 1 : 0;
    let memo = pair[slot];
    if (memo === undefined) {
      memo = new Map();
      pair[slot] = memo;
    }
    return memo;
  };

  /** Whether `el` matches one complex selector in the context, as Playwright's evaluator `matches` does: `:scope` in it can match the scope itself. */
  const matchesComplex = (el: Element, complex: Complex, context: Context): boolean => {
    const widened = hasScopeClause(complex) ? widen(context.scope) : null;
    const inner: Context = widened === null ? context : { ...context, scope: widened };
    const memo = memoFor(complex, inner);
    return matchesCompound(el, complex[complex.length - 1]!, inner) && matchesBefore(el, complex, complex.length - 2, inner, memo);
  };

  /** Every element of the document in Playwright's `sortInDOMOrder` order: a host, its light subtree, then its open shadow root's, before the host's next sibling. */
  let order: Map<Element, number> | undefined;
  const sortMatches = (elements: Element[]): Element[] => {
    if (elements.length < 2) return elements;
    if (order === undefined) {
      order = new Map();
      const document = root.ownerDocument ?? (root as Document);
      // A form answers `children` with its control of that name, so the walk asks the prototype's own getter.
      const elementChildren = typeof Element !== 'undefined' ? Object.getOwnPropertyDescriptor(Element.prototype, 'children')?.get : undefined;
      const childrenOf = (at: Document | Element | ShadowRoot): Iterable<Element> =>
        typeof Element !== 'undefined' && at instanceof Element && elementChildren !== undefined
          ? (elementChildren.call(at) as HTMLCollection)
          : at.children;
      const visit = (at: Document | Element | ShadowRoot): void => {
        for (const el of Array.from(childrenOf(at))) {
          order!.set(el, order!.size);
          visit(el);
          if (el.shadowRoot !== null) visit(el.shadowRoot);
        }
      };
      visit(document);
    }
    const unique = Array.from(new Set(elements));
    return unique.toSorted((a, b) => (order!.get(a) ?? Number.MAX_SAFE_INTEGER) - (order!.get(b) ?? Number.MAX_SAFE_INTEGER));
  };

  /** Whether a compound of the complex selector holds `:scope` itself, not inside another pseudo-class: Playwright's `_hasScopeClause`. */
  const hasScopeClause = (complex: Complex): boolean => complex.some((compound) => compound.funcs.some((func) => func.name === 'scope'));

  /**
   * The elements one compound matches in the context, as Playwright's
   * `_querySimple` finds them: with native CSS, the elements it matches
   * under the scope; with only pseudo-classes, what the first one that
   * queries finds, `:scope` its element and `:is()` or `:where()` what each
   * of its selectors finds from the same scope, so `:is(:scope)` is the
   * scope itself, as on `@e2e-dev/web`. Every other pseudo-class filters.
   */
  const candidatesOf = (context: Context, compound: Compound): Element[] => {
    const { css, funcs } = compound;
    const first = css === '' || css === '*' ? funcs.findIndex((func) => func.name === 'scope' || func.name === 'is' || func.name === 'where') : -1;
    let found: Element[];
    if (first === -1) found = queryCss(context, css === '' ? '*' : css);
    else if (funcs[first]!.name === 'scope') {
      const original = context.original;
      const self = original.nodeType === 9 ? (original as Document).documentElement : (original as Element);
      found = self === null ? [] : [self];
    } else {
      const selectors = funcs[first]!.selectors ?? [];
      found = selectors.flatMap((complex) => queryIn(context, complex));
      if (selectors.length > 1) found = sortMatches(found);
    }
    return found.filter((el) => funcs.every((func, index) => index === first || matchesFunc(el, func, context)));
  };

  /**
   * The elements one complex selector matches searched in the context, as
   * Playwright's evaluator `query` does: when a compound holds `:scope`, the
   * search widens to the scope's parent so `:scope` can match the scope
   * itself, and `:scope` still names the element the search started from.
   */
  const queryIn = (outer: Context, complex: Complex): Element[] => {
    const widened = hasScopeClause(complex) ? widen(outer.scope) : null;
    const context: Context = widened === null ? outer : { ...outer, scope: widened };
    const memo = memoFor(complex, context);
    return candidatesOf(context, complex[complex.length - 1]!).filter((el) => matchesBefore(el, complex, complex.length - 2, context, memo));
  };

  /** The elements one complex selector matches searched from `scope`. */
  const queryComplex = (scope: Document | Element, complex: Complex, pierce: boolean): Element[] => queryIn({ scope, original: scope, pierce }, complex);

  const queryCssPart = (scope: Document | Element, complexes: Complex[], pierce: boolean): Element[] => {
    const found = complexes.flatMap((complex) => queryComplex(scope, complex, pierce));
    return complexes.length > 1 ? sortMatches(found) : found;
  };

  const queryXPath = (scope: Document | Element, body: string): Element[] => {
    const expression = body.startsWith('/') && scope.nodeType !== 9 ? `.${body}` : body;
    const doc = scope.ownerDocument ?? (scope as Document);
    const evalXPath = typeof Document !== 'undefined' && doc instanceof Document ? (pristineEvaluateXPath ?? Document.prototype.evaluate) : doc.evaluate;
    let result: XPathResult;
    try {
      result = evalXPath.call(doc, expression, scope, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    } catch (error) {
      throw invalid(`${JSON.stringify(body)} is not a valid XPath expression: ${error instanceof Error ? error.message : String(error)}`);
    }
    const found: Element[] = [];
    for (let index = 0; index < result.snapshotLength; index += 1) {
      const node = result.snapshotItem(index);
      if (node !== null && node.nodeType === 1) found.push(node as Element);
    }
    return found;
  };

  const queryText = (scope: Document | Element, compiled: NonNullable<Part['text']>, pierce: boolean, internal: boolean): Element[] => {
    const { matcher, kind } = compiled;
    const found: Element[] = [];
    let outside: Element | null = null;
    const append = (el: Element): void => {
      if (kind === 'lax' && outside !== null && outside.contains(el)) return;
      const matched = matchesText(el, matcher);
      if (matched === 'none') outside = el;
      if (matched === 'self' || (matched === 'selfAndChildren' && kind === 'strict' && !internal)) found.push(el);
    };
    if (scope.nodeType === 1) append(scope as Element);
    for (const el of queryCss({ scope, original: scope, pierce }, '*')) append(el);
    return found;
  };

  /** One part searched from one root. */
  const queryPart = (part: Part, at: Document | Element): Element[] => {
    const name = part.name;
    const light = name.endsWith(':light');
    const engine = light ? name.substring(0, name.length - ':light'.length) : name;
    switch (engine) {
      case 'css':
        return queryCssPart(at, part.css!, !light);
      case 'xpath':
        return queryXPath(at, part.body);
      case 'text':
        return queryText(at, part.text!, !light, false);
      case 'internal:text':
        return queryText(at, part.text!, true, true);
      case 'id':
      case 'data-testid':
      case 'data-test-id':
      case 'data-test':
        return queryCss({ scope: at, original: at, pierce: !light }, `[${engine}=${JSON.stringify(part.body)}]`);
      case 'internal:has-text':
      case 'internal:has-not-text': {
        if (at.nodeType !== 1) return [];
        const matched = !skipsText(at as Element) && part.text!.matcher(elementText(at as Element));
        return matched === (engine === 'internal:has-text') ? [at as Element] : [];
      }
      case 'visible':
        if (at.nodeType !== 1) return [];
        return isVisible(at as Element) === (part.body.trim() === 'true') ? [at as Element] : [];
      case 'internal:has':
        return at.nodeType === 1 && query(part.nested!, at).length > 0 ? [at as Element] : [];
      case 'internal:has-not':
        return at.nodeType === 1 && query(part.nested!, at).length === 0 ? [at as Element] : [];
      case 'internal:chain':
        return query(part.nested!, at);
      case 'internal:describe':
        return at.nodeType === 1 ? [at as Element] : [];
      default:
        // `checkPart` refused every other engine before the search began.
        throw invalid(`unknown selector engine "${name}"`);
    }
  };

  /** A parsed selector searched from `start`, or from each of `from` when given, part by part. */
  const query = (parsed: Parsed, start: Document | Element, from: Element[] | null = null): Element[] => {
    let roots: Element[] | null = from;
    for (const part of parsed.parts) {
      if (part.name === 'nth') {
        const body = part.body.trim();
        if (!/^-?\d+$/.test(body)) throw invalid(`nth= takes an integer, not ${JSON.stringify(part.body)}`);
        const list: Element[] = roots ?? [];
        // As Playwright's `_queryNth`: a negative index counts from the end, -1 the last.
        const nth: number = Number(body) === -1 ? list.length - 1 : Number(body);
        roots = list.slice(nth, nth + 1);
      } else if (part.name === 'internal:and' || part.name === 'internal:or') {
        const other = query(part.nested!, start);
        const current: Element[] = roots ?? [];
        roots = part.name === 'internal:and' ? current.filter((el: Element) => other.indexOf(el) !== -1) : sortMatches([...current, ...other]);
      } else {
        const next: Element[] = [];
        const seen = new Set<Element>();
        for (const at of roots ?? [start]) {
          for (const el of queryPart(part, at)) {
            if (seen.has(el)) continue;
            seen.add(el);
            next.push(el);
          }
        }
        roots = next;
      }
    }
    return roots ?? [];
  };

  return query(parseSelector(selector), root, scopes === undefined ? null : [...scopes]);
};
