import type { RedactedNode } from '../agent/observation.ts';
import { describeTarget } from '../agent/actions.ts';
import { CLOCK_TIME, DAY_MONTH_DATE, ISO_DATE, MONTH_DAY_DATE } from '../internal/dates.ts';
import { bound, collapseText } from '../internal/text.ts';
import { descriptorTiers, fieldsEqual, tierView, type DescriptorField, type DescriptorTier } from './relocate.ts';
import {
  MAX_TRACE_ANCHORS,
  MAX_TRACE_DESCRIPTOR_CHARS,
  TRACE_ANCHOR_STATES,
  type TraceAnchorState,
  type TraceTargetDescriptor,
} from './trace.ts';

export interface StepDelta {
  readonly appeared: TraceTargetDescriptor[];
  readonly gone: TraceTargetDescriptor[];
}

export interface RecordedDelta {
  readonly endAnchors?: readonly TraceTargetDescriptor[];
  readonly goneAnchors?: readonly TraceTargetDescriptor[];
}

const ANCHOR_FIELDS: readonly DescriptorField[] = ['role', 'name', 'text', 'testId', 'placeholder', 'inputPurpose'];

const ANNOUNCEMENT_ROLES: ReadonlySet<string> = new Set(['alert', 'alertdialog', 'status']);

const ALERT_ROLES: ReadonlySet<string> = new Set(['alert', 'alertdialog']);

export function describeDelta(
  startNodes: ReadonlyMap<string, RedactedNode>,
  endNodes: ReadonlyMap<string, RedactedNode>,
  routeMoved: boolean,
): StepDelta {
  const start = projectAnchors(startNodes);
  const end = projectAnchors(endNodes);
  const startKeys = new Set(start.map((anchor) => anchor.key));
  const endKeys = new Set(end.map((anchor) => anchor.key));
  const appeared = deltaSide(end, start, (anchor) => startKeys.has(anchor.key), routeMoved);
  const candidates = anchorCandidates(end);
  const gone = deltaSide(start, end, ({ key, descriptor }) => endKeys.has(key) || anchorIn(descriptor, candidates(descriptor)), routeMoved);
  const pick = (side: DeltaSide, other: DeltaSide) => {
    const fallback = other.stable.length > 0 ? side.withCounts : side.all;
    const kept = side.stable.length > 0 ? side.stable : fallback;
    return kept.slice(0, MAX_TRACE_ANCHORS).map((anchor) => anchor.descriptor);
  };
  return { appeared: pick(appeared, gone), gone: pick(gone, appeared) };
}

function anchorCandidates(nodes: readonly AnchorNode[]): (anchor: TraceTargetDescriptor) => readonly AnchorNode[] {
  const fields = ['value', 'name', 'text', 'placeholder', 'testId'] as const;
  const groups = new Map<(typeof fields)[number], Map<string, AnchorNode[]>>();
  const group = (field: (typeof fields)[number], key: string): readonly AnchorNode[] => {
    let buckets = groups.get(field);
    if (buckets === undefined) {
      buckets = new Map<string, AnchorNode[]>();
      for (const node of nodes) {
        const value = node.descriptor[field];
        if (value === undefined) continue;
        const bucket = buckets.get(value);
        if (bucket === undefined) buckets.set(value, [node]);
        else bucket.push(node);
      }
      groups.set(field, buckets);
    }
    return buckets.get(key) ?? [];
  };
  return (anchor) => {
    if (isAlert(anchor)) return nodes;
    let best = nodes;
    for (const field of fields) {
      const key = anchor[field];
      if (key === undefined) continue;
      if (field === 'testId' && descriptorTiers(anchor).some((tier) => tier.kind === 'semantic')) continue;
      const matches = group(field, key);
      if (matches.length <= 1) return matches;
      if (matches.length < best.length) best = matches;
    }
    return best;
  };
}

interface DeltaSide {
  readonly all: readonly AnchorNode[];
  readonly stable: readonly AnchorNode[];
  readonly withCounts: readonly AnchorNode[];
}

interface AnchorNode {
  readonly descriptor: TraceTargetDescriptor;
  readonly key: string;
  readonly leaf: boolean;
}

