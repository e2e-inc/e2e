import type { ReplayCheck } from '../cache/checks.ts';
import { isInViewport } from '../internal/geometry.ts';
import { normalizeText } from '../internal/text.ts';
import type { Compiled } from './compile-replay.ts';
import type { SeenScreen } from './find-again.ts';
import { cleanText, isMinted, isNamedByContent, isRole, nodeQueries, queryCode, seenTarget, type FoundLocator, type LineQuery, type SeenTarget, type Spell } from './locator-code.ts';
import type { RedactedNode, SemanticAgentObservation } from './observation.ts';

export type Locate = (target: SeenTarget, queries: readonly LineQuery[], onlyQueries?: boolean) => Promise<FoundLocator>;

export function provesPresence({ check, expected }: ReplayCheck): boolean {
  return check !== 'hidden' && !(check === 'count' && expected === '0');
}

export function checkMismatch(check: ReplayCheck, screen: SeenScreen): string | undefined {
  const matches = matchesOf(check, screen);
  if (check.node !== undefined && matches.length === 0) return 'names a node that is not on the current screen';
  if (matches.some((node) => node.states?.secure === true)) return 'names a secure field, which a recording cannot check';
  if (check.check === 'hidden') return matches.length === 0 ? undefined : 'does not hold: the node is still shown';
  if (check.check === 'count') return String(matches.length) === check.expected ? undefined : `does not hold: ${String(matches.length)} nodes match`;
  const [node, twin] = matches;
  if (node === undefined) return 'finds no node on the current screen';
  if (twin !== undefined) return `finds ${String(matches.length)} nodes; name one by its node id`;
  return holds(check, node) ? undefined : `does not hold on the current screen, where the node reads ${JSON.stringify(shown(node, check.check).slice(0, 80))}`;
}

