import { OBSERVED_NAME_LIMIT, OBSERVED_TEXT_LIMIT } from '../engine/contract.ts';
import type { LocatorExpression, SemanticNode } from '../engine/surface.ts';
import { resolveExpression, type ResolveExpressionOptions } from '../engine/resolve.ts';
import { collapseText } from '../internal/text.ts';
import { filterExpression, roleQuery, testIdQuery, textQuery } from '../locator/expression.ts';
import type { Role } from '../types.ts';
import type { SeenScreen } from './find-again.ts';
import { countsRows } from './numbered-row.ts';
import type { RedactedNode } from './observation.ts';

const MAX_READ_MATCHES = 50;
const MAX_TRIES = 30;
const MAX_CONTAINERS = 3;
const MAX_WHOLE_TEXT_CHARS = 240;
const BOX_SLACK = 1;
const MINTED = /\d{4,}|:r[0-9a-z]+:|[0-9a-f]{8}-[0-9a-f]{4}/iu;

export function isMinted(id: string): boolean {
  return MINTED.test(id);
}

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
  readonly partial?: true;
}

export type Spell = (text: string) => string;

export interface LocatorCode {
  readonly expression: LocatorExpression;
  readonly code: string;
}

export type FoundLocator = (LocatorCode & { readonly comment?: string }) | { readonly reason: string };

