import {
  EngineError,
  OBSERVED_NAME_LIMIT,
  OBSERVED_TEXT_LIMIT,
  resolveExpression,
  TestError,
  type CustomLocatorExpression,
  type EngineSnapshot,
  type LocatorExpression,
  type SemanticNode,
} from '@e2e-dev/core/engine';
import { assembleTree, SECURE_FIELD_SELECTOR, type AllCandidateFilter } from '@e2e-dev/dom';
import type { DevTools, PageNodes, PageRead, PageReadOptions } from './devtools.ts';
import { stale } from './errors.ts';
import type { PageTarget } from './page.ts';
import { nodeId, ROOT_ID, type AppWindow } from './windows.ts';

const MAX_OBSERVED_NODES = 3_000;
const MAX_LOCATE_NODES = 50_000;
const MAX_SCOPED_ROUNDS = 16;

export interface WindowRead {
  readonly window: AppWindow;
  readonly generation: number;
  readonly root: SemanticNode;
  readonly truncated: boolean;
  readonly url: string;
  readonly viewport: { readonly width: number; readonly height: number };
}

type AriaRead = NonNullable<PageNodes['nodes'][number]['ariaRead']>;

interface LocateRead extends WindowRead {
  readonly selected: ReadonlyMap<string, ReadonlySet<string>>;
  readonly ariaHidden: ReadonlySet<string>;
  readonly mixed: ReadonlySet<string>;
  readonly labels: ReadonlyMap<string, readonly string[]>;
  readonly ariaReads: ReadonlyMap<string, AriaRead>;
  readonly valued: ReadonlySet<string>;
  readonly screen?: WindowRead;
}

export interface ReadContext {
  readonly testIdAttribute: string;
}

const SELECTOR_TYPE = 'selector';
const VALUED_TYPE = '\u0000valued';
const SHOWN_TYPE = '\u0000shown';

export function selectorExpression(selector: string): CustomLocatorExpression {
  return { kind: 'custom', type: SELECTOR_TYPE, value: selector };
}

function expressionSelectors(expression: LocatorExpression, found = new Set<string>()): readonly string[] {
  switch (expression.kind) {
    case 'query':
      if (expression.query.kind === 'text') found.add('svg title');
      if (expression.scope !== undefined) expressionSelectors(expression.scope, found);
      break;
    case 'filter':
      for (const inner of [expression.source, expression.has, expression.hasNot]) if (inner !== undefined) expressionSelectors(inner, found);
      break;
    case 'index':
      expressionSelectors(expression.source, found);
      break;
    case 'union':
      expressionSelectors(expression.left, found);
      expressionSelectors(expression.right, found);
      break;
    case 'custom':
      if (expression.type === SELECTOR_TYPE && typeof expression.value === 'string') found.add(expression.value);
      for (const inner of [expression.source, expression.scope]) if (inner !== undefined) expressionSelectors(inner, found);
      break;
  }
  return [...found];
}

type QueryExpression = Extract<LocatorExpression, { kind: 'query' }>;

function rewriteQueries(expression: LocatorExpression, rewrite: (part: QueryExpression) => LocatorExpression | undefined): LocatorExpression {
  switch (expression.kind) {
    case 'query': {
      const scope = expression.scope === undefined ? undefined : rewriteQueries(expression.scope, rewrite);
      const scoped = scope === expression.scope ? expression : { ...expression, ...(scope === undefined ? {} : { scope }) };
      return rewrite(scoped) ?? scoped;
    }
    case 'filter': {
      const source = rewriteQueries(expression.source, rewrite);
      const has = expression.has === undefined ? undefined : rewriteQueries(expression.has, rewrite);
      const hasNot = expression.hasNot === undefined ? undefined : rewriteQueries(expression.hasNot, rewrite);
      if (source === expression.source && has === expression.has && hasNot === expression.hasNot) return expression;
      return { ...expression, source, ...(has === undefined ? {} : { has }), ...(hasNot === undefined ? {} : { hasNot }) };
    }
    case 'index': {
      const source = rewriteQueries(expression.source, rewrite);
      return source === expression.source ? expression : { ...expression, source };
    }
    case 'union': {
      const left = rewriteQueries(expression.left, rewrite);
      const right = rewriteQueries(expression.right, rewrite);
      return left === expression.left && right === expression.right ? expression : { ...expression, left, right };
    }
    case 'custom': {
      const source = expression.source === undefined ? undefined : rewriteQueries(expression.source, rewrite);
      const scope = expression.scope === undefined ? undefined : rewriteQueries(expression.scope, rewrite);
      if (source === expression.source && scope === expression.scope) return expression;
      return { ...expression, ...(source === undefined ? {} : { source }), ...(scope === undefined ? {} : { scope }) };
    }
  }
}

