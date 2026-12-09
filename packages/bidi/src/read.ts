/**
 * Reading a tab: one in-page read per document, the tab's and each frame's
 * it enters, stitched into one tree whose boxes are all in the tab's
 * viewport, by the projection the web engine uses (`@e2e-dev/dom`).
 * `observe` reads the observation projection and enters frames on the app's
 * site; `locate` reads every element with the single-node projection and
 * resolves the expression over that tree with core's resolver, entering a
 * frame only for a `frame` expression. A locator that reads no node's role,
 * name, or text first reads only the elements it can answer with
 * (`narrowFor`), and reads the whole page when that cannot answer exactly.
 */

import {
  EngineError,
  withTimeout,
  OBSERVED_NAME_LIMIT,
  OBSERVED_TEXT_LIMIT,
  resolveExpression,
  sameSite,
  matchesText,
  TestError,
  type EngineSnapshot,
  type LocatorExpression,
  type SemanticNode,
  type TextPattern,
} from '@e2e-dev/core/engine';
import { frameGone, stale, unsupported } from './errors.ts';
import { assembleTree, SECURE_FIELD_SELECTOR, type FrameChild } from '@e2e-dev/dom';
import { pageCall, pageRead, type Narrow, type NarrowStep, type ReadAnswer, type ReadOptions, type ScopedMatches } from './page-lib.ts';
import { MAX_FRAME_DEPTH, ROOT_ID, type Tab } from './tab.ts';
import { BidiClosedError, BidiError } from './protocol/connection.ts';

/** The most nodes one observation lists, across its documents, as the web engine caps it. */
const MAX_OBSERVED_NODES = 3_000;
/**
 * The ids one locate reserves, across its documents. A locate reads every
 * element, so no match proves absence: this is the id block a read numbers
 * new elements from, not a cap a page reaches, since the read's deadline
 * ends long before a document this large is read.
 */
const LOCATE_ID_BLOCK = 2 ** 24;
/** How long the tab's own document may take to read, still capped by the read's deadline, as the web engine caps it. */
const DOCUMENT_READ_MS = 15_000;
/** How long one frame's document may take to read: a stalled frame (an ad, a tracker) costs a read a moment, not its whole budget. */
const FRAME_READ_MS = 3_000;

/** What a read needs beside the tab. */
export interface ReadContext {
  readonly testIdAttribute: string;
  /** The app's site; a frame off it stays a boundary node in an observation. Undefined admits no child frame but blank ones. */
  readonly site: string | undefined;
  /** Reserves `count` ids for a read and returns the first. */
  reserveIds(count: number): number;
}

/** One document read and stitched. */
interface Captured {
  readonly tree: SemanticNode;
  readonly nodeCount: number;
  readonly truncated: boolean;
  /** The main document's read, for its location and viewport. */
  readonly answer: ReadAnswer;
  /** Ids each selector matched, across every document read. */
  readonly selected: Map<string, Set<string>>;
  /** The ids of the nodes under `aria-hidden`, across every document read. */
  readonly ariaHidden: Set<string>;
  /** The browsing context each node's document is, so a selector answers within one document. */
  readonly documentOf: Map<string, string>;
  /** The browsing context of the document each entered iframe node shows. */
  readonly frameContexts: Map<string, string>;
  /** With `Walk.roles`, what role queries read beyond the tree, across every document read. */
  readonly roles: RoleStates;
  /** Each node's labels as the reader names them (an `aria-label`, an `aria-labelledby` target, a `<label>`), for a label query. */
  readonly labels: Map<string, readonly string[]>;
  /** With `Walk.labels`, each labelled node's labels in Playwright's label precedence (`ReadAnswer.labels`), for a label query for a pattern. */
  readonly patternLabels: Map<string, readonly string[]>;
}

/** The ids of the nodes Playwright's role selector reads as hidden, and as `mixed` checked or pressed. */
interface RoleStates {
  readonly hidden: Set<string>;
  readonly mixedChecked: Set<string>;
  readonly mixedPressed: Set<string>;
}

interface Walk {
  readonly tab: Tab;
  readonly context: ReadContext;
  readonly mode: 'tree' | 'all';
  /** Whether a frame is entered: in an observation, frames on the site; in a locate, only when the expression has a frame. */
  readonly enterFrames: boolean;
  readonly selectors: readonly string[];
  /** Whether the page also reports what role queries read (`RoleStates`): only a locate with a role query asks. */
  readonly roles?: boolean;
  /** Whether the page also reports `Captured.patternLabels`: only a locate with a label query for a regular expression or a substring asks. */
  readonly labels?: boolean;
  /** Lists only what a locator can answer with (`narrowFor`); a locate only. */
  readonly narrow?: Narrow;
  readonly deadline: number;
}

/** Reads of one document that did not answer by their deadline: a frame's leaves the tree incomplete, the tab's fails the read. */
const readTimeouts = new WeakSet<Error>();

/** A read that did not answer by its deadline, marked so a frame's can be told from any other timeout. */
function readTimeout(message: string): EngineError {
  const error = new EngineError('OPERATION_TIMEOUT', message, { retryable: false });
  readTimeouts.add(error);
  return error;
}

/** Whether `cause` is a read that did not answer by its deadline. */
function isReadTimeout(cause: unknown): boolean {
  return cause instanceof Error && readTimeouts.has(cause);
}

/** `pending`, or a read timeout once `deadline` (epoch ms) passed. */
function by<T>(pending: Promise<T>, deadline: number, message: string): Promise<T> {
  return withTimeout(pending, Math.max(1, deadline - Date.now()), () => readTimeout(message));
}