export function heldAlready(check: ReplayCheck, before: SemanticAgentObservation, after: SeenScreen): boolean {
  const seen = (node: RedactedNode): boolean => check.check !== 'visible' || isInViewport(node.rect, before.viewport);
  if (check.node === undefined) return checkMismatch(check, before) === undefined && (!provesPresence(check) || matchesOf(check, before).some(seen));
  const id = check.node.replace(/^#/u, '');
  const node = after.nodes.get(id);
  if (node === undefined) return false;
  const told = cleanText(node.name) !== undefined || textOf(node) !== '';
  const stateOnly = check.check !== 'visible';
  return [...before.nodes.values()].some((was) => {
    if (was.states?.hidden === true) return false;
    const alike = was.role === node.role && (told || was.testId === node.testId) && cleanText(was.name) === cleanText(node.name) && (stateOnly || textOf(was) === textOf(node));
    const same = alike || (stateOnly && (was.ref.id === id || (was.testId !== undefined && was.testId === node.testId)));
    return same && seen(was) && holds(check, was);
  });
}

function holds({ check, expected = '' }: ReplayCheck, node: RedactedNode): boolean {
  switch (check) {
    case 'checked':
      return node.states?.checked === true;
    case 'unchecked':
      return node.states?.checked === false;
    case 'value':
      return node.value === expected;
    case 'exact':
      return normalizeText(shown(node, check)) === normalizeText(expected);
    case 'contains':
      return normalizeText(shown(node, check)).includes(normalizeText(expected));
    default:
      return true;
  }
}

function shown(node: RedactedNode, check: ReplayCheck['check']): string {
  if (check === 'value') return node.value ?? '';
  return textOf(node) || (node.name ?? '');
}

function textOf(node: RedactedNode): string {
  if (node.states?.hidden === true) return '';
  return cleanText(node.text) ?? (node.children ?? []).map(textOf).filter((text) => text !== '').join(' ');
}

function matchesOf(check: ReplayCheck, { nodes }: SeenScreen): readonly RedactedNode[] {
  const visible = [...nodes.values()].filter((node) => node.states?.hidden !== true);
  if (check.node !== undefined) return visible.filter(({ ref }) => ref.id === check.node?.replace(/^#/u, ''));
  const scoped = check.withinTestId === undefined ? visible : insideOf(check.withinTestId, { nodes }).filter((node) => node.states?.hidden !== true);
  return scoped.filter((node) => {
    if (check.testId !== undefined) return node.testId === check.testId;
    if (check.text !== undefined) return normalizeText(node.text ?? '') === normalizeText(check.text);
    return node.role === check.role && (check.name === undefined || normalizeText(node.name ?? '') === normalizeText(check.name));
  });
}

function insideOf(testId: string, { nodes }: Pick<SeenScreen, 'nodes'>): readonly RedactedNode[] {
  return [...nodes.values()].filter((node) => node.testId === testId && node.states?.hidden !== true).flatMap(descendants);
}

function descendants(node: RedactedNode): readonly RedactedNode[] {
  return (node.children ?? []).flatMap((child) => [child, ...descendants(child)]);
}

export async function compileCheck(check: ReplayCheck, screen: SeenScreen, locate: Locate, spell: Spell, withExpect: boolean): Promise<Compiled> {
  const assertion = withExpect ? expectation : waiting;
  const readsText = check.check === 'exact' || check.check === 'contains';
  const visible = (found: FoundLocator): Compiled =>
    'reason' in found ? { why: `no locator finds the node of its check: ${found.reason}` } : assertion(found.code, { check: 'visible' }, spell);
  if (check.withinTestId !== undefined) return compileWithin(check, check.withinTestId, screen, assertion, spell);
  const id = check.node?.replace(/^#/u, '') ?? describedBy(check, screen);
  const target = id === undefined ? undefined : seenTarget(id, screen);
  if (id !== undefined && target === undefined) return { why: 'the node of its check left the screen' };
  const told = (query: LineQuery): boolean => {
    if (!readsText) return false;
    const expected = normalizeText(check.expected ?? '');
    return [query.name, query.text, query.label].some((text) => {
      if (text === undefined) return false;
      const seen = normalizeText(text);
      return check.check === 'exact' ? seen === expected : seen.includes(expected);
    });
  };
  if (target !== undefined && check.text !== undefined) {
    const queries: readonly LineQuery[] = [{ text: check.text }, ...nodeQueries(target.node)];
    const found = await locate(target, readsText ? queries.filter(told) : queries, readsText);
    if (!('reason' in found)) return readsText ? visible(found) : assertion(found.code, check, spell);
  }
  if (target === undefined || check.text !== undefined) {
    const byName: LineQuery = check.text === undefined ? { role: check.role, name: check.name } : { text: check.text, ...(goneAltogether(check, [...screen.nodes.values()]) ? { partial: true } : {}) };
    const query = check.testId === undefined ? byName : { testId: check.testId };
    if (query.role !== undefined && !isRole(query.role)) return { why: notARole(query.role) };
    const { code } = queryCode(query, spell);
    return assertion(code, check, spell);
  }
  const { node } = target;
  const byText = nodeQueries(node);
  const stable = [...(node.testId === undefined || isMinted(node.testId) ? [] : [{ testId: node.testId }]), ...(isRole(node.role) ? [{ role: node.role }] : [])];
  if (check.check === 'visible') return visible(await locate(target, [...byText, ...stable]));
  if (readsText && textOf(node) === '') return visible(await locate(target, byText.filter(told), true));
  const found = await locate(target, [...stable, ...byText.filter((query) => !told(query))]);
  if (!('reason' in found)) return assertion(found.code, check, spell);
  return readsText ? visible(await locate(target, byText.filter(told), true)) : visible(found);
}

function compileWithin(check: ReplayCheck, testId: string, screen: SeenScreen, assertion: typeof expectation, spell: Spell): Compiled {
  const { role, name = '', text } = check;
  if (role !== undefined && !isRole(role)) return { why: notARole(role) };
  const inside = (query: LineQuery): string => `${queryCode({ testId }, spell).code}${queryCode(query, spell).code.replace(/^screen/u, '')}`;
  if (check.testId !== undefined) return assertion(inside({ testId: check.testId }), check, spell);
  if (text !== undefined) return assertion(inside({ text, ...(goneAltogether(check, insideOf(testId, screen)) ? { partial: true } : {}) }), check, spell);
  if (!isNamedByContent(check)) return assertion(inside({ role, name: check.name }), check, spell);
  const located = inside({ role });
  if (!provesPresence(check)) return assertion(`${located}.filter({ hasText: ${spell(name)} })`, check, spell);
  if (check.check === 'visible' || (check.check === 'count' && check.expected === '1')) return assertion(located, { check: 'exact', expected: name }, spell);
  if (check.check === 'count') return { why: `no locator counts each ${String(role)} by its text` };
  return assertion(located, check, spell);
}

function notARole(role: string): string {
  return `its check names ${JSON.stringify(role)}, which is not a role getByRole takes`;
}

function goneAltogether({ text = '', check }: ReplayCheck, nodes: readonly RedactedNode[]): boolean {
  const gone = normalizeText(text).toLowerCase();
  return check === 'hidden' && !nodes.some((node) => [node.name, node.text].some((read) => normalizeText(read ?? '').toLowerCase().includes(gone)));
}

function describedBy(check: ReplayCheck, screen: SeenScreen): string | undefined {
  if (check.check === 'hidden' || check.check === 'count' || (check.text === undefined && !isNamedByContent(check))) return undefined;
  const [node, twin] = matchesOf(check, screen);
  return twin === undefined ? node?.ref.id : undefined;
}

type Asserted = Pick<ReplayCheck, 'check' | 'expected'>;

function expectation(locator: string, check: Asserted, spell: Spell): Compiled {
  return { code: `await expect(${locator})${matcherOf(check, spell)};` };
}

function waiting(locator: string, { check, expected = '' }: Asserted, spell: Spell): Compiled {
  switch (check) {
    case 'visible':
      return { code: `await ${locator}.waitFor();` };
    case 'hidden':
      return { code: `await ${locator}.waitFor({ state: 'hidden' });` };
    case 'contains':
      return { code: `await ${locator}.filter({ hasText: ${spell(expected)} }).waitFor();` };
    default:
      return { why: `a ${check} check needs expect, which the e2e package brings` };
  }
}

function matcherOf({ check, expected = '' }: Asserted, spell: Spell): string {
  switch (check) {
    case 'visible':
      return '.toBeVisible()';
    case 'hidden':
      return '.toBeHidden()';
    case 'checked':
      return '.toBeChecked()';
    case 'unchecked':
      return '.not.toBeChecked()';
    case 'exact':
      return `.toHaveText(${spell(expected)})`;
    case 'contains':
      return `.toContainText(${spell(expected)})`;
    case 'value':
      return `.toHaveValue(${spell(expected)})`;
    case 'count':
      return `.toHaveCount(${expected})`;
  }
}
