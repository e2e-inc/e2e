import type { LocatorExpression, SemanticNode } from '../engine/surface.ts';
import { resolveExpression, type ResolveExpressionOptions } from '../engine/resolve.ts';
import { collapseText } from '../internal/text.ts';
import { filterExpression, roleQuery, testIdQuery, textQuery } from '../locator/expression.ts';
import type { Role } from '../types.ts';
import type { SeenScreen } from './find-again.ts';
import type { RedactedNode } from './observation.ts';

const MAX_READ_MATCHES = 50;
const MAX_TRIES = 10;
const MAX_CONTAINERS = 3;
const BOX_SLACK = 1;

const ROLES: ReadonlySet<string> = new Set(
  Object.keys({
    button: true, link: true, textbox: true, searchbox: true, combobox: true, listbox: true, option: true, checkbox: true,
    radio: true, radiogroup: true, switch: true, slider: true, spinbutton: true, progressbar: true, meter: true, image: true,
    heading: true, tab: true, tablist: true, tabpanel: true, menu: true, menubar: true, menuitem: true, menuitemcheckbox: true,
    menuitemradio: true, toolbar: true, tooltip: true, tree: true, treeitem: true, list: true, listitem: true, table: true,
    grid: true, row: true, rowgroup: true, rowheader: true, cell: true, gridcell: true, columnheader: true, separator: true,
    group: true, article: true, figure: true, form: true, status: true, alert: true, dialog: true, alertdialog: true, main: true,
    navigation: true, banner: true, contentinfo: true, complementary: true, region: true,
  } satisfies Record<Role, true>),
);

export interface LineQuery {
  readonly role?: string | undefined;
  readonly name?: string | undefined;
  readonly text?: string | undefined;
  readonly label?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly testId?: string | undefined;
}

export type Spell = (text: string) => string;

export interface LocatorCode {
  readonly expression: LocatorExpression;
  readonly code: string;
}

export type FoundLocator = (LocatorCode & { readonly comment?: string; readonly positional?: true }) | { readonly reason: string };

export function queryCode(query: LineQuery, options: { readonly exact?: boolean; readonly spell?: Spell } = {}): LocatorCode {
  const { exact = true, spell = JSON.stringify } = options;
  const { role, name, text, label, placeholder, testId } = query;
  const loose = exact ? '' : ', { exact: false }';
  if (role !== undefined) {
    return {
      expression: roleQuery(role as Role, name === undefined ? undefined : { name, exact }, undefined),
      code: `screen.getByRole(${spell(role)}${name === undefined ? '' : `, ${spell(name)}${loose}`})`,
    };
  }
  if (testId !== undefined) return { expression: testIdQuery(testId, undefined, undefined), code: `screen.getByTestId(${spell(testId)})` };
  if (text !== undefined) return { expression: textQuery('text', text, { exact }, undefined), code: `screen.getByText(${spell(text)}${loose})` };
  if (label !== undefined) return { expression: textQuery('label', label, { exact }, undefined), code: `screen.getByLabel(${spell(label)}${loose})` };
  return { expression: textQuery('placeholder', placeholder ?? '', { exact }, undefined), code: `screen.getByPlaceholder(${spell(placeholder ?? '')}${loose})` };
}

export interface SeenTarget {
  readonly node: RedactedNode;
  readonly ancestors: readonly RedactedNode[];
  readonly root: RedactedNode;
}

export function seenTarget(id: string, { nodes, parents }: SeenScreen): SeenTarget | undefined {
  const node = nodes.get(id);
  if (node === undefined) return undefined;
  const ancestors: RedactedNode[] = [];
  for (let parent = parents.get(id); parent !== undefined; parent = parents.get(parent)) {
    const ancestor = nodes.get(parent);
    if (ancestor === undefined || depthOf(ancestor) !== depthOf(node)) break;
    ancestors.push(ancestor);
  }
  return { node, ancestors, root: ancestors.at(-1) ?? node };
}

function depthOf(node: SemanticNode): number {
  return node.framePath?.length ?? 0;
}

interface Probe {
  readonly count: number;
  readonly index: number;
  readonly certain: boolean;
  readonly matches: readonly SemanticNode[];
}

type Prober = (expression: LocatorExpression, target: SeenTarget, within: RedactedNode) => Promise<Probe>;

export type ResolveLive = (expression: LocatorExpression) => Promise<readonly SemanticNode[]>;

const NAMED_BY_CONTENT: ReadonlySet<string> = new Set(['alert', 'listitem', 'status']);

export function isNamedByContent(query: LineQuery): boolean {
  return query.name !== undefined && query.role !== undefined && NAMED_BY_CONTENT.has(query.role);
}