function deltaSide(
  nodes: readonly AnchorNode[],
  other: readonly AnchorNode[],
  inOther: (anchor: AnchorNode) => boolean,
  routeMoved: boolean,
): DeltaSide {
  let otherShapes: Set<string> | undefined;
  const countIsData = (count: TraceTargetDescriptor): boolean => {
    if (routeMoved) return true;
    otherShapes ??= new Set(other.map((anchor) => countShape(anchor.descriptor)));
    return otherShapes.has(countShape(count));
  };
  const seen = new Set<string>();
  const announcements: AnchorNode[] = [];
  const leaves: AnchorNode[] = [];
  const containers: AnchorNode[] = [];
  for (const anchor of nodes) {
    if (seen.has(anchor.key) || inOther(anchor)) continue;
    seen.add(anchor.key);
    const role = anchor.descriptor.role ?? '';
    if (ANNOUNCEMENT_ROLES.has(role)) announcements.push(anchor);
    else if (anchor.leaf) leaves.push(anchor);
    else containers.push(anchor);
  }
  const all = [...announcements, ...leaves, ...containers];
  return {
    all,
    stable: all.filter((anchor) => isAlert(anchor.descriptor) || !isVolatileAnchor(anchor.descriptor, countIsData)),
    withCounts: all.filter((anchor) => isAlert(anchor.descriptor) || !isTextVolatile(anchor.descriptor)),
  };
}

const VOLATILE_TEXT: readonly RegExp[] = [
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?/,
  /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{12,}\b/,
  /\b\d+\s*(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|weeks?|months?|years?)\b/i,
  MONTH_DAY_DATE,
  DAY_MONTH_DATE,
  ISO_DATE,
  CLOCK_TIME,
];

const STRUCTURED_TOKEN: readonly RegExp[] = [
  /^<secret:[^>]+>$/,
  /^[A-Za-z][A-Za-z0-9+.-]*:(?:\/\/\S+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})$/,
  /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/,
  /^@[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+(?:@\S+)?$/,
  /^[A-Za-z0-9][A-Za-z0-9._-]*@v?\d+(?:\.\d+){1,2}(?:[-+][A-Za-z0-9.-]+)?$/,
  /^\?[A-Za-z_][A-Za-z0-9_.-]*=[A-Za-z0-9_.~%+-]+(?:&[A-Za-z_][A-Za-z0-9_.-]*=[A-Za-z0-9_.~%+-]+)*$/,
  /^[A-Za-z_][A-Za-z0-9_.-]*=[A-Za-z0-9_.~%+-]+(?:&[A-Za-z_][A-Za-z0-9_.-]*=[A-Za-z0-9_.~%+-]+)+$/,
  /^(?:[A-Za-z_]+=)?[+-]?(?:[A-Z]{2,3})?\$\d[\d,]*(?:\.\d+)?(?:\/[A-Za-z0-9-]+)*$/,
  /^(?:Ctrl|Cmd|Alt|Opt|Shift|Meta)(?:\+[A-Za-z0-9]+)+$/i,
  /^\d+x\d+@\d+[A-Za-z]+$/,
];