function markDisplayValues(expression: LocatorExpression): LocatorExpression {
  return rewriteQueries(expression, ({ query, scope }) =>
    query.kind === 'displayValue' ? { kind: 'custom', type: VALUED_TYPE, value: null, source: { kind: 'query', query }, ...(scope === undefined ? {} : { scope }) } : undefined,
  );
}

function markShownText(expression: LocatorExpression): LocatorExpression {
  return rewriteQueries(expression, (part) => {
    if (part.query.kind !== 'text' || part.query.visible !== true) return undefined;
    const { visible: _visible, ...query } = part.query;
    return { kind: 'custom', type: SHOWN_TYPE, value: null, source: { ...part, query } };
  });
}

export type ReadMode = 'tree' | 'all';

export async function readWindow(devtools: DevTools, window: AppWindow, mode: ReadMode, context: ReadContext): Promise<WindowRead> {
  if (mode === 'all') return await readAll(devtools, window, context, undefined, false, false);
  const { page } = window;
  const { generation } = page;
  const answer = await inDocument(window, generation, () => devtools.read(page, { ...readOptions(context), mode: treeMode(page) }, []));
  return built(window, generation, answer, answer, true);
}

function filterFor(expression: LocatorExpression | undefined): AllCandidateFilter | undefined {
  if (expression === undefined) return undefined;
  if (expression.kind === 'index') return filterFor(expression.source);
  if (expression.kind === 'custom' && expression.type === SELECTOR_TYPE && expression.source === undefined && expression.scope === undefined) return { kind: 'keep' };
  if (expression.kind !== 'query' || expression.scope !== undefined) return undefined;
  const { query } = expression;
  switch (query.kind) {
    case 'testId':
    case 'label':
    case 'placeholder':
    case 'displayValue':
      return { kind: query.kind };
    case 'role':
      return query.value.kind === 'string' && query.value.value !== '' ? { kind: 'role', role: query.value.value } : undefined;
    default:
      return undefined;
  }
}

async function readAll(devtools: DevTools, window: AppWindow, context: ReadContext, expression: LocatorExpression | undefined, withScreen: boolean, valued: boolean): Promise<LocateRead> {
  const filter = filterFor(expression);
  const { page } = window;
  const { generation } = page;
  const answer = await inDocument(window, generation, () =>
    devtools.read(
      page,
      {
        ...readOptions(context),
        mode: { kind: 'all', maxNodes: MAX_LOCATE_NODES, idSeed: page.reserveIds(MAX_LOCATE_NODES), ...(filter === undefined ? {} : { filter, countSkipped: true }) },
        ...(withScreen ? { screen: treeMode(page) } : {}),
        valued,
      },
      expression === undefined ? [] : expressionSelectors(expression),
    ),
  );
  const invalid = Object.entries(answer.invalid)[0];
  if (invalid !== undefined) throw new TestError('INVALID_LOCATOR', `${JSON.stringify(invalid[0])} is not a CSS selector: ${invalid[1]}`);
  if (expression !== undefined && answer.truncated) throw stale(`the window was read only in part (more than ${MAX_LOCATE_NODES} elements), so its matches may not be all of them`);
  const read = built(window, generation, answer, answer, false);
  const idOf = (id: string): string => nodeId(window, generation, id);
  const labels = new Map<string, readonly string[]>();
  const ariaReads = new Map<string, AriaRead>();
  for (const [index, id] of answer.ids.entries()) {
    const found = answer.nodes[index]?.labels;
    if (found !== null && found !== undefined) labels.set(idOf(id), found);
    const aria = answer.nodes[index]?.ariaRead;
    if (aria !== undefined) ariaReads.set(idOf(id), aria);
  }

  return {
    ...read,
    selected: new Map(Object.entries(answer.selected).map(([selector, ids]) => [selector, new Set(ids.map(idOf))])),
    ariaHidden: new Set(answer.ids.filter((_, index) => answer.nodes[index]?.ariaHidden === true).map(idOf)),
    mixed: new Set(answer.ids.filter((_, index) => answer.nodes[index]?.mixed === true).map(idOf)),
    labels,
    ariaReads,
    valued: new Set((answer.valued ?? []).map(idOf)),
    ...(answer.screen === undefined ? {} : { screen: built(window, generation, answer, answer.screen, true) }),
  };
}

function readOptions(context: ReadContext): Pick<PageReadOptions, 'testIdAttribute' | 'secureFieldSelector'> {
  return { testIdAttribute: context.testIdAttribute, secureFieldSelector: SECURE_FIELD_SELECTOR };
}