function namesByContent(expression: LocatorExpression): boolean {
  if (expression.kind === 'filter') return namesByContent(expression.source);
  if (expression.kind !== 'query') return false;
  const { query, scope } = expression;
  return (query.kind === 'role' && query.name !== undefined && query.value.kind === 'string' && NAMED_BY_CONTENT.has(query.value.value)) || (scope !== undefined && namesByContent(scope));
}

export function seenProber(dom: boolean): Prober {
  const options: ResolveExpressionOptions = dom ? { textQuery: 'text', labels: () => undefined } : {};
  return (expression, { node, root }) => {
    if (dom && namesByContent(expression)) return Promise.resolve({ count: 0, index: -1, certain: false, matches: [] });
    const matches = resolveExpression(expression, [root], options);
    const index = matches.findIndex(({ ref }) => ref.id === node.ref.id);
    return Promise.resolve({ count: matches.length, index, certain: true, matches });
  };
}

export function liveProber(resolveLive: ResolveLive, redact: (text: string) => string): Prober {
  return async (expression, { node: target }, within) => {
    const nodes = await resolveTarget(resolveLive, expression, target);
    const matches = nodes.slice(0, MAX_READ_MATCHES);
    const count = nodes.length;
    if (matches.length === count) {
      const text = cleanText(target.text);
      const withText = text !== undefined && text !== cleanText(target.name);
      const self = identityOf(target, withText);
      const alike = matches.flatMap((match, index) => (identityOf(match, withText, redact) === self ? [index] : []));
      const twins = twinsOf(within, target, withText);
      if (alike.length === twins.length) {
        const turn = twins.indexOf(target);
        if (twins.length === 1 || movedTogether(twins, alike.map((index) => matches[index]!))) return { count, index: alike[turn]!, certain: true, matches };
        const still = alike.filter((index) => centeredIn(matches[index]!, target));
        if (still.length === 1 && stayedPut(twins, alike.map((index) => matches[index]!))) return { count, index: still[0]!, certain: true, matches };
      }
    }
    const boxed = matches.flatMap((match, index) => (centeredIn(match, target) ? [index] : []));
    return { count, index: boxed.length === 1 ? boxed[0]! : -1, certain: false, matches };
  };
}

async function resolveTarget(resolveLive: ResolveLive, source: LocatorExpression, { ref, framePath }: RedactedNode): Promise<readonly SemanticNode[]> {
  if (framePath === undefined || framePath.length === 0) return resolveLive(source);
  const nodes = await resolveLive({ kind: 'custom', type: 'observedTarget', value: [ref.id, ...framePath], source });
  return nodes.every((node) => node.framePath?.length === framePath.length && node.framePath.every((part, i) => part === framePath[i])) ? nodes : [];
}

export interface LocatorSearch {
  readonly probe: Prober;
  readonly redact: (text: string) => string;
  readonly queries?: readonly LineQuery[] | undefined;
  readonly spell?: Spell | undefined;
  readonly avoid?: ((text: string) => boolean) | undefined;
  readonly textOnly?: boolean | undefined;
}

export async function findFrameLocator(target: SeenTarget, search: LocatorSearch, resolveLive: ResolveLive): Promise<FoundLocator> {
  const { framePath = [] } = target.node;
  if (framePath.some((selector) => selector.includes('<secret:') || search.redact(selector) !== selector)) return { reason: 'a frame selector contains a secret' };
  if (framePath.some((selector) => selector === '' || selector.includes(' >>> '))) return { reason: 'the frame path cannot be replayed in the light DOM' };
  const found = await findLocator(target, search);
  if ('reason' in found) return found;
  if ((await resolveTarget(resolveLive, found.expression, target.node)).length !== 1) return { reason: 'the frame path or locator changed while checking the target' };
  const root = 'screen' + framePath.map((selector) => `.frameLocator(${(search.spell ?? JSON.stringify)(`css:light=${selector}`)})`).join('');
  const position = framePath.some((selector) => /:nth-child\(\d+\)$/.test(selector)) ? 'frame selected by position' : undefined;
  const comment = [position, found.comment].filter(Boolean).join('; ');
  return { ...found, code: found.code.replace(/^screen/, () => root), ...(comment === '' ? {} : { comment }) };
}