export function queryCode(query: LineQuery, spell: Spell = JSON.stringify): LocatorCode {
  const { role, name, text, label, placeholder, testId } = query;
  const exact = query.partial !== true;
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

function readsOnlyLive(expression: LocatorExpression, dom: boolean): boolean {
  if (expression.kind === 'filter') return dom || readsOnlyLive(expression.source, dom);
  if (expression.kind !== 'query') return false;
  const { query, scope } = expression;
  const pattern = query.kind === 'role' ? query.name : query.value;
  if (pattern?.kind === 'string' && !pattern.exact) return true;
  const byContent = query.kind === 'text' || (query.kind === 'role' && query.name !== undefined && query.value.kind === 'string' && NAMED_BY_CONTENT.has(query.value.value));
  return (dom && byContent) || (scope !== undefined && readsOnlyLive(scope, dom));
}

export function seenProber(dom: boolean): Prober {
  const options: ResolveExpressionOptions = dom ? { textQuery: 'text', labels: () => undefined } : {};
  return (expression, { node, root }) => {
    if (readsOnlyLive(expression, dom)) return Promise.resolve({ count: 0, index: -1, certain: false, matches: [] });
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

export function wholeTextReader(resolveLive: ResolveLive, redact: (text: string) => string): (target: SeenTarget, text: string) => Promise<string | undefined> {
  return async ({ node }, text) => {
    const nodes = await resolveTarget(resolveLive, queryCode({ text, partial: true }).expression, node);
    const [match, twin] = nodes.filter((each) => centeredIn(each, node));
    const whole = twin === undefined && match?.text !== undefined ? cleanText(redact(match.text)) : undefined;
    return whole === undefined || whole === text || whole.length > MAX_WHOLE_TEXT_CHARS ? undefined : whole;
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
  readonly tries?: number | undefined;
  readonly positional?: boolean | undefined;
  readonly onlyQueries?: boolean | undefined;
  readonly ownRow?: 'prefer' | 'require' | undefined;
  readonly wholeText?: ((target: SeenTarget, text: string) => Promise<string | undefined>) | undefined;
}

export async function findFrameLocator(target: SeenTarget, search: LocatorSearch, resolveLive: ResolveLive): Promise<FoundLocator> {
  const { framePath = [] } = target.node;
  if (framePath.some((selector) => selector.includes('<secret:') || search.redact(selector) !== selector)) return { reason: 'a frame selector contains a secret' };
  if (framePath.some((selector) => selector === '' || selector.includes(' >>> '))) return { reason: 'the frame path cannot be replayed in the light DOM' };
  if (search.positional !== true && framePath.some((selector) => selector.includes(':nth-child('))) return { reason: 'only its position tells its frame apart; give the iframe a title, a name, or an id' };
  if (search.positional !== true && framePath.some(isMinted)) return { reason: 'only a generated name tells its frame apart' };
  const found = await findLocator(target, search);
  if ('reason' in found) return found;
  if ((await resolveTarget(resolveLive, found.expression, target.node)).length !== 1) return { reason: 'the frame path or locator changed while checking the target' };
  const root = 'screen' + framePath.map((selector) => `.frameLocator(${(search.spell ?? JSON.stringify)(`css:light=${selector}`)})`).join('');
  const position = framePath.some((selector) => /:nth-child\(\d+\)$/.test(selector)) ? 'frame selected by position' : undefined;
  const comment = [position, found.comment].filter(Boolean).join('; ');
  return { ...found, code: found.code.replace(/^screen/, () => root), ...(comment === '' ? {} : { comment }) };
}

export async function findLocator(target: SeenTarget, search: LocatorSearch): Promise<FoundLocator> {
  const found = await findOnScreen(target, search);
  if (search.ownRow === undefined || 'reason' in found) return found;
  const { avoid = () => false, spell = JSON.stringify, textOnly = false } = search;
  const row = ownRow(target, { usable: (text) => !avoid(text), spell, textOnly });
  if (row === undefined || row.scopes.length === 0) return found;
  for (const scope of row.scopes) {
    const inRow = scopedIn(scope, found);
    if (inRow === undefined) return found;
    if (isAlone(await search.probe(inRow.expression, target, row.within))) return inRow;
  }
  return search.ownRow === 'prefer' ? found : { reason: 'the screen the agent saw does not show whether its row finds it' };
}

async function findOnScreen(target: SeenTarget, search: LocatorSearch): Promise<FoundLocator> {
  const { node } = target;
  const { redact, spell = JSON.stringify, avoid = () => false, tries: most = MAX_TRIES, positional = false } = search;
  let avoided = false;
  const usable = (...texts: readonly (string | undefined)[]): boolean => {
    const refused = texts.some((text) => text !== undefined && avoid(text));
    avoided ||= refused;
    return !refused;
  };
  let tries = most;
  const attempt = async (expression: LocatorExpression, within: RedactedNode = target.root): Promise<Probe | undefined> => {
    if (tries <= 0) return undefined;
    tries -= 1;
    return search.probe(expression, target, within);
  };
  let twins: { readonly located: LocatorCode; readonly probe: Probe } | undefined;
  let match: SemanticNode | undefined;
  let matchCertain = false;
  const queries = (search.queries ?? nodeQueries(node)).filter((each) => usable(each.name, each.text, each.label, each.placeholder, each.testId));
  const pending = [...queries];
  for (let each = pending.shift(); each !== undefined; each = pending.shift()) {
    const located = queryCode(each, spell);
    const probe = await attempt(located.expression);
    if (probe === undefined) break;
    if (isAlone(probe)) return located;
    if (probe.count === 0 && each.text !== undefined && each.partial !== true) {
      const whole = await search.wholeText?.(target, each.text);
      if (whole !== undefined && usable(whole)) pending.unshift({ text: whole });
    }
    if (probe.index < 0) continue;
    if (match === undefined || (probe.certain && !matchCertain)) {
      match = probe.matches[probe.index];
      matchCertain = probe.certain;
    }
    if (probe.count > 1 && (twins === undefined || (probe.certain && !twins.probe.certain))) twins = { located, probe };
  }
  let byRole: { readonly located: LocatorCode; readonly probe: Probe } | undefined;
  let testId: string | undefined;
  if (search.onlyQueries !== true) {
    if (match === undefined && isRole(node.role)) {
      const located = queryCode({ role: node.role }, spell);
      const probe = await attempt(located.expression);
      if (probe !== undefined && probe.index >= 0) {
        match = probe.matches[probe.index];
        matchCertain = probe.certain;
        byRole = { located, probe };
      }
    }
    testId = !matchCertain || match?.testId === undefined ? undefined : cleanText(redact(match.testId));
    if (testId !== undefined && (positional || !isMinted(testId)) && usable(testId)) {
      const located = queryCode({ testId }, spell);
      const probe = await attempt(located.expression);
      if (probe !== undefined && probe.count === 1 && probe.matches[0]?.testId === match?.testId) return located;
    }
  }
  if (queries.length === 0 && byRole !== undefined) {
    if (isAlone(byRole.probe) && !avoided) {
      const where = depthOf(node) === 0 ? 'on the screen' : 'in this frame';
      return { ...byRole.located, comment: `the only ${node.role ?? 'node'} ${where}, found by its role alone; a name or test id holds up better` };
    }
    twins = byRole;
  }
  if (twins === undefined) {
    if (avoided) return { reason: NAMED_BY_FRESH_VALUE };
    if (tries <= 0) return { reason: `no locator found it alone within ${String(most)} tries; try locate` };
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
    if (probe !== undefined && isAlone(probe)) return visible;
  }
  const { located: control } = twins;
  const inRow = await findInRow(target, control, { attempt, usable, spell, textOnly: search.textOnly === true });
  if (inRow !== undefined) return inRow;
  if (avoided) return { reason: NAMED_BY_FRESH_VALUE };
  const { count, index, certain } = twins.probe;
  if (!certain) return { reason: `it shares ${control.code} with ${String(count - 1)} other nodes, and nothing on the screen tells it apart for certain` };
  if (!positional) return { reason: `${String(count)} nodes match ${control.code}, and only its position tells it apart` };
  return {
    expression: { kind: 'index', source: control.expression, index },
    code: `${control.code}${index === 0 ? '.first()' : `.nth(${String(index)})`}`,
    comment: `${String(index + 1)} of ${String(count)} matches, by position; a unique name or test id holds up better`,
  };
}

interface RowSearch extends RowNaming {
  readonly attempt: (expression: LocatorExpression, within: RedactedNode) => Promise<Probe | undefined>;
}

interface RowNaming {
  readonly usable: (text: string) => boolean;
  readonly spell: Spell;
  readonly textOnly: boolean;
}

async function findInRow(target: SeenTarget, control: LocatorCode, { attempt, usable, spell, textOnly }: RowSearch): Promise<LocatorCode | undefined> {
  const { node } = target;
  const inRow = async (row: LocatorCode, within: RedactedNode): Promise<{ readonly found?: LocatorCode; readonly matches: number }> => {
    const scoped = scopedIn(row, control);
    const probe = scoped === undefined ? undefined : await attempt(scoped.expression, within);
    if (scoped === undefined || probe === undefined) return { matches: 0 };
    return isAlone(probe) ? { found: scoped, matches: 1 } : { matches: probe.count };
  };
  let containers = 0;
  for (const within of target.ancestors) {
    const { role } = within;
    if (!isRole(role)) continue;
    if (containers >= MAX_CONTAINERS || twinsOf(within, node, false).length > 1) break;
    containers += 1;
    const name = readsWhole(within.name, OBSERVED_NAME_LIMIT);
    if (name !== undefined && !countsRows(name) && usable(name)) {
      const { found } = await inRow(queryCode({ role, name }, spell), within);
      if (found !== undefined) return found;
    }
    const row = queryCode({ role }, spell);
    let titled: LocatorCode | undefined;
    for (const label of labelsIn(within, node.ref.id, textOnly)) {
      if (!usable(label)) continue;
      const scope = holding(titled ?? row, label, spell);
      const { found, matches } = await inRow(scope, within);
      if (found !== undefined) return found;
      if (matches > 0) titled ??= scope;
    }
    for (const whole of new Set([readsWhole(within.text, OBSERVED_TEXT_LIMIT), name])) {
      if (whole === undefined || countsRows(whole) || !usable(whole)) continue;
      const { found } = await inRow(queryCode({ text: whole }, spell), within);
      if (found !== undefined) return found;
    }
    const { testId } = within;
    if (testId !== undefined && !isMinted(testId) && usable(testId)) {
      const { found } = await inRow(queryCode({ testId }, spell), within);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

const ROW_ROLES: ReadonlySet<string> = new Set(['listitem', 'row']);
const ROW_CONTROLS: ReadonlySet<string> = new Set(['button', 'checkbox', 'combobox', 'radio', 'searchbox', 'spinbutton', 'switch', 'textbox']);
const DIALOGS: ReadonlySet<string> = new Set(['alert', 'alertdialog', 'dialog']);

function ownRow(target: SeenTarget, { usable, spell, textOnly }: RowNaming): { readonly within: RedactedNode; readonly scopes: readonly LocatorCode[] } | undefined {
  const { node } = target;
  const within = target.ancestors.find(({ role = '' }) => ROW_ROLES.has(role) || DIALOGS.has(role));
  if (within === undefined || !isRole(within.role) || !ROW_ROLES.has(within.role)) return undefined;
  const title = titleOf(within, textOnly);
  const name = readsWhole(within.name, OBSERVED_NAME_LIMIT);
  const whole = [...new Set([name, readsWhole(within.text, OBSERVED_TEXT_LIMIT)])].filter((text) => text !== undefined);
  const tells = (label: string): boolean => !countsRows(label) && !isMinted(label) && /\p{L}/u.test(label) && !tellsRow(node, label) && usable(label);
  const byTestId = within.testId !== undefined && tells(within.testId) ? [queryCode({ testId: within.testId }, spell)] : [];
  const row = (query: LineQuery): LocatorCode => queryCode({ role: within.role, ...query }, spell);
  if (title !== undefined && name !== title && (name === undefined || name.includes(title))) {
    if (tellsRow(node, title)) return undefined;
    return { within, scopes: [...(tells(title) ? [holding(row({}), title, spell)] : []), ...byTestId] };
  }
  const byName = name !== undefined && tells(name) ? [row({ name })] : [];
  return { within, scopes: [...byName, ...whole.filter(tells).map((text) => queryCode({ text }, spell)), ...byTestId] };
}

function titleOf(row: RedactedNode, textOnly: boolean): string | undefined {
  const texts: string[] = [];
  const visit = (node: RedactedNode): string | undefined => {
    if (node.states?.hidden === true || ROW_CONTROLS.has(node.role ?? '')) return undefined;
    const own = cleanText(node.text) ?? (textOnly ? undefined : cleanText(node.name));
    if (own !== undefined && own.length < OBSERVED_NAME_LIMIT && !countsRows(own)) {
      if (node.role === 'heading') return own;
      texts.push(own);
    }
    return firstOf(node.children ?? [], visit);
  };
  return firstOf(row.children ?? [], visit) ?? texts[0];
}

function firstOf<T, R>(items: readonly T[], read: (item: T) => R | undefined): R | undefined {
  for (const item of items) {
    const found = read(item);
    if (found !== undefined) return found;
  }
  return undefined;
}

function tellsRow(node: RedactedNode, label: string): boolean {
  const words = (text: string | undefined): string => ` ${(text ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word !== '').join(' ')} `;
  const said = words(label);
  const texts = (each: RedactedNode): readonly string[] => [each.name, each.text, each.testId].map(words).concat((each.children ?? []).flatMap(texts));
  return texts(node).some((text) => text.includes(said));
}

function scopedIn(row: LocatorCode, control: LocatorCode): LocatorCode | undefined {
  const expression = scopedUnder(control.expression, row.expression);
  return expression === undefined ? undefined : { expression, code: `${row.code}${control.code.replace(/^screen/, '')}` };
}

function isAlone({ count, index }: Probe): boolean {
  return count === 1 && index === 0;
}

const NAMED_BY_FRESH_VALUE = 'only a value made fresh for this run tells the node apart';

export function isRole(role: string | undefined): role is Role {
  return role !== undefined && ROLES.has(role);
}

export function nodeQueries(node: Pick<SemanticNode, 'role' | 'name' | 'text' | 'attributes'>): readonly LineQuery[] {
  const queries: LineQuery[] = [];
  const name = cleanText(node.name);
  const cutName = (node.name?.length ?? 0) >= OBSERVED_NAME_LIMIT;
  const cut = (partial: boolean): Pick<LineQuery, 'partial'> => (partial ? { partial: true } : {});
  if (name !== undefined && isRole(node.role)) queries.push({ role: node.role, name, ...cut(cutName) });
  if (name !== undefined) queries.push({ label: name, ...cut(cutName) });
  const placeholder = cleanText(node.attributes?.['placeholder']);
  if (placeholder !== undefined) queries.push({ placeholder });
  const text = cleanText(node.text);
  if (text !== undefined) queries.push({ text, ...cut((node.text?.length ?? 0) >= OBSERVED_TEXT_LIMIT) });
  if (name !== undefined && name !== text) queries.push({ text: name, ...cut(cutName) });
  return queries;
}

function readsWhole(text: string | undefined, limit: number): string | undefined {
  return (text?.length ?? 0) >= limit ? undefined : cleanText(text);
}

function holding(row: LocatorCode, text: string, spell: Spell): LocatorCode {
  const label = queryCode({ text }, spell);
  return { expression: filterExpression(row.expression, { has: label.expression }), code: `${row.code}.filter({ has: ${label.code} })` };
}

function labelsIn(row: RedactedNode, skip: string, textOnly: boolean): readonly string[] {
  const titles: string[] = [];
  const texts: string[] = [];
  const controls: string[] = [];
  const byRole = new Map<string | undefined, string[]>([['button', controls], ['heading', titles]]);
  const visit = (node: RedactedNode, inside: string[]): void => {
    if (node.ref.id === skip || node.states?.hidden === true) return;
    const into = byRole.get(node.role) ?? inside;
    const own = cleanText(node.text) ?? (textOnly ? undefined : cleanText(node.name));
    if (own !== undefined && own.length < OBSERVED_NAME_LIMIT && !countsRows(own)) into.push(own);
    for (const child of node.children ?? []) visit(child, into);
  };
  for (const child of row.children ?? []) visit(child, texts);
  return [...new Set([...titles, ...texts, ...controls])];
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