function treeMode(page: PageTarget): NonNullable<PageReadOptions['screen']> {
  return { kind: 'tree', maxNodes: MAX_OBSERVED_NODES, idSeed: page.reserveIds(MAX_OBSERVED_NODES), nameLimit: OBSERVED_NAME_LIMIT, textLimit: OBSERVED_TEXT_LIMIT };
}

function built(window: AppWindow, generation: number, answer: PageRead, part: PageNodes, observation: boolean): WindowRead {
  const { nodes, ids } = part;
  if (!Array.isArray(ids) || ids.length !== nodes.length || nodes.length === 0) throw stale('the window has no document yet');
  const tree = assembleTree(
    nodes,
    ids.map((id, index) => (observation && index === 0 ? ROOT_ID : nodeId(window, generation, id))),
    [],
    new Map(),
  );
  return {
    window,
    generation,
    root: observation && answer.title !== '' ? { ...tree, name: answer.title.slice(0, OBSERVED_NAME_LIMIT) } : tree,
    truncated: part.truncated,
    url: window.page.url(),
    viewport: answer.viewport,
  };
}

export async function inDocument<T>(window: AppWindow, generation: number, read: () => Promise<T>): Promise<T> {
  const moved = (): boolean => window.page.generation !== generation;
  let result: T;
  try {
    result = await read();
  } catch (cause) {
    if (moved()) throw stale('the window loaded another document while it was read', cause);
    throw cause;
  }
  if (moved()) throw stale('the window loaded another document while it was read');
  return result;
}

export function snapshotOf(read: WindowRead, open: readonly AppWindow[]): EngineSnapshot {
  const active = open.indexOf(read.window);
  return {
    location: read.url,
    root: read.root,
    viewport: read.viewport,
    ...(read.truncated ? { truncated: true } : {}),
    ...(open.length >= 2 && active >= 0 ? { screens: { count: open.length, active } } : {}),
  };
}

interface ScopedAsk {
  readonly ids: readonly string[];
  readonly selector: string;
}

function adjustRoles(node: SemanticNode, ariaReads: ReadonlyMap<string, AriaRead>): SemanticNode {
  const aria = ariaReads.get(node.ref.id);
  const children = node.children?.map((child) => adjustRoles(child, ariaReads));
  if (aria === undefined) return children === undefined ? node : { ...node, children };
  const { role: _oldRole, name: _oldName, level: _oldLevel, ...rest } = node;
  return {
    ...rest,
    ...(aria.role === null ? {} : { role: aria.role }),
    ...(aria.name === null ? {} : { name: aria.name }),
    ...(aria.level === null ? {} : { level: aria.level }),
    ...(aria.states === undefined ? {} : { states: { ...node.states, ...aria.states } }),
    ...(children === undefined ? {} : { children }),
  };
}