export async function findLocator(target: SeenTarget, search: LocatorSearch): Promise<FoundLocator> {
  const { node } = target;
  const { redact, spell, avoid = () => false } = search;
  const query = (each: LineQuery): LocatorCode => queryCode(each, spell === undefined ? {} : { spell });
  let avoided = false;
  const usable = (...texts: readonly (string | undefined)[]): boolean => {
    const refused = texts.some((text) => text !== undefined && avoid(text));
    avoided ||= refused;
    return !refused;
  };
  let tries = MAX_TRIES;
  const attempt = async (expression: LocatorExpression, within: RedactedNode = target.root): Promise<Probe | undefined> => {
    if (tries <= 0) return undefined;
    tries -= 1;
    return search.probe(expression, target, within);
  };
  let twins: { readonly located: LocatorCode; readonly probe: Probe } | undefined;
  let match: SemanticNode | undefined;
  let matchCertain = false;
  const queries = (search.queries ?? nodeQueries(node)).filter((each) => usable(each.name, each.text, each.label, each.placeholder, each.testId));
  for (const each of queries) {
    const located = query(each);
    const probe = await attempt(located.expression);
    if (probe === undefined) break;
    if (probe.count === 1 && probe.index === 0) return located;
    if (probe.index < 0) continue;
    if (match === undefined || (probe.certain && !matchCertain)) {
      match = probe.matches[probe.index];
      matchCertain = probe.certain;
    }
    if (probe.count > 1 && (twins === undefined || (probe.certain && !twins.probe.certain))) twins = { located, probe };
  }
  let byRole: { readonly located: LocatorCode; readonly probe: Probe } | undefined;
  if (match === undefined && isRole(node.role)) {
    const located = query({ role: node.role });
    const probe = await attempt(located.expression);
    if (probe !== undefined && probe.index >= 0) {
      match = probe.matches[probe.index];
      matchCertain = probe.certain;
      byRole = { located, probe };
    }
  }
  const testId = !matchCertain || match?.testId === undefined ? undefined : cleanText(redact(match.testId));
  if (testId !== undefined && usable(testId)) {
    const located = query({ testId });
    const probe = await attempt(located.expression);
    if (probe !== undefined && probe.count === 1 && probe.matches[0]?.testId === match?.testId) return located;
  }
  if (queries.length === 0 && byRole !== undefined) {
    if (byRole.probe.count === 1 && byRole.probe.index === 0 && !avoided) {
      const where = depthOf(node) === 0 ? 'on the screen' : 'in this frame';
      return { ...byRole.located, comment: `the only ${node.role ?? 'node'} ${where}, found by its role alone; a name or test id holds up better` };
    }
    twins = byRole;
  }
  if (twins === undefined) {
    if (avoided) return { reason: NAMED_BY_FRESH_VALUE };
    if (tries <= 0) return { reason: `no locator found it alone within ${String(MAX_TRIES)} tries; try locate` };
    return {
      reason:
        queries.length === 0 && testId === undefined
          ? 'the node has no name, text, placeholder, or test id to find it by'
          : 'no locator from its role and name, label, placeholder, text, or test id finds it on the live screen; try locate',
    };
  }
  const visible = visibleOnly(twins.located);
  if (visible !== undefined) {
    const probe = await attempt(visible.expression);
    if (probe !== undefined && probe.count === 1 && probe.index === 0) return visible;
  }
  for (const scope of containerScopes(target, query, spell ?? JSON.stringify, search.textOnly === true)) {
    if (!usable(...scope.texts)) continue;
    const expression = scopedUnder(twins.located.expression, scope.located.expression);
    if (expression === undefined) break;
    const probe = await attempt(expression, scope.within);
    if (probe === undefined) break;
    if (probe.count === 1 && probe.index === 0) return { expression, code: `${scope.located.code}${twins.located.code.replace(/^screen/, '')}` };
  }
  if (avoided) return { reason: NAMED_BY_FRESH_VALUE };
  const { count, index, certain } = twins.probe;
  if (!certain) return { reason: `it shares ${twins.located.code} with ${String(count - 1)} other nodes, and nothing on the screen tells it apart for certain` };
  return {
    expression: { kind: 'index', source: twins.located.expression, index },
    code: `${twins.located.code}${index === 0 ? '.first()' : `.nth(${String(index)})`}`,
    comment: `${String(index + 1)} of ${String(count)} matches, by position; a unique name or test id holds up better`,
    positional: true,
  };
}

const NAMED_BY_FRESH_VALUE = 'only a value made fresh for this run tells the node apart';

export function isRole(role: string | undefined): role is Role {
  return role !== undefined && ROLES.has(role);
}

export function nodeQueries(node: Pick<SemanticNode, 'role' | 'name' | 'text' | 'attributes'>): readonly LineQuery[] {
  const queries: LineQuery[] = [];
  const name = cleanText(node.name);
  if (name !== undefined && isRole(node.role)) queries.push({ role: node.role, name });
  if (name !== undefined) queries.push({ label: name });
  const placeholder = cleanText(node.attributes?.['placeholder']);
  if (placeholder !== undefined) queries.push({ placeholder });
  for (const text of new Set([cleanText(node.text), name])) {
    if (text !== undefined) queries.push({ text });
  }
  return queries;
}