/** Reads the tab's document and the frames the walk enters. */
async function capture(walk: Walk, browsingContext: string, framePath: readonly string[], budget: number): Promise<Captured> {
  // Each document gets its own cap within what is left of the read, so the documents of one read never sum past it.
  const deadline = Math.min(walk.deadline, Date.now() + (framePath.length === 0 ? DOCUMENT_READ_MS : FRAME_READ_MS));
  const options: ReadOptions = {
    testIdAttribute: walk.context.testIdAttribute,
    secureFieldSelector: SECURE_FIELD_SELECTOR,
    mode:
      walk.mode === 'tree'
        ? { kind: 'tree', maxNodes: budget, idSeed: walk.context.reserveIds(budget), nameLimit: OBSERVED_NAME_LIMIT, textLimit: OBSERVED_TEXT_LIMIT }
        : { kind: 'all', maxNodes: budget, idSeed: walk.context.reserveIds(budget) },
  };
  const answer = await by(pageRead(walk.tab.connection, browsingContext, options, walk.selectors, walk.roles === true, walk.labels === true, walk.narrow ?? null), deadline, framePath.length === 0 ? 'the page did not answer the read in time' : 'a frame did not answer the read in time');
  const invalid = Object.entries(answer.invalid)[0];
  if (invalid !== undefined) throw selectorError(invalid[0], invalid[1]);
  if (answer.unlistedMatch === true) throw new NarrowMiss();
  const { nodes } = answer;
  const ids = [...answer.ids];
  if (!Array.isArray(ids) || ids.length !== nodes.length || nodes.length === 0) throw stale('the page had no document to read');
  walk.tab.remember(browsingContext, ids);
  if (framePath.length === 0) {
    walk.tab.rootPageId = ids[0];
    ids[0] = ROOT_ID;
  }
  const selected = new Map<string, Set<string>>();
  for (const [selector, matched] of Object.entries(answer.selected)) selected.set(selector, new Set(matched.map((id) => (framePath.length === 0 && id === walk.tab.rootPageId ? ROOT_ID : id))));
  const ariaHidden = new Set(ids.filter((_, index) => nodes[index]?.ariaHidden === true));
  const labels = new Map<string, readonly string[]>();
  for (let index = 0; index < nodes.length; index += 1) {
    const named = nodes[index]?.labels;
    if (named !== null && named !== undefined && named.length > 0) labels.set(ids[index]!, named);
  }
  const local = (id: string): string => (framePath.length === 0 && id === walk.tab.rootPageId ? ROOT_ID : id);
  const patternLabels = new Map<string, readonly string[]>(Object.entries(answer.labels ?? {}).map(([id, named]) => [local(id), named]));
  const roles: RoleStates = {
    hidden: new Set((answer.roles?.hidden ?? []).map(local)),
    mixedChecked: new Set((answer.roles?.mixedChecked ?? []).map(local)),
    mixedPressed: new Set((answer.roles?.mixedPressed ?? []).map(local)),
  };
  const documentOf = new Map<string, string>(ids.map((id) => [id, browsingContext]));
  const frameContexts = new Map<string, string>();
  let nodeCount = nodes.length;
  let truncated = answer.truncated;
  const children = new Map<number, FrameChild>();
  for (let index = 0; index < nodes.length; index += 1) {
    const raw = nodes[index]!;
    if (raw.frameSelector === undefined || raw.frame === undefined || raw.frameInset === undefined) continue;
    const child = answer.frames[raw.frame];
    if (child === null || child === undefined) continue;
    walk.tab.linkFrame(child, browsingContext, raw.frameSelector);
    if (!walk.enterFrames) continue;
    if (walk.mode === 'tree') {
      // Only a frame that is gone leaves the tree incomplete; a dead connection or another protocol failure fails the read.
      const url = await by(frameUrl(walk.tab, child), deadline, 'the browser did not say where a frame is in time').catch((cause: unknown) => {
        if ((cause instanceof BidiError && cause.error === 'no such frame') || isReadTimeout(cause)) return undefined;
        throw cause;
      });
      if (url === undefined) {
        // As below: a frame that closed under the read leaves the tree incomplete.
        truncated = true;
        continue;
      }
      if (!isOnSiteFrame(url, walk.context.site)) continue;
    }
    if (framePath.length >= MAX_FRAME_DEPTH || budget - nodeCount <= 0 || Date.now() >= deadline) {
      truncated = true;
      continue;
    }
    let read: Captured;
    try {
      read = await capture({ ...walk, deadline }, child, [...framePath, raw.frameSelector], budget - nodeCount);
    } catch (cause) {
      // Only a frame that navigated, closed, or stalled under the read leaves the tree incomplete, not wrong; a lost connection or any other failure fails the read at any depth.
      if (!(isReadTimeout(cause)) && (cause instanceof BidiClosedError || !frameGone(cause))) throw cause;
      truncated = true;
      continue;
    }
    // The frame can navigate between the URL check and the read, and a read answers for the document it found: an off-site one stays a boundary.
    if (walk.mode === 'tree' && !isOnSiteFrame(read.answer.href, walk.context.site)) continue;
    children.set(index, { tree: read.tree, inset: raw.frameInset });
    frameContexts.set(ids[index]!, child);
    for (const [id, document] of read.documentOf) documentOf.set(id, document);
    for (const [id, document] of read.frameContexts) frameContexts.set(id, document);
    nodeCount += read.nodeCount;
    truncated ||= read.truncated;
    // A frame under aria-hidden is out of the accessibility tree with everything in it.
    for (const id of raw.ariaHidden === true ? read.documentOf.keys() : read.ariaHidden) ariaHidden.add(id);
    for (const key of ['hidden', 'mixedChecked', 'mixedPressed'] as const) for (const id of read.roles[key]) roles[key].add(id);
    for (const [id, named] of read.labels) labels.set(id, named);
    for (const [id, named] of read.patternLabels) patternLabels.set(id, named);
    for (const [selector, matched] of read.selected) {
      const into = selected.get(selector) ?? new Set();
      for (const id of matched) into.add(id);
      selected.set(selector, into);
    }
  }
  return { tree: assembleTree(nodes, ids, framePath, children), nodeCount, truncated, answer, selected, ariaHidden, documentOf, frameContexts, roles, labels, patternLabels };
}

/**
 * The error for a selector the page refused: `UNSUPPORTED_CAPABILITY` for
 * Playwright syntax the engine does not implement, `INVALID_LOCATOR` for one
 * it cannot parse, as `@e2e-dev/web` reports a selector Playwright cannot.
 */
