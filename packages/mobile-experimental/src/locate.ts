import {
  EngineError,
  compileTextMatcher,
  type LocatorExpression,
  type SemanticNode,
  type SemanticQuery,
} from '@e2e-dev/core/engine';
import type { ProjectedNode } from './nodes.ts';
import type { MobilePlatform } from './options.ts';
import { compileSelector } from './selector.ts';

interface Range {
  readonly start: number;
  readonly end: number;
}

function descendantRangesOf(ancestors: readonly ProjectedNode[]): Range[] {
  const ranges: Range[] = [];
  let coveredUntil = 0;
  for (const { pos, subtreeEnd } of ancestors) {
    if (pos < coveredUntil || pos + 1 === subtreeEnd) continue;
    ranges.push({ start: pos + 1, end: subtreeEnd });
    coveredUntil = subtreeEnd;
  }
  return ranges;
}

export function resolveExpression(
  expression: LocatorExpression,
  index: readonly ProjectedNode[],
  platform: MobilePlatform,
): ProjectedNode[] {
  return frontFirst(resolve(expression, index, 0, index.length, platform));
}

function resolve(
  expression: LocatorExpression,
  index: readonly ProjectedNode[],
  start: number,
  end: number,
  platform: MobilePlatform,
): ProjectedNode[] {
  switch (expression.kind) {
    case 'union': {
      const left = resolve(expression.left, index, start, end, platform);
      const right = resolve(expression.right, index, start, end, platform);
      if (left.length === 0) return right;
      if (right.length === 0) return left;
      const matches = new Set([...left, ...right]);
      const out: ProjectedNode[] = [];
      for (let i = start; i < end; i += 1) {
        const entry = index[i]!;
        if (matches.has(entry)) out.push(entry);
      }
      return out;
    }
    case 'query': {
      const ranges: readonly Range[] =
        expression.scope === undefined
          ? [{ start, end }]
          : descendantRangesOf(resolve(expression.scope, index, start, end, platform));
      if (ranges.length === 0) return [];
      const matches = collectMatches(ranges, index, compileQueryMatcher(expression.query, false));
      const resolved =
        matches.length === 0 && platform === 'android' && expression.query.kind === 'testId'
          ? collectMatches(ranges, index, compileQueryMatcher(expression.query, true))
          : matches;
      if (expression.query.kind === 'placeholder') return deduplicatePlaceholders(resolved);
      const narrowed = ECHOED_QUERY_KINDS.has(expression.query.kind) ? innermostOnly(resolved) : resolved;
      return expression.query.kind === 'label' ? dropWebLabels(narrowed) : narrowed;
    }
    case 'filter': {
      const source = resolve(expression.source, index, start, end, platform);
      if (source.length === 0) return [];
      const hasText = expression.hasText === undefined ? undefined : compileTextMatcher(expression.hasText);
      const hasNotText = expression.hasNotText === undefined ? undefined : compileTextMatcher(expression.hasNotText);
      const has = expression.has;
      const hasNot = expression.hasNot;
      const out: ProjectedNode[] = [];
      for (let i = 0; i < source.length; i += 1) {
        const entry = source[i]!;
        const subStart = entry.pos + 1;
        const subEnd = entry.subtreeEnd;
        if (hasText !== undefined && !subtreeHasText(entry, index, hasText)) continue;
        if (hasNotText !== undefined && subtreeHasText(entry, index, hasNotText)) continue;
        if (has !== undefined && resolve(has, index, subStart, subEnd, platform).length === 0) continue;
        if (hasNot !== undefined && resolve(hasNot, index, subStart, subEnd, platform).length > 0) continue;
        out.push(entry);
      }
      return out;
    }
    case 'index': {
      const source = frontFirst(resolve(expression.source, index, start, end, platform));
      const { index: position } = expression;
      const edge = position === 'first' ? 0 : source.length - 1;
      const picked = source[typeof position === 'number' ? position : edge];
      return picked === undefined ? [] : [picked];
    }
    case 'custom': {
      if (expression.type !== 'selector' || typeof expression.value !== 'string' || expression.source !== undefined) {
        throw new EngineError('UNSUPPORTED_CAPABILITY', `a device surface resolves selectors only, not a custom "${expression.type}" node`, {
          retryable: false,
        });
      }
      const matcher = compileSelector(expression.value, platform);
      if (expression.scope === undefined) {
        return matcher(start === 0 && end === index.length ? index : index.slice(start, end));
      }
      const ranges = descendantRangesOf(resolve(expression.scope, index, start, end, platform));
      if (ranges.length === 0) return [];
      const candidates: ProjectedNode[] = [];
      for (let r = 0; r < ranges.length; r += 1) {
        const range = ranges[r]!;
        for (let i = range.start; i < range.end; i += 1) candidates.push(index[i]!);
      }
      return matcher(candidates);
    }
  }
}