const SECRET_SYMBOL = /[!@#$%^&*+=?~|\\]/;
const QUERY_SUFFIX = /^[A-Za-z0-9_.~%+-]+(?:=[A-Za-z0-9_.~%+-]*)?(?:&[A-Za-z0-9_.~%+-]+(?:=[A-Za-z0-9_.~%+-]*)?)*$/;
const FRAGMENT_SUFFIX = /^[A-Za-z0-9._~:/@-]+$/;
const ROUTE_PARAM_SEGMENT = /^(?:\{[A-Za-z_][A-Za-z0-9_]*\}|:[A-Za-z_][A-Za-z0-9_]*|\[[A-Za-z_][A-Za-z0-9_]*\])$/;

const MATCHING_DELIMITERS: Readonly<Record<string, string>> = {
  '(': ')',
  '[': ']',
  '{': '}',
  '<': '>',
  '"': '"',
  "'": "'",
  '`': '`',
};

const LABEL_PREFIX = /^([A-Za-z][A-Za-z_-]+[:=])(.+)$/;

function unwrapToken(raw: string): { readonly lead: string; readonly body: string; readonly trail: string } {
  let lead = '';
  let body = raw;
  let trail = '';
  while (body.length > 1 && '.,;:'.includes(body[body.length - 1]!)) {
    trail = `${body[body.length - 1]!}${trail}`;
    body = body.slice(0, -1);
  }
  while (body.length > 2 && MATCHING_DELIMITERS[body[0]!] === body[body.length - 1] && !/^<secret:[^>]+>$/.test(body)) {
    lead += body[0]!;
    trail = `${body[body.length - 1]!}${trail}`;
    body = body.slice(1, -1);
  }
  return { lead, body, trail };
}

function charKind(code: number): number {
  if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) return 0;
  if (code >= 48 && code <= 57) return 1;
  return 2;
}

function tokenTransitions(token: string): number {
  let transitions = 0;
  for (let index = 1; index < token.length; index += 1) {
    const prev = token.charCodeAt(index - 1);
    const curr = token.charCodeAt(index);
    const isCamelJump = prev >= 97 && prev <= 122 && curr >= 65 && curr <= 90;
    if (charKind(prev) !== charKind(curr) || isCamelJump) {
      transitions += 1;
    }
  }
  return transitions;
}

function isPathSegment(segment: string): boolean {
  if (ROUTE_PARAM_SEGMENT.test(segment)) return true;
  if (!/^[A-Za-z0-9._-]+$/.test(segment)) return false;
  const stem = segment.replace(/\.[A-Za-z0-9]{1,8}$/, '');
  const hasMixedWithDigit = /[a-z]/.test(stem) && /[A-Z]/.test(stem) && /\d/.test(stem);
  if (!hasMixedWithDigit || stem.length < 2) return true;
  const transitions = tokenTransitions(stem);
  return transitions < 4 || transitions / (stem.length - 1) < 0.55;
}

function isPathLike(token: string): boolean {
  if (/^[A-Za-z]:\\/.test(token)) {
    const segments = token.slice(3).split('\\').filter((seg) => seg !== '');
    return segments.length > 0 && segments.every(isPathSegment);
  }
  let pathPart = token;
  const hashIndex = pathPart.indexOf('#');
  if (hashIndex !== -1) {
    const fragment = pathPart.slice(hashIndex + 1);
    if (fragment.length === 0 || !FRAGMENT_SUFFIX.test(fragment)) return false;
    pathPart = pathPart.slice(0, hashIndex);
  }
  const queryIndex = pathPart.indexOf('?');
  if (queryIndex !== -1) {
    const query = pathPart.slice(queryIndex + 1);
    if (!QUERY_SUFFIX.test(query)) return false;
    pathPart = pathPart.slice(0, queryIndex);
  }
  const prefixMatch = /^(?:\.\.?\/|~\/|\/)/.exec(pathPart);
  const rest = prefixMatch ? pathPart.slice(prefixMatch[0].length) : pathPart;
  if (rest.length === 0) return false;
  const segments = rest.split('/').filter((seg) => seg !== '');
  if (segments.length === 0) return false;
  if (!prefixMatch && segments.length < 2) return false;
  return segments.every(isPathSegment);
}

function matchesStructuredPattern(token: string): boolean {
  return STRUCTURED_TOKEN.some((pattern) => pattern.test(token)) || isPathLike(token);
}