function selectorError(selector: string, reason: string): Error {
  if (reason.startsWith('unsupported: ')) return unsupported(`the selector ${JSON.stringify(selector)} uses ${reason.slice('unsupported: '.length)} on a bidi() target`);
  const why = reason.startsWith('invalid: ') ? reason.slice('invalid: '.length) : reason;
  return new TestError('INVALID_LOCATOR', `the selector ${JSON.stringify(selector)} is not one the page can read: ${why}`);
}

/** The URL a frame's browsing context shows, as the browser reports it. */
async function frameUrl(tab: Tab, context: string): Promise<string> {
  const { contexts } = await tab.connection.send('browsingContext.getTree', { root: context, maxDepth: 0 });
  return contexts[0]?.url ?? '';
}

/**
 * Whether a frame's document is on the app's site. `about:blank` and
 * `srcdoc` documents inherit their parent's origin; a `data:` document has an
 * opaque one and is not admitted.
 */
function isOnSiteFrame(url: string, site: string | undefined): boolean {
  if (url === '' || url === 'about:blank' || url === 'about:srcdoc') return true;
  if (site === undefined) return false;
  const protocol = URL.canParse(url) ? new URL(url).protocol : undefined;
  return protocol !== 'data:' && sameSite(url, site);
}

/** Reads the tab for an observation. */
export async function observeTab(tab: Tab, context: ReadContext, deadline: number, tabs?: EngineSnapshot['tabs']): Promise<EngineSnapshot> {
  const read = await capture({ tab, context, mode: 'tree', enterFrames: true, selectors: [], deadline }, tab.context, [], MAX_OBSERVED_NODES);
  return {
    location: read.answer.href,
    root: read.tree,
    viewport: read.answer.viewport,
    ...(read.truncated ? { truncated: true } : {}),
    ...(tabs === undefined ? {} : { tabs }),
  };
}

/** Whether an expression has a `frame` part anywhere. */
function hasFrame(expression: LocatorExpression): boolean {
  switch (expression.kind) {
    case 'frame':
      return true;
    case 'query':
    case 'selector':
      return expression.scope !== undefined && hasFrame(expression.scope);
    case 'filter':
      return hasFrame(expression.source) || (expression.has !== undefined && hasFrame(expression.has)) || (expression.hasNot !== undefined && hasFrame(expression.hasNot));
    case 'index':
      return hasFrame(expression.source);
    case 'union':
      return hasFrame(expression.left) || hasFrame(expression.right);
  }
}

/**
 * The selectors one read of each document queries from the document: a
 * `frame` part's own and every unscoped selector, inside frames and scopes
 * too. A scoped selector is searched from its scope's matches once they are
 * known (`queryWithin`), so the read leaves it out.
 */
function readSelectors(expression: LocatorExpression, into: Set<string>): Set<string> {
  switch (expression.kind) {
    case 'frame':
      into.add(expression.selector);
      readSelectors(expression.source, into);
      break;
    case 'query':
      if (expression.scope !== undefined) readSelectors(expression.scope, into);
      break;
    case 'filter':
      readSelectors(expression.source, into);
      if (expression.has !== undefined) readSelectors(expression.has, into);
      if (expression.hasNot !== undefined) readSelectors(expression.hasNot, into);
      break;
    case 'index':
      readSelectors(expression.source, into);
      break;
    case 'union':
      readSelectors(expression.left, into);
      readSelectors(expression.right, into);
      break;
    case 'selector':
      if (expression.scope === undefined) into.add(expression.selector);
      else readSelectors(expression.scope, into);
      break;
  }
  return into;
}

/**
 * The Playwright selector part that keeps an element whose whole text
 * matches `pattern` (or, for `internal:has-not-text`, does not), as
 * Playwright writes `filter({ hasText })`: a string is a case-insensitive
 * substring, or the whole text when exact, of the whitespace-normalized
 * text; a regular expression is tested against the text as it is. The body
 * is escaped so a quote or a `>>` in it never splits the selector.
 */