function collectMatches(
  ranges: readonly Range[],
  index: readonly ProjectedNode[],
  matchesQuery: (entry: ProjectedNode) => boolean,
): ProjectedNode[] {
  const out: ProjectedNode[] = [];
  for (let r = 0; r < ranges.length; r += 1) {
    const range = ranges[r]!;
    for (let i = range.start; i < range.end; i += 1) {
      const entry = index[i]!;
      if (matchesQuery(entry)) out.push(entry);
    }
  }
  return out;
}

function frontFirst(matches: ProjectedNode[]): ProjectedNode[] {
  const front = matches.filter((entry) => entry.raw.behind !== true);
  return front.length === 0 ? matches : front;
}

export function picksByPosition(expression: LocatorExpression): boolean {
  switch (expression.kind) {
    case 'index':
      return true;
    case 'union':
      return picksByPosition(expression.left) || picksByPosition(expression.right);
    case 'filter':
      return picksByPosition(expression.source);
    case 'query':
    case 'custom':
      return expression.scope !== undefined && picksByPosition(expression.scope);
  }
}

const ANDROID_RESOURCE_ID = /^([A-Za-z][\w.]*):id\/(.+)$/;

const ECHOED_QUERY_KINDS: ReadonlySet<SemanticQuery['kind']> = new Set(['text', 'label']);

const WEB_FORM_CONTROL_ROLES: ReadonlySet<string> = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
]);

const WEB_LABEL_ROLES: ReadonlySet<string> = new Set(['group', 'text']);

function webViewOf(entry: ProjectedNode): ProjectedNode | undefined {
  for (let parent = entry.parent; parent !== undefined; parent = parent.parent) {
    if (parent.raw.role === 'android.webkit.WebView') return parent;
  }
  return undefined;
}

function isAsReachable(control: ProjectedNode, label: ProjectedNode): boolean {
  if (control.raw.behind === true && label.raw.behind !== true) return false;
  if (control.node.states?.hidden === true && label.node.states?.hidden !== true) return false;
  return true;
}

function dropWebLabels(matches: ProjectedNode[]): ProjectedNode[] {
  if (matches.length <= 1) return matches;
  const controls = matches
    .map((entry) => ({ entry, webView: webViewOf(entry) }))
    .filter((item): item is { readonly entry: ProjectedNode; readonly webView: ProjectedNode } =>
      item.webView !== undefined && WEB_FORM_CONTROL_ROLES.has(item.entry.node.role ?? ''),
    );
  if (controls.length === 0) return matches;
  return matches.filter((entry) => {
    if (!WEB_LABEL_ROLES.has(entry.node.role ?? '') || entry.subtreeEnd !== entry.pos + 1) return true;
    const webView = webViewOf(entry);
    if (webView === undefined) return true;
    return !controls.some((control) =>
      control.webView === webView && control.entry.node.name === entry.node.name && isAsReachable(control.entry, entry),
    );
  });
}

function innermostOnly(matches: ProjectedNode[]): ProjectedNode[] {
  if (matches.length <= 1) return matches;
  return matches.filter((entry, i) => {
    const next = matches[i + 1];
    return next === undefined || next.pos >= entry.subtreeEnd;
  });
}

function isInputNode(entry: ProjectedNode): boolean {
  return entry.raw.editable === true || entry.node.role === 'textbox' || entry.node.role === 'combobox' || entry.node.role === 'searchbox';
}

function deduplicatePlaceholders(matches: ProjectedNode[]): ProjectedNode[] {
  if (matches.length <= 1) return matches;
  const kept: ProjectedNode[] = [];
  for (const entry of matches) {
    const parent = kept.at(-1);
    if (parent !== undefined && entry.pos < parent.subtreeEnd) {
      if (isInputNode(parent) && !isInputNode(entry)) continue;
      kept.pop();
    }
    kept.push(entry);
  }
  return kept;
}