function isStructuredToken(token: string): boolean {
  if (matchesStructuredPattern(token)) return true;
  const stripped = token.replace(/^['"`(<[{]+/, '').replace(/['"`>)\]}.,;:!?]+$/, '');
  return stripped !== token && stripped.length > 0 && matchesStructuredPattern(stripped);
}

function countDistinctSecretSymbols(token: string): number {
  const seen = new Set<string>();
  for (const ch of token) {
    if (SECRET_SYMBOL.test(ch)) seen.add(ch);
  }
  return seen.size;
}

function isSymbolSecret(token: string): boolean {
  if (token.length < 12 || !/^[!-~]+$/.test(token)) return false;
  if (!/[A-Za-z]/.test(token) || !/\d/.test(token)) return false;
  if (!/[^A-Za-z0-9._-]/.test(token)) return false;
  if (isStructuredToken(token)) return false;
  const transitions = tokenTransitions(token);
  const hasMixedCase = /[a-z]/.test(token) && /[A-Z]/.test(token);
  if (SECRET_SYMBOL.test(token)) {
    if (/[a-z][A-Z]/.test(token)) return transitions >= 5;
    if (hasMixedCase) return transitions >= 7;
    return transitions >= 5 && countDistinctSecretSymbols(token) >= 2;
  }
  return hasMixedCase && transitions >= 8;
}

function matchSecretBody(raw: string): { readonly prefix: string; readonly suffix: string } | undefined {
  if (isStructuredToken(raw)) return undefined;
  const { lead, body, trail } = unwrapToken(raw);
  if (isStructuredToken(body)) return undefined;
  if (isSymbolSecret(body)) {
    const unquotedTrail = lead === '' && trail.length > 0 && /^[.,;:]+$/.test(trail);
    if (unquotedTrail && isSymbolSecret(raw)) return { prefix: '', suffix: '' };
    return { prefix: lead, suffix: trail };
  }
  if (lead === '' && body.length < 12 && body !== raw && isSymbolSecret(raw)) {
    return { prefix: '', suffix: '' };
  }
  return undefined;
}

function isHighEntropyFragment(rest: string): boolean {
  if (!SECRET_SYMBOL.test(rest) || !/[A-Za-z]/.test(rest) || !/\d/.test(rest)) return false;
  if (!/[a-z]/.test(rest) || !/[A-Z]/.test(rest)) return false;
  if (isStructuredToken(rest)) return false;
  return countDistinctSecretSymbols(rest) >= 2 && tokenTransitions(rest) >= 6;
}

function matchLabeledSecret(
  raw: string,
  lead: string,
  label: string,
  rest: string,
  trail: string,
): { readonly prefix: string; readonly suffix: string } | undefined {
  const inner = matchSecretBody(rest);
  if (inner) return { prefix: `${lead}${label}${inner.prefix}`, suffix: `${inner.suffix}${trail}` };
  if (isHighEntropyFragment(rest) && isSymbolSecret(raw)) {
    return { prefix: `${lead}${label}`, suffix: trail };
  }
  return undefined;
}

function matchSymbolSecretToken(raw: string): { readonly prefix: string; readonly suffix: string } | undefined {
  if (isStructuredToken(raw)) return undefined;
  const directLabel = LABEL_PREFIX.exec(raw);
  if (directLabel) {
    return matchLabeledSecret(raw, '', directLabel[1]!, directLabel[2]!, '');
  }
  const { lead, body, trail } = unwrapToken(raw);
  if (lead.length > 0) {
    const wrappedLabel = LABEL_PREFIX.exec(body);
    if (wrappedLabel) {
      return matchLabeledSecret(body, lead, wrappedLabel[1]!, wrappedLabel[2]!, trail);
    }
  }
  return matchSecretBody(raw);
}

function hasSymbolSecret(text: string): boolean {
  for (const match of text.matchAll(/\S+/g)) {
    if (matchSymbolSecretToken(match[0]) !== undefined) return true;
  }
  return false;
}

function maskSymbolSecrets(text: string): string {
  return text.replace(/\S+/g, (raw) => {
    const matched = matchSymbolSecretToken(raw);
    return matched ? `${matched.prefix}#${matched.suffix}` : raw;
  });
}
const COUNT_TEXT: readonly RegExp[] = [
  /\b\d+\s*(?:to|-|\u2013)\s*\d+\s+of\s+\d+\b/i,
  /\b\d+\s+(?:results?|items?|rows?|entries|records?|matches|total)\b/i,
  /(?<!第\s*)\b\d+\s*(?:件|個|个|項目?|项目?|条|筆|笔|行|개|건|행)(?=$|[^\p{L}]|[の中をがはも]|で(?:す|した)(?=$|[^\p{L}])|[의이가을를은는도](?![가-힣])|입니다|이(?:에요|었)|예요|였|记录|記錄|記録|结果|結果)/u,
];

function isBareNumber(anchor: TraceTargetDescriptor): boolean {
  const label = anchor.name ?? anchor.text;
  return label !== undefined && /^\d+$/.test(label) && anchor.testId === undefined && (anchor.name === undefined || anchor.text === undefined || anchor.name === anchor.text);
}

function isVolatileAnchor(anchor: TraceTargetDescriptor, countIsData: (anchor: TraceTargetDescriptor) => boolean): boolean {
  if (isTextVolatile(anchor)) return true;
  return anchorTexts(anchor).some((value) => COUNT_TEXT.some((pattern) => pattern.test(value))) && countIsData(anchor);
}

function isTextVolatile(anchor: TraceTargetDescriptor): boolean {
  return (
    isBareNumber(anchor) ||
    descriptorTiers(anchor).some((tier) => tier.kind === 'shape') ||
    anchorTexts(anchor).some((value) => hasSymbolSecret(value) || VOLATILE_TEXT.some((pattern) => pattern.test(value)))
  );
}

function anchorTexts(anchor: TraceTargetDescriptor): string[] {
  return [anchor.text, anchor.name, anchor.value].filter((value): value is string => value !== undefined);
}

function countShape(anchor: TraceTargetDescriptor): string {
  return anchorKey({ ...anchor, ...digitless('name', anchor.name), ...digitless('text', anchor.text), ...digitless('value', anchor.value) });
}

function digitless(field: 'name' | 'text' | 'value', value: string | undefined): Partial<TraceTargetDescriptor> {
  return value === undefined ? {} : { [field]: value.replace(/\d+/g, '#') };
}

function isAlert(anchor: TraceTargetDescriptor): boolean {
  return anchor.role !== undefined && ALERT_ROLES.has(anchor.role);
}

const VOLATILE_SPANS: readonly RegExp[] = VOLATILE_TEXT.map((pattern) => new RegExp(pattern.source, `${pattern.flags}g`));

function alertShape(anchor: TraceTargetDescriptor): TraceTargetDescriptor {
  const mask = (text: string) => VOLATILE_SPANS.reduce((masked, span) => masked.replace(span, '#'), maskSymbolSecrets(text));
  return {
    ...anchor,
    ...(anchor.name === undefined ? {} : { name: mask(anchor.name) }),
    ...(anchor.text === undefined ? {} : { text: mask(anchor.text) }),
  };
}

export interface DeltaMismatch {
  readonly missing: readonly TraceTargetDescriptor[];
  readonly present: readonly TraceTargetDescriptor[];
  readonly unrecordedAlerts: readonly TraceTargetDescriptor[];
}

export function deltaMismatch(
  delta: RecordedDelta,
  nodes: ReadonlyMap<string, RedactedNode>,
  beforeNodes: ReadonlyMap<string, RedactedNode>,
): DeltaMismatch | undefined {
  const live = projectAnchors(nodes);
  const appeared = delta.endAnchors ?? [];
  const missing = appeared.filter((anchor) => !appearedIn(anchor, live));
  const present = (delta.goneAnchors ?? []).filter((anchor) => anchorIn(anchor, live));
  const before = projectAnchors(beforeNodes).filter((anchor) => isAlert(anchor.descriptor));
  const unrecordedAlerts = live
    .filter(
      (anchor) =>
        isAlert(anchor.descriptor) &&
        !before.some((earlier) => anchorIn(anchor.descriptor, [earlier])) &&
        !appeared.some((recorded) => appearedIn(recorded, [anchor])),
    )
    .map((anchor) => anchor.descriptor);
  return missing.length === 0 && present.length === 0 && unrecordedAlerts.length === 0 ? undefined : { missing, present, unrecordedAlerts };
}

export function deltaEvidenced(
  delta: RecordedDelta,
  baselineNodes: ReadonlyMap<string, RedactedNode> | undefined,
  inputTargets: readonly TraceTargetDescriptor[],
): boolean {
  if (baselineNodes === undefined) return true;
  const appeared = delta.endAnchors ?? [];
  const gone = delta.goneAnchors ?? [];
  const targets = new Set(inputTargets.map(identityKey));
  const changed = new Set(appeared.map(identityKey).filter((key) => gone.some((anchor) => identityKey(anchor) === key)));
  const echoes = (anchor: TraceTargetDescriptor) => changed.has(identityKey(anchor)) && targets.has(identityKey(anchor));
  const outcome = [...appeared, ...gone].some((anchor) => !echoes(anchor));
  const counted = (anchor: TraceTargetDescriptor) => !outcome || !echoes(anchor);
  const baseline = projectAnchors(baselineNodes);
  return (
    appeared.some((anchor) => counted(anchor) && !appearedIn(anchor, baseline)) ||
    gone.some((anchor) => counted(anchor) && anchorIn(anchor, baseline))
  );
}

function identityKey(descriptor: TraceTargetDescriptor): string {
  const { value: _value, states: _states, ...control } = descriptor;
  return anchorKey(control);
}

function anchorIn(anchor: TraceTargetDescriptor, nodes: readonly AnchorNode[]): boolean {
  return anchorOnTiers(anchor, nodes, (tier) => tier.kind !== 'shape');
}

function appearedIn(anchor: TraceTargetDescriptor, nodes: readonly AnchorNode[]): boolean {
  return anchorOnTiers(anchor, nodes, () => true);
}

function anchorOnTiers(
  anchor: TraceTargetDescriptor,
  nodes: readonly AnchorNode[],
  tried: (tier: DescriptorTier) => boolean,
): boolean {
  const states = statesKey(anchor.states);
  const shape = isAlert(anchor) ? alertShape : (descriptor: TraceTargetDescriptor) => descriptor;
  return descriptorTiers(anchor).some(
    (tier) =>
      tried(tier) &&
      nodes.some((node) => {
        const view = tierView(tier, node.descriptor);
        return (
          view !== undefined &&
          node.descriptor.value === anchor.value &&
          statesKey(node.descriptor.states) === states &&
          fieldsEqual(shape(tier.descriptor), shape(view), ANCHOR_FIELDS)
        );
      }),
  );
}

const projections = new WeakMap<ReadonlyMap<string, RedactedNode>, readonly AnchorNode[]>();

function projectAnchors(nodes: ReadonlyMap<string, RedactedNode>): readonly AnchorNode[] {
  const cached = projections.get(nodes);
  if (cached !== undefined) return cached;
  const anchors: AnchorNode[] = [];
  for (const node of nodes.values()) {
    const descriptor = anchorDescriptor(node);
    if (descriptor === undefined) continue;
    const key = anchorKey(isAlert(descriptor) ? alertShape(descriptor) : descriptor);
    anchors.push({ descriptor, key, leaf: node.children === undefined || node.children.length === 0 });
  }
  projections.set(nodes, anchors);
  return anchors;
}

function anchorDescriptor(node: RedactedNode): TraceTargetDescriptor | undefined {
  const described = describeTarget(node);
  if (described === undefined || descriptorTiers(described).length === 0) return undefined;
  const { selector: _selector, ...anchor } = described;
  const states: TraceAnchorState[] = TRACE_ANCHOR_STATES.filter((state) => node.states?.[state] === true);
  const value = node.value === undefined || node.states?.secure === true ? '' : collapseText(node.value);
  return {
    ...anchor,
    ...(value === '' ? {} : { value: bound(value, MAX_TRACE_DESCRIPTOR_CHARS) }),
    ...(states.length === 0 ? {} : { states }),
  };
}

function statesKey(states: readonly TraceAnchorState[] | undefined): string {
  return states === undefined ? '' : states.join(',');
}

function anchorKey(descriptor: TraceTargetDescriptor): string {
  const tiers = descriptorTiers(descriptor);
  const loosest = tiers[tiers.length - 1]?.descriptor ?? descriptor;
  return JSON.stringify([...ANCHOR_FIELDS.map((field) => loosest[field]), descriptor.value, statesKey(descriptor.states)]);
}