function hasTextSelector(engine: 'internal:has-text' | 'internal:has-not-text', pattern: TextPattern): string {
  if (pattern.kind === 'string') return `${engine}=${JSON.stringify(pattern.value)}${pattern.exact ? 's' : 'i'}`;
  // Under the u or v flag `\'` is a syntax error, so a quote or the second `>` of `>>` becomes the hex escape both read alike, as web() writes it.
  const source = /[uv]/.test(pattern.flags)
    ? pattern.source.replace(/["'`]/g, (quote) => `\\x${quote.charCodeAt(0).toString(16)}`).replace(/>>/g, '>\\x3e')
    : pattern.source.replace(/(^|[^\\])((?:\\\\)*)(["'`])/g, '$1$2\\$3').replace(/>>/g, '\\>\\>');
  return `${engine}=/${source}/${pattern.flags}`;
}

/** Whether `test` holds for the expression or any part inside it, frames and scopes included. */
function anyPart(expression: LocatorExpression, test: (part: LocatorExpression) => boolean): boolean {
  if (test(expression)) return true;
  switch (expression.kind) {
    case 'frame':
    case 'index':
      return anyPart(expression.source, test);
    case 'query':
    case 'selector':
      return expression.scope !== undefined && anyPart(expression.scope, test);
    case 'filter':
      return anyPart(expression.source, test) || (expression.has !== undefined && anyPart(expression.has, test)) || (expression.hasNot !== undefined && anyPart(expression.hasNot, test));
    case 'union':
      return anyPart(expression.left, test) || anyPart(expression.right, test);
  }
}

/** Whether a role query is anywhere in the expression: only then does the page report `RoleStates`. */
const isRoleQuery = (part: LocatorExpression): boolean => part.kind === 'query' && part.query.kind === 'role';

/** Whether a part is a label query for a regular expression or a substring: only then does the page report `Captured.patternLabels`. */
const isLabelPatternQuery = (part: LocatorExpression): boolean => part.kind === 'query' && part.query.kind === 'label' && !(part.query.value.kind === 'string' && part.query.value.exact);

/**
 * Whether a part's matches depend on where the search starts: a selector,
 * whose CSS ancestor walk stops at the element it searches from and whose
 * XPath starts there, a scoped query, whose scope is searched for from there
 * too, a frame, and a text filter over a position (`positionThenText`). Inside `filter({ has })` such a part is searched from
 * each match, as Playwright searches it, not from the document.
 */
const searchesFromRoot = (part: LocatorExpression): boolean =>
  part.kind === 'selector' || part.kind === 'frame' || (part.kind === 'query' && part.scope !== undefined) || positionThenText(part);

/**
 * Whether a part filters by text a source that picks by position
 * (`first()`, `nth()`): the text filter resolves its source before it asks
 * the page, so the position counts from where that resolution starts, which
 * inside a `has` is each match.
 */
const positionThenText = (part: LocatorExpression): boolean =>
  part.kind === 'filter' && (part.hasText !== undefined || part.hasNotText !== undefined) && anyPart(part.source, (inner) => inner.kind === 'index');

/** Whether a filter's `has` or `hasNot` locator holds a part `searchesFromRoot`, so it is searched from each match the filter tests. */
const hasFromEachMatch = (part: Extract<LocatorExpression, { kind: 'filter' }>): boolean =>
  (part.has !== undefined && anyPart(part.has, searchesFromRoot)) || (part.hasNot !== undefined && anyPart(part.hasNot, searchesFromRoot));

/**
 * Whether a part resolves outside core's one pass over the tree (`rewrite`
 * in `locateInTab`): a frame, a role or label query, a scoped selector, a
 * filter by text, or a filter whose `has` or `hasNot` is searched from each
 * match.
 */
const needsRewrite = (part: LocatorExpression): boolean =>
  part.kind === 'frame' ||
  (part.kind === 'query' && (part.query.kind === 'role' || part.query.kind === 'label')) ||
  (part.kind === 'selector' && part.scope !== undefined) ||
  (part.kind === 'filter' && (part.hasText !== undefined || part.hasNotText !== undefined || hasFromEachMatch(part)));

/** Searches `selector` from each of `scopes`, the ids of elements a read stamped, in one document: the ids of its matches. */
type ScopedSearch = (browsingContext: string, selector: string, scopes: readonly string[]) => Promise<ReadonlySet<string>>;

/**
 * Scoped selector queries for one locate: the ids of the elements a
 * selector matches searched from each of its scopes, in one document. The
 * queries asked of a document in one turn of the event loop go to the page
 * in one call, so a `filter({ has })` that searches its inner locator from
 * each of a thousand matches sends the page library once, not a thousand
 * times. A match the last read never listed means the page changed between
 * the two calls, and a scope that left the document too: both are stale,
 * and the locate reads again.
 */
function scopedSearch(tab: Tab, narrowed: boolean): ScopedSearch {
  interface Pending {
    readonly selector: string;
    readonly scopes: readonly string[];
    readonly resolve: (ids: ReadonlySet<string>) => void;
    readonly reject: (cause: unknown) => void;
  }
  const waiting = new Map<string, Pending[]>();
  const send = async (browsingContext: string, batch: readonly Pending[]): Promise<void> => {
    const top = browsingContext === tab.context;
    const toPage = (id: string): string => (top && id === ROOT_ID ? tab.rootPageId ?? id : id);
    let answers: readonly ScopedMatches[];
    try {
      answers = await pageCall(tab.connection, browsingContext, 'queryWithin', batch.map(({ selector, scopes }) => [selector, scopes.map(toPage)] as const));
    } catch (cause) {
      const error = cause instanceof BidiClosedError || !(cause instanceof Error) || !/detached/i.test(cause.message) ? cause : stale('an element the selector searches from left the page', cause);
      for (const each of batch) each.reject(error);
      return;
    }
    batch.forEach((each, position) => {
      const answer = answers?.[position];
      if (answer === undefined) each.reject(stale('the page answered the scoped selector queries in part'));
      else if (answer.invalid !== undefined) each.reject(selectorError(each.selector, answer.invalid));
      // A narrowed read leaves unlisted what the whole read would list: only the whole read can tell a change from that.
      else if (answer.unlisted > 0) each.reject(narrowed ? new NarrowMiss() : stale('the page changed between the read and the scoped selector query'));
      else each.resolve(new Set(answer.ids.map((id) => (top && id === tab.rootPageId ? ROOT_ID : id))));
    });
  };
  // A query with no scopes still goes to the page, which matches nothing but parses the selector: an invalid one is refused whether or not its scope matched, as Playwright parses the whole chain first.
  return (browsingContext, selector, scopes) =>
    new Promise((resolve, reject) => {
      let batch = waiting.get(browsingContext);
      if (batch === undefined) {
        const made: Pending[] = [];
        batch = made;
        waiting.set(browsingContext, made);
        // Every query the locate's pending work asks before it next waits on the browser joins this one call.
        setImmediate(() => {
          waiting.delete(browsingContext);
          void send(browsingContext, made);
        });
      }
      batch.push({ selector, scopes, resolve, reject });
    });
}

/**
 * The frame selectors along an expression, outermost first, as the web
 * engine reads them: an `or()` whose sides go through different frames is
 * refused before anything is read, since no document holds both.
 */
function framesAlong(expression: LocatorExpression): readonly string[] {
  switch (expression.kind) {
    case 'union': {
      const left = framesAlong(expression.left);
      const right = framesAlong(expression.right);
      if (left.length !== right.length || left.some((selector, index) => selector !== right[index])) throw unsupported('locator.or requires both branches in the same document');
      return left;
    }
    case 'query':
    case 'selector':
      return expression.scope === undefined ? [] : framesAlong(expression.scope);
    case 'filter':
    case 'index':
      return framesAlong(expression.source);
    case 'frame':
      return [expression.selector, ...framesAlong(expression.source)];
  }
}

/**
 * Whether the read saw every match of `expression` in the top document,
 * though it left part of the page out: every element an unscoped selector
 * matched is listed (the page counts them all, `ReadAnswer.counts`), a
 * scoped selector's scope is (the page searched from each of its matches
 * and fails stale on one it did not list), and a filter has no `has` or
 * `hasNot` to look into a subtree the read may have left out. A role, text, or
 * label query reads the tree, so it never is; neither is a part in a frame.
 */
function readWhole(expression: LocatorExpression, counts: Readonly<Record<string, number>>, selected: ReadonlyMap<string, ReadonlySet<string>>): boolean {
  switch (expression.kind) {
    case 'selector':
      if (expression.scope !== undefined) return readWhole(expression.scope, counts, selected);
      return Object.hasOwn(counts, expression.selector) && counts[expression.selector] === (selected.get(expression.selector)?.size ?? 0);
    case 'filter':
      return expression.has === undefined && expression.hasNot === undefined && readWhole(expression.source, counts, selected);
    case 'index':
      return readWhole(expression.source, counts, selected);
    case 'union':
      return readWhole(expression.left, counts, selected) && readWhole(expression.right, counts, selected);
    case 'query':
    case 'frame':
      return false;
  }
}

/**
 * Whether what `expression` searches from is a selector the page counted
 * no element of in the whole document (`ReadAnswer.counts`): no filter or
 * query built on it can match anything.
 */
function countedNone(expression: LocatorExpression, counts: Readonly<Record<string, number>>): boolean {
  switch (expression.kind) {
    case 'selector':
      return expression.scope === undefined ? Object.hasOwn(counts, expression.selector) && counts[expression.selector] === 0 : countedNone(expression.scope, counts);
    case 'query':
      return expression.scope !== undefined && countedNone(expression.scope, counts);
    case 'filter':
    case 'index':
      return countedNone(expression.source, counts);
    case 'union':
      return countedNone(expression.left, counts) && countedNone(expression.right, counts);
    case 'frame':
      return false;
  }
}

/**
 * `expression` without its first `count` frame parts, along the path
 * `framesAlong` reads.
 */
function withoutFrames(expression: LocatorExpression, count: number): LocatorExpression {
  if (count === 0) return expression;
  switch (expression.kind) {
    case 'frame':
      return withoutFrames(expression.source, count - 1);
    case 'query':
    case 'selector':
      return expression.scope === undefined ? expression : { ...expression, scope: withoutFrames(expression.scope, count) };
    case 'filter':
    case 'index':
      return { ...expression, source: withoutFrames(expression.source, count) };
    case 'union':
      return { ...expression, left: withoutFrames(expression.left, count), right: withoutFrames(expression.right, count) };
  }
}

/**
 * A filter's `has` or `hasNot` locator as it reads inside each match of
 * `source`. One built through the frames `source` goes through, as
 * `frameLocator('#f').locator('b')` for a filter of
 * `frameLocator('#f').locator('li')`, starts inside them, where the matches
 * already are, as Playwright reads it. One that still goes through a frame
 * is `INVALID_LOCATOR`, as Playwright refuses it: it would look for an
 * element of another document inside each match.
 */
function innerLocator(inner: LocatorExpression, source: LocatorExpression): LocatorExpression {
  const outer = framesAlong(source);
  const frames = framesAlong(inner);
  const shared = outer.length <= frames.length && outer.every((selector, index) => frames[index] === selector) ? outer.length : 0;
  const stripped = withoutFrames(inner, shared);
  if (framesAlong(stripped).length > 0) throw new TestError('INVALID_LOCATOR', 'the locator given to filter({ has }) or filter({ hasNot }) goes through a frame the filtered locator is not in; build it from the same frame');
  return stripped;
}

/** Whether a resolve that found nothing on a read cut at its node cap shows `expression` is absent: `readWhole` or `countedNone`. */
function provenAbsent(expression: LocatorExpression, counts: Readonly<Record<string, number>> | undefined, selected: ReadonlyMap<string, ReadonlySet<string>>): boolean {
  return counts !== undefined && (readWhole(expression, counts, selected) || countedNone(expression, counts));
}

/** A selector name no page selector can be: it stands for one `frame` part's matches. */
const FRAME_MARK = '\u0000frame:';

/**
 * A narrowed read that cannot answer exactly: the page found an element it
 * did not list, which the whole read may list. The locate reads the whole
 * page instead.
 */
class NarrowMiss extends Error {
  constructor() {
    super('the narrowed read left out an element the locator reached');
    this.name = 'NarrowMiss';
  }
}

/**
 * The selectors and positions of a scoped selector, in the order the page
 * runs them from the document (`Narrow.chains`); undefined when a scope is
 * neither. A chain from a filter is left out: run from all of the filter's
 * source matches, it could cost far more than the locate, so the locate
 * reads the whole page when that chain finds an element.
 */
function chainOf(part: LocatorExpression): NarrowStep[] | undefined {
  switch (part.kind) {
    case 'selector':
      return part.scope === undefined ? [part.selector] : chainOf(part.scope)?.concat(part.selector);
    case 'index':
      return chainOf(part.source)?.concat({ index: part.index });
    default:
      return undefined;
  }
}

/**
 * What a locate can read in place of the whole page (`Narrow`), or
 * undefined when it reads every node: a frame, and a role, text, label,
 * placeholder, or value query, read the tree around their matches. Every
 * other part answers with elements a selector or a test id names, so a read
 * of those alone, in the whole read's order and with its flags, resolves as
 * the whole read does. A page query that reaches an element the narrowed
 * read left out (`NarrowMiss`) sends the locate to the whole read.
 */
function narrowFor(expression: LocatorExpression): Narrow | undefined {
  if (anyPart(expression, (part) => part.kind === 'frame' || (part.kind === 'query' && part.query.kind !== 'testId'))) return undefined;
  const chains: NarrowStep[][] = [];
  anyPart(expression, (part) => {
    const chain = part.kind === 'selector' && part.scope !== undefined ? chainOf(part) : undefined;
    if (chain !== undefined) chains.push(chain);
    return false;
  });
  return { chains, testIds: anyPart(expression, (part) => part.kind === 'query') };
}

/** What a locate answers: the nodes it matched, and the screen it read them on when it read the whole page. */
export interface Located {
  readonly nodes: readonly SemanticNode[];
  readonly screen?: EngineSnapshot;
}

/**
 * Resolves an expression in the tab: first on a read of only the elements
 * it can answer with (`narrowFor`), else on the whole page. Each match is
 * answered as one node, without the nodes under it, as `@e2e-dev/web`
 * answers one. `whole` skips the narrowed read.
 */
export async function locateInTab(tab: Tab, context: ReadContext, expression: LocatorExpression, deadline: number, options: { readonly whole?: boolean } = {}): Promise<Located> {
  const narrow = options.whole === true ? undefined : narrowFor(expression);
  if (narrow !== undefined) {
    try {
      return { nodes: (await resolveInTab(tab, context, expression, deadline, narrow)).nodes };
    } catch (cause) {
      if (!(cause instanceof NarrowMiss)) throw cause;
    }
  }
  return await resolveInTab(tab, context, expression, deadline, undefined);
}

/**
 * Resolves an expression on one read of the tab. Every element is read once
 * (with `narrow`, every element it can answer with), every selector queried
 * in the same pass, and core's resolver answers over that tree. A `frame`
 * part is resolved first, by finding its iframes and resolving its source
 * among their documents' nodes, and stands in the expression as a selector
 * whose matches are those nodes.
 */
async function resolveInTab(tab: Tab, context: ReadContext, expression: LocatorExpression, deadline: number, narrow: Narrow | undefined): Promise<Located> {
  const framed = hasFrame(expression);
  if (framed) framesAlong(expression);
  const selectors = [...readSelectors(expression, new Set())];
  const roles = anyPart(expression, isRoleQuery);
  const labels = anyPart(expression, isLabelPatternQuery);
  const read = await capture({ tab, context, mode: 'all', enterFrames: framed, selectors, roles, labels, ...(narrow === undefined ? {} : { narrow }), deadline }, tab.context, [], LOCATE_ID_BLOCK);
  const byId = new Map<string, SemanticNode>();
  const index = (node: SemanticNode): void => {
    byId.set(node.ref.id, node);
    for (const child of node.children ?? []) index(child);
  };
  index(read.tree);
  const search = scopedSearch(tab, narrow !== undefined);
  /** `search`; in a narrowed read, refusing an answer that names an element the read left out, which the whole read may list. */
  const queryWithin: ScopedSearch =
    narrow === undefined
      ? search
      : async (browsingContext, selector, scopes) => {
          const found = await search(browsingContext, selector, scopes);
          for (const id of found) if (!byId.has(id)) throw new NarrowMiss();
          return found;
        };
  const offTree = (node: SemanticNode): boolean => read.ariaHidden.has(node.ref.id);
  const answers = new Map<string, ReadonlySet<string>>();
  for (const [selector, ids] of read.selected) answers.set(selector, ids);
  /**
   * A selector's matches among `candidates`, in the order the page found
   * them, which is Playwright's and not always document order: a chain
   * (`.row >> > .price` under nested rows) or a selector run from a
   * `within` locator's matches lists what the first match reaches, then
   * what the next one adds, so `nth` picks what it picks on
   * `@e2e-dev/web`. A selector the test wrote answers within one document,
   * `scope`, as a page query does: never in a frame's document inside it. A
   * mark carries the matches already resolved, in their own document.
   */
  const answerIn =
    (scope: string) =>
    (selector: string, candidates: readonly SemanticNode[]): readonly SemanticNode[] => {
      const ids = answers.get(selector);
      if (ids === undefined) return [];
      const pool = new Map(candidates.map((node) => [node.ref.id, node]));
      const marked = selector.startsWith(FRAME_MARK);
      return [...ids].flatMap((id) => (marked || read.documentOf.get(id) === scope ? (pool.get(id) ?? []) : []));
    };
  let frames = 0;
  const pruned = new Map<string, readonly SemanticNode[]>();
  /** `node` with every frame's document inside it cut away, as a query of the document `scope` sees it. */
  const pruneTo =
    (scope: string) =>
    (node: SemanticNode): SemanticNode => {
      const children = node.children?.filter((child) => read.documentOf.get(child.ref.id) === scope).map(pruneTo(scope));
      return children === undefined ? node : { ...node, children };
    };
  /** The nodes of one document only: its tree with every frame's document inside it cut away, as a query of that document sees it. */
  const documentRoots = (scope: string, roots: readonly SemanticNode[]): readonly SemanticNode[] => {
    const known = pruned.get(scope);
    if (known !== undefined) return known;
    const made = roots.map(pruneTo(scope));
    pruned.set(scope, made);
    return made;
  };
  /**
   * What a part in the document `scope` searches: that document's nodes, or
   * with `root`, a match of a filter whose `has` this part is in, the nodes
   * under it, as Playwright searches a `has` locator from each match. A
   * frame's document inside `root` is searched whole: its iframe was found
   * under `root`.
   */
  const rootsOf = (scope: string, root: SemanticNode | undefined): readonly SemanticNode[] =>
    root !== undefined && read.documentOf.get(root.ref.id) === scope
      ? (root.children ?? []).filter((child) => read.documentOf.get(child.ref.id) === scope).map(pruneTo(scope))
      : documentRoots(scope, scopeRoots.get(scope) ?? []);
  const subtrees = new WeakMap<SemanticNode, ReadonlySet<string>>();
  /** The ids of the nodes under `root`, not `root` itself. */
  const under = (root: SemanticNode): ReadonlySet<string> => {
    const known = subtrees.get(root);
    if (known !== undefined) return known;
    const ids = new Set<string>();
    const walk = (node: SemanticNode): void => {
      for (const child of node.children ?? []) {
        ids.add(child.ref.id);
        walk(child);
      }
    };
    walk(byId.get(root.ref.id) ?? root);
    subtrees.set(root, ids);
    return ids;
  };
  /** The document each mark's matches are in. */
  const markDocuments = new Map<string, string>();
  /** Replaces a part by a mark carrying its matches, which are in `document`. */
  const markOf = (matched: readonly SemanticNode[], document: string): LocatorExpression => {
    frames += 1;
    const mark = `${FRAME_MARK}${frames}`;
    answers.set(mark, new Set(matched.map((node) => node.ref.id)));
    markDocuments.set(mark, document);
    return { kind: 'selector', selector: mark };
  };
  /**
   * The document a rewritten part's matches are in, when a mark at its base
   * says: a locator built on a frame's matches (`getByRole` on it, a filter
   * of it) reads that frame's document. Undefined for a part of the document
   * it sits in, and for a union whose sides are in two documents.
   */
  const documentIn = (part: LocatorExpression): string | undefined => {
    switch (part.kind) {
      case 'selector':
        return markDocuments.get(part.selector);
      case 'filter':
      case 'index':
        return documentIn(part.source);
      case 'union': {
        const left = documentIn(part.left);
        return left === documentIn(part.right) ? left : undefined;
      }
      default:
        return undefined;
    }
  };
  /** Whether a rewritten part joins matches of two documents: no one document can answer a query or filter built on it. */
  const spansDocuments = (part: LocatorExpression, scope: string): boolean => {
    switch (part.kind) {
      case 'union':
        return (documentIn(part.left) ?? scope) !== (documentIn(part.right) ?? scope) || spansDocuments(part.left, scope) || spansDocuments(part.right, scope);
      case 'filter':
      case 'index':
        return spansDocuments(part.source, scope);
      default:
        return false;
    }
  };
  /** Refuses a query or filter on a union of locators in different frames, which Playwright refuses too. */
  const oneDocument = (part: LocatorExpression, scope: string): void => {
    if (spansDocuments(part, scope)) throw unsupported('a locator chained from or() of locators in different frames cannot be resolved: build it in each frame');
  };
  const scopeRoots = new Map<string, readonly SemanticNode[]>([[tab.context, [read.tree]]]);
  const roleViews = new Map<string, readonly SemanticNode[]>();
  /**
   * One document's nodes as a role query reads them: each node's `hidden`
   * state is Playwright's hidden-for-ARIA (`RoleStates.hidden`), not render
   * visibility, so an empty element with no box and an option of a closed
   * select are found. The ids are the tree's, so a mark made from the view
   * answers in the tree.
   */
  const roleView = (document: string, roots: readonly SemanticNode[], whole: boolean): readonly SemanticNode[] => {
    const known = whole ? roleViews.get(document) : undefined;
    if (known !== undefined) return known;
    const view = (node: SemanticNode): SemanticNode => ({
      ...node,
      states: { ...node.states, hidden: read.roles.hidden.has(node.ref.id) },
      ...(node.children === undefined ? {} : { children: node.children.map(view) }),
    });
    const made = roots.map(view);
    if (whole) roleViews.set(document, made);
    return made;
  };
  /**
   * Rewrites each `frame` part into a marked selector whose matches are its
   * source's, resolved in the iframe's document, and each scoped selector
   * into one whose matches the page found from its scope's matches. With
   * `root`, the part is inside a filter's `has` or `hasNot` and searches from
   * that match, as Playwright does: a selector is searched from it, so its
   * CSS ancestor walk stops there and its XPath starts there, and a query or
   * frame finds only what is under it.
   */
  const rewrite = async (part: LocatorExpression, scope: string, root?: SemanticNode): Promise<LocatorExpression> => {
    /** `root` when it is a node of the document `scope`, so a part there searches from it. */
    const from = root !== undefined && read.documentOf.get(root.ref.id) === scope ? root : undefined;
    switch (part.kind) {
      case 'frame': {
        const iframes = [...(answers.get(part.selector) ?? [])].filter((id) => read.documentOf.get(id) === scope && byId.get(id)?.role !== 'document' && (from === undefined || under(from).has(id)));
        if (iframes.length === 0) throw new EngineError('FRAME_NOT_FOUND', `no frame matches ${JSON.stringify(part.selector)}`, { retryable: true });
        if (iframes.length > 1) throw new EngineError('FRAME_AMBIGUOUS', `${iframes.length} frames match ${JSON.stringify(part.selector)}`, { retryable: false });
        const iframe = byId.get(iframes[0]!);
        const inner = read.frameContexts.get(iframes[0]!);
        const documents = (iframe?.children ?? []).filter((child) => read.documentOf.get(child.ref.id) === inner && inner !== undefined);
        if (inner === undefined || documents.length === 0) throw new EngineError('FRAME_NOT_FOUND', `the frame ${JSON.stringify(part.selector)} has no document to read yet`, { retryable: true });
        scopeRoots.set(inner, documents);
        const source = await rewrite(part.source, inner);
        const within = documentIn(source) ?? inner;
        // Its selectors and queries already answer within this document; a mark of a frame inside it points into that frame's nodes.
        return markOf(resolveExpression(source, documents, { textQuery: 'text', offTree, selector: answerIn(within) }), within);
      }
      case 'query': {
        // A role, text, or label query reads one document, as a selector does: never into a frame inside it. Scoped to a frame's matches, it reads that frame's.
        const within = part.scope === undefined ? undefined : await rewrite(part.scope, scope, root);
        if (within !== undefined) oneDocument(within, scope);
        const document = (within === undefined ? undefined : documentIn(within)) ?? scope;
        const query = within === undefined ? part : { ...part, scope: within };
        const roots = rootsOf(document, root);
        const options = { textQuery: 'text', offTree, selector: answerIn(document) } as const;
        if (query.query.kind === 'label') {
          // A label query reads a control's labels, as Playwright's getByLabel does, not its accessible name: a button is not labelled by its text.
          // An exact string matches any of them, as web()'s e2e-label engine does; a pattern only those Playwright's label precedence picks.
          const pattern = query.query.value;
          const sources = pattern.kind === 'string' && pattern.exact ? read.labels : read.patternLabels;
          const labelled = (node: SemanticNode): SemanticNode => {
            const label = sources.get(node.ref.id)?.find((each) => matchesText(each, pattern));
            const { name: _name, ...rest } = node;
            return { ...rest, ...(label === undefined ? {} : { name: label }), ...(node.children === undefined ? {} : { children: node.children.map(labelled) }) };
          };
          return markOf(resolveExpression(query, roots.map(labelled), options), document);
        }
        if (query.query.kind !== 'role') return markOf(resolveExpression(query, roots, options), document);
        // A role query reads hidden as Playwright's role selector does, and a mixed state as neither checked nor unchecked.
        const wanted = query.query;
        const found = resolveExpression(query, roleView(document, roots, root === undefined || read.documentOf.get(root.ref.id) !== document), options).filter((node) => {
          const id = node.ref.id;
          if (wanted.visible === true && byId.get(id)?.states?.hidden === true) return false;
          if (wanted.states?.checked !== undefined && read.roles.mixedChecked.has(id)) return false;
          return !(wanted.states?.pressed !== undefined && read.roles.mixedPressed.has(id));
        });
        return markOf(found, document);
      }
      case 'filter': {
        let source = await rewrite(part.source, scope, root);
        const byText = part.hasText !== undefined || part.hasNotText !== undefined;
        if (part.has !== undefined || part.hasNot !== undefined || byText) oneDocument(source, scope);
        // `has` and `hasNot` look inside each match, so in the document the matches are in.
        const inside = documentIn(source) ?? scope;
        const has = part.has === undefined ? undefined : innerLocator(part.has, part.source);
        const hasNot = part.hasNot === undefined ? undefined : innerLocator(part.hasNot, part.source);
        const matchesOf = (searched: LocatorExpression): readonly SemanticNode[] => resolveExpression(searched, rootsOf(inside, root), { textQuery: 'text', offTree, selector: answerIn(inside) });
        if (byText) {
          // Playwright tests an element's whole text (its text nodes and its descendants', joined with nothing between), so the page answers: a descendant's own text matching is not the element's.
          const matches = matchesOf(source);
          let kept: ReadonlySet<string> = new Set(matches.map((node) => node.ref.id));
          if (part.hasText !== undefined) kept = await queryWithin(inside, hasTextSelector('internal:has-text', part.hasText), [...kept]);
          if (part.hasNotText !== undefined) kept = await queryWithin(inside, hasTextSelector('internal:has-not-text', part.hasNotText), [...kept]);
          source = markOf(matches.filter((node) => kept.has(node.ref.id)), inside);
        }
        const { hasText: _hasText, hasNotText: _hasNotText, has: _has, hasNot: _hasNot, ...rest } = part;
        if ((has !== undefined && anyPart(has, searchesFromRoot)) || (hasNot !== undefined && anyPart(hasNot, searchesFromRoot))) {
          // A selector or a scope in the inner locator is searched from each match, so the inner locator is resolved once per match, under it; the page queries of all the matches go to each document in one call (`scopedSearch`).
          const holds = async (inner: LocatorExpression, match: SemanticNode): Promise<boolean> => {
            const found = await rewrite(inner, inside, match);
            return resolveExpression(found, rootsOf(inside, match), { textQuery: 'text', offTree, selector: answerIn(documentIn(found) ?? inside) }).length > 0;
          };
          const matches = matchesOf(source);
          const verdicts = await Promise.all(matches.map(async (match) => (has === undefined || (await holds(has, match))) && !(hasNot !== undefined && (await holds(hasNot, match)))));
          return markOf(matches.filter((_, position) => verdicts[position]), inside);
        }
        const hasPart = has === undefined ? undefined : await rewrite(has, inside, root);
        const hasNotPart = hasNot === undefined ? undefined : await rewrite(hasNot, inside, root);
        return { ...rest, source, ...(hasPart === undefined ? {} : { has: hasPart }), ...(hasNotPart === undefined ? {} : { hasNot: hasNotPart }) };
      }
      case 'index':
        return { ...part, source: await rewrite(part.source, scope, root) };
      case 'union':
        return { ...part, left: await rewrite(part.left, scope, root), right: await rewrite(part.right, scope, root) };
      case 'selector': {
        // Inside a `has`, a selector is searched from the match it tests, as Playwright's `has` searches it.
        if (part.scope === undefined) return from !== undefined ? markOf([...(await queryWithin(scope, part.selector, [from.ref.id]))].flatMap((id) => byId.get(id) ?? []), scope) : part;
        // The page searches from each of the scope's matches, as Playwright's `scope >> selector` does: a CSS ancestor walk stops at the scope, and XPath starts there.
        const within = await rewrite(part.scope, scope, root);
        oneDocument(within, scope);
        const document = documentIn(within) ?? scope;
        const scopes = resolveExpression(within, rootsOf(document, root), { textQuery: 'text', offTree, selector: answerIn(document) });
        const found = await queryWithin(document, part.selector, scopes.map((node) => node.ref.id));
        return markOf(scopes.length === 0 ? [] : [...found].flatMap((id) => byId.get(id) ?? []), document);
      }
    }
  };
  const resolved = anyPart(expression, needsRewrite) ? await rewrite(expression, tab.context) : expression;
  const nodes = resolveExpression(resolved, [read.tree], { textQuery: 'text', offTree, selector: answerIn(documentIn(resolved) ?? tab.context) });
  // A read that left a frame out (one that closed under it, stalled, or sits too deep) can leave the one match out: no match is not proof of absence, so the locator reads again until its deadline, unless the page counted no element its selectors match.
  if (read.truncated && nodes.length === 0 && !provenAbsent(expression, read.answer.counts, read.selected)) throw stale('the page was read only in part (a frame that changed under the read, did not answer, or is nested too deep), so no match does not show the element is absent');
  const alone = nodes.map(({ children: _children, ...node }) => node);
  // A narrowed read is no screen: it lists the candidates alone.
  if (narrow !== undefined) return { nodes: alone };
  const screen: EngineSnapshot = { location: read.answer.href, root: read.tree, viewport: read.answer.viewport, ...(read.truncated ? { truncated: true } : {}) };
  return { nodes: alone, screen };
}