interface ContainerScope {
  readonly located: LocatorCode;
  readonly within: RedactedNode;
  readonly texts: readonly string[];
}

function containerScopes(target: SeenTarget, query: (query: LineQuery) => LocatorCode, spell: Spell, textOnly: boolean): readonly ContainerScope[] {
  const scopes: ContainerScope[] = [];
  let containers = 0;
  for (const within of target.ancestors) {
    const { role } = within;
    if (!isRole(role)) continue;
    if (containers >= MAX_CONTAINERS) break;
    containers += 1;
    const name = cleanText(within.name);
    if (name !== undefined) scopes.push({ located: query({ role, name }), within, texts: [name] });
    const text = firstText(within, target.node.ref.id, textOnly) ?? cleanText(within.text);
    if (text !== undefined && text !== name) {
      const base = query({ role });
      scopes.push({
        located: { expression: filterExpression(base.expression, { hasText: text }), code: `${base.code}.filter({ hasText: ${spell(text)} })` },
        within,
        texts: [text],
      });
    }
  }
  return scopes;
}

function firstText(node: RedactedNode, skip: string, textOnly: boolean): string | undefined {
  for (const child of node.children ?? []) {
    if (child.ref.id === skip) continue;
    if ((child.children?.length ?? 0) === 0) {
      const own = cleanText(child.text) ?? (textOnly ? undefined : cleanText(child.name));
      if (own !== undefined) return own;
      continue;
    }
    const deeper = firstText(child, skip, textOnly);
    if (deeper !== undefined) return deeper;
  }
  return undefined;
}

function visibleOnly({ expression, code }: LocatorCode): LocatorCode | undefined {
  if (expression.kind !== 'query' || expression.scope !== undefined || code.includes('{')) return undefined;
  return { expression: { ...expression, query: { ...expression.query, visible: true } }, code: `${code.slice(0, -1)}, { visible: true })` };
}

function scopedUnder(child: LocatorExpression, scope: LocatorExpression): LocatorExpression | undefined {
  return child.kind === 'query' && child.scope === undefined ? { ...child, scope } : undefined;
}

function centeredIn(match: SemanticNode, target: SemanticNode): boolean {
  const box = target.rect;
  const found = match.rect;
  if (box === undefined || found === undefined) return false;
  const x = found.x + found.width / 2;
  const y = found.y + found.height / 2;
  return x >= box.x - BOX_SLACK && x <= box.x + box.width + BOX_SLACK && y >= box.y - BOX_SLACK && y <= box.y + box.height + BOX_SLACK;
}

function identityOf(node: SemanticNode, withText: boolean, redact: (text: string) => string = (text) => text): string {
  const field = (value: string | undefined) => cleanText(value === undefined ? undefined : redact(value)) ?? '';
  return [node.role ?? '', field(node.name), withText ? field(node.text) : '', field(node.attributes?.['placeholder'])].join('\u0000');
}

function twinsOf(root: RedactedNode, target: RedactedNode, withText: boolean): readonly RedactedNode[] {
  const self = identityOf(target, withText);
  const frame = JSON.stringify(target.framePath ?? []);
  const twins: RedactedNode[] = [];
  const walk = (node: RedactedNode): void => {
    if (identityOf(node, withText) === self && JSON.stringify(node.framePath ?? []) === frame) twins.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return twins;
}

function movedTogether(observed: readonly SemanticNode[], live: readonly SemanticNode[]): boolean {
  let shift: { readonly x: number; readonly y: number } | undefined;
  return observed.every((twin, index) => {
    const was = twin.rect;
    const now = live[index]?.rect;
    if (was === undefined || now === undefined) return false;
    const moved = { x: now.x - was.x, y: now.y - was.y };
    shift ??= moved;
    return Math.abs(moved.x - shift.x) <= BOX_SLACK && Math.abs(moved.y - shift.y) <= BOX_SLACK;
  });
}

function stayedPut(observed: readonly SemanticNode[], live: readonly SemanticNode[]): boolean {
  const taken = new Set<string>();
  return live.every((match) => {
    const boxes = observed.filter((twin) => centeredIn(match, twin));
    const box = boxes[0];
    if (boxes.length !== 1 || box === undefined || taken.has(box.ref.id)) return false;
    taken.add(box.ref.id);
    return true;
  });
}

export function cleanText(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const collapsed = collapseText(text);
  return collapsed === '' ? undefined : collapsed;
}