function nodeMatchesText(node: SemanticNode, matches: (text: string) => boolean): boolean {
  return (
    (node.name !== undefined && matches(node.name)) ||
    (node.text !== undefined && matches(node.text)) ||
    (node.value !== undefined && matches(node.value))
  );
}

function subtreeHasText(
  entry: ProjectedNode,
  index: readonly ProjectedNode[],
  matches: (text: string) => boolean,
): boolean {
  for (let i = entry.pos; i < entry.subtreeEnd; i += 1) {
    if (nodeMatchesText(index[i]!.node, matches)) return true;
  }
  return false;
}

const STATE_KEYS = ['checked', 'disabled', 'selected', 'expanded', 'pressed'] as const;

function isMixed({ node, raw }: ProjectedNode, key: (typeof STATE_KEYS)[number]): boolean {
  return (key === 'checked' || key === 'pressed') && node.states?.[key] === undefined && raw.checked === 'mixed';
}

function roleState(node: SemanticNode, key: (typeof STATE_KEYS)[number]): boolean | undefined {
  return key === 'expanded' ? node.states?.expanded : (node.states?.[key] ?? false);
}

function compileQueryMatcher(query: SemanticQuery, withoutPackage: boolean): (entry: ProjectedNode) => boolean {
  const onlyVisible = query.visible === true;
  switch (query.kind) {
    case 'role': {
      if (query.value.kind !== 'string') {
        return () => {
          throw new EngineError('ENGINE_FAILURE', 'role query value must be a string', { retryable: false });
        };
      }
      const wantedRole = query.value.value;
      const nameMatcher = query.name === undefined ? undefined : compileTextMatcher(query.name);
      const wanted = query.states;
      const stateChecks: (readonly [(typeof STATE_KEYS)[number], boolean])[] = [];
      if (wanted !== undefined) {
        for (const key of STATE_KEYS) {
          const expected = wanted[key];
          if (expected !== undefined) stateChecks.push([key, expected]);
        }
      }
      const wantedLevel = query.level;
      return (entry) => {
        const node = entry.node;
        if ((node.role ?? '') !== wantedRole) return false;
        if (node.states?.hidden === true) return false;
        if (nameMatcher !== undefined && !nameMatcher(node.name ?? '')) return false;
        for (let i = 0; i < stateChecks.length; i += 1) {
          const [key, expected] = stateChecks[i]!;
          if (roleState(node, key) !== expected || isMixed(entry, key)) return false;
        }
        return wantedLevel === undefined || node.level === wantedLevel;
      };
    }
    case 'label': {
      const matcher = compileTextMatcher(query.value);
      return (entry) => {
        const node = entry.node;
        if (onlyVisible && node.states?.hidden === true) return false;
        return node.name !== undefined && matcher(node.name);
      };
    }
    case 'placeholder': {
      const matcher = compileTextMatcher(query.value);
      return (entry) => {
        const node = entry.node;
        if (onlyVisible && node.states?.hidden === true) return false;
        const placeholder = node.attributes?.['placeholder'];
        return placeholder !== undefined && matcher(placeholder);
      };
    }
    case 'text': {
      const matcher = compileTextMatcher(query.value);
      return (entry) => {
        const node = entry.node;
        if (onlyVisible && node.states?.hidden === true) return false;
        const shown = shownText(node);
        return shown !== undefined && matcher(shown);
      };
    }
    case 'displayValue': {
      const matcher = compileTextMatcher(query.value);
      return (entry) => {
        const node = entry.node;
        if (onlyVisible && node.states?.hidden === true) return false;
        return node.value !== undefined && matcher(node.value);
      };
    }
    case 'testId': {
      const matcher = compileTextMatcher(query.value);
      if (withoutPackage) {
        return (entry) => {
          const node = entry.node;
          if (onlyVisible && node.states?.hidden === true) return false;
          if (node.testId === undefined) return false;
          const match = ANDROID_RESOURCE_ID.exec(node.testId);
          return match !== null && match[1] !== 'android' && match[2] !== undefined && matcher(match[2]);
        };
      }
      return (entry) => {
        const node = entry.node;
        if (onlyVisible && node.states?.hidden === true) return false;
        return node.testId !== undefined && matcher(node.testId);
      };
    }
  }
}

const NON_WHITESPACE = /\S/u;

function shownText(node: Pick<SemanticNode, 'name' | 'text'>): string | undefined {
  return node.text !== undefined && NON_WHITESPACE.test(node.text) ? node.text : node.name;
}