export async function locateIn(
  devtools: DevTools,
  window: AppWindow,
  expression: LocatorExpression,
  context: ReadContext,
  withScreen = false,
  reread = false,
): Promise<{ readonly nodes: readonly SemanticNode[]; readonly screen: WindowRead | undefined }> {
  const valueQueries = markDisplayValues(expression);
  const read = await readAll(devtools, window, context, expression, withScreen, valueQueries !== expression);
  const hasRoleQuery = (part: LocatorExpression): boolean => {
    switch (part.kind) {
      case 'query':
        return part.query.kind === 'role' || (part.scope !== undefined && hasRoleQuery(part.scope));
      case 'filter':
        return hasRoleQuery(part.source) || (part.has !== undefined && hasRoleQuery(part.has)) || (part.hasNot !== undefined && hasRoleQuery(part.hasNot));
      case 'index':
        return hasRoleQuery(part.source);
      case 'union':
        return hasRoleQuery(part.left) || hasRoleQuery(part.right);
      case 'custom':
        return (part.source !== undefined && hasRoleQuery(part.source)) || (part.scope !== undefined && hasRoleQuery(part.scope));
    }
  };
  const applyAria = read.ariaReads.size > 0 && hasRoleQuery(expression);
  const ROLE_MARK = '\u0000role';
  const roleMarks = new Map<string, Set<string>>();
  const markOf = (ids: Set<string>): CustomLocatorExpression => {
    const key = String(roleMarks.size);
    roleMarks.set(key, ids);
    return { kind: 'custom', type: ROLE_MARK, value: key };
  };
  const nodeById = new Map<string, SemanticNode>();
  const index = (node: SemanticNode): void => {
    nodeById.set(node.ref.id, node);
    for (const child of node.children ?? []) index(child);
  };
  index(read.root);
  const scoped = new Map<string, readonly string[]>();
  const wanted = new Map<string, ScopedAsk>();
  const resolveOptions = {
    textQuery: 'text' as const,
    roleHidden: (node: SemanticNode) => read.ariaHidden.has(node.ref.id),
    mixed: (node: SemanticNode) => read.mixed.has(node.ref.id),
    labels: (node: SemanticNode) => read.labels.get(node.ref.id),
    custom: (node: CustomLocatorExpression, candidates: readonly SemanticNode[], resolveInner: (inner: LocatorExpression) => readonly SemanticNode[], scopes: readonly SemanticNode[] | undefined) => {
      if (node.type === VALUED_TYPE && node.source !== undefined) return resolveInner(node.source).filter((candidate) => read.valued.has(candidate.ref.id));
      if (node.type === SHOWN_TYPE && node.source !== undefined) return resolveInner(node.source).filter((candidate) => candidate.states?.hidden !== true);
      if (node.type === ROLE_MARK && typeof node.value === 'string') {
        const marked = roleMarks.get(node.value);
        return marked === undefined ? [] : candidates.filter((candidate) => marked.has(candidate.ref.id));
      }
      if (node.type !== SELECTOR_TYPE || typeof node.value !== 'string') {
        throw new EngineError('UNSUPPORTED_CAPABILITY', `an electron() target resolves no custom locator of type ${JSON.stringify(node.type)}`, { retryable: false });
      }
      if (scopes === undefined) {
        const matched = read.selected.get(node.value);
        return matched === undefined ? [] : candidates.filter((candidate) => matched.has(candidate.ref.id));
      }
      if (scopes.length === 0) return [];
      const ids = scopes.map((scope) => scope.ref.id);
      const key = JSON.stringify([ids, node.value]);
      const answer = scoped.get(key);
      if (answer === undefined) {
        wanted.set(key, { ids, selector: node.value });
        return [];
      }
      return answer.flatMap((id) => nodeById.get(id) ?? []);
    },
  };
  const queries = markShownText(valueQueries);
  const roleRoot = applyAria ? adjustRoles(read.root, read.ariaReads) : read.root;
  const rewriteRoles = (part: LocatorExpression): LocatorExpression => {
    switch (part.kind) {
      case 'query': {
        const scope = part.scope === undefined ? undefined : rewriteRoles(part.scope);
        if (part.query.kind !== 'role') return scope === undefined ? part : { ...part, scope };
        const mark = markOf(new Set(resolveExpression({ kind: 'query', query: part.query }, [roleRoot], resolveOptions).map((node) => node.ref.id)));
        return scope === undefined ? mark : { ...mark, scope };
      }
      case 'filter':
        return {
          ...part,
          source: rewriteRoles(part.source),
          ...(part.has === undefined ? {} : { has: rewriteRoles(part.has) }),
          ...(part.hasNot === undefined ? {} : { hasNot: rewriteRoles(part.hasNot) }),
        };
      case 'index':
        return { ...part, source: rewriteRoles(part.source) };
      case 'union':
        return { ...part, left: rewriteRoles(part.left), right: rewriteRoles(part.right) };
      case 'custom':
        return {
          ...part,
          ...(part.source === undefined ? {} : { source: rewriteRoles(part.source) }),
          ...(part.scope === undefined ? {} : { scope: rewriteRoles(part.scope) }),
        };
    }
  };
  const resolved = applyAria ? rewriteRoles(queries) : queries;
  const prefix = nodeId(window, read.generation, '');
  for (let round = 0; ; round += 1) {
    wanted.clear();
    const nodes = resolveExpression(resolved, [read.root], resolveOptions);
    if (wanted.size === 0) return { nodes, screen: read.screen };
    if (round === MAX_SCOPED_ROUNDS) throw new EngineError('ENGINE_FAILURE', `the locator nests selectors in has, hasNot, or within more than ${MAX_SCOPED_ROUNDS} levels deep`, { retryable: false });
    const asks = [...wanted.entries()];
    const answer = await inDocument(window, read.generation, () => devtools.scopedQuery(window.page, asks.map(([, ask]) => ({ ids: ask.ids.map((id) => id.slice(prefix.length)), selector: ask.selector }))));
    if (answer === null) throw stale('the window changed while it was read: an element a selector runs from left the document');
    const answers = asks.map((_, at) => (answer[at] ?? []).map((id) => (id === null ? undefined : `${prefix}${id}`)));
    if (!reread && answers.some((ids) => ids.some((id) => id === undefined || !nodeById.has(id)))) return locateIn(devtools, window, expression, context, withScreen, true);
    for (const [at, [key]] of asks.entries()) scoped.set(key, (answers[at] ?? []).filter((id) => id !== undefined));
  }
}
