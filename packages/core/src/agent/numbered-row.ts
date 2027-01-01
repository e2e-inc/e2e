import { collapseText } from '../internal/text.ts';
import { containerKey } from './actions.ts';
import { enclosingRow, ownLabel, rowTitle, withinParts } from './container-label.ts';
import type { RedactedNode, SemanticAgentObservation } from './observation.ts';

const NUMBER = String.raw`(?:\d{1,3}(?:[,. ]\d{3})+|\d+)`;
const NOUN = String.raw`(?:rank|row|line|pos(?:ition)?|no\.?)`;
const COUNTED_NOUN = String.raw`(?:rank|row|line|pos(?:ition)?|no\.?|item|result|slide|card)`;
const POSITIONAL = new RegExp(String.raw`^(?:${NOUN}\s+#?${NUMBER}|#?\d+)(?:st|nd|rd|th)?[.):]?$`, 'iu');
const TOTALLED = new RegExp(
  String.raw`^(?:(?:\p{L}+\.?\s+)?#?${NUMBER}(?:st|nd|rd|th)?\s+of\s+|${COUNTED_NOUN}\s+#?${NUMBER}\s*\/\s*)${NUMBER}[.):]?$`,
  'iu',
);
const BARE_COUNT = /^#?\d/u;

type Screen = Pick<SemanticAgentObservation, 'nodes' | 'parents'>;

export interface NumberedRow {
  readonly label: string;
  readonly totalled: boolean;
  readonly name: string;
  readonly named: boolean;
}

export function isPositional(within: string): boolean {
  return withinParts(within).some((part) => POSITIONAL.test(part));
}

export function countsRows(label: string): boolean {
  return POSITIONAL.test(label) || TOTALLED.test(label);
}

function countOf(row: RedactedNode): string | undefined {
  const label = collapseText(rowTitle(row) ?? ownLabel(row) ?? '');
  if (POSITIONAL.test(label)) return label;
  return TOTALLED.test(label) && !(row.role === 'article' && BARE_COUNT.test(label)) ? label : undefined;
}

function nameOf(row: RedactedNode, label: string): string {
  const name = collapseText(ownLabel(row) ?? '');
  return name.includes(label) ? '' : name;
}

function peersOf(row: RedactedNode, { nodes }: Screen): RedactedNode[] {
  return [...nodes.values()].filter((node) => node.ref.id !== row.ref.id && node.role === row.role);
}

export function numberedRow(id: string, screen: Screen, within: string): NumberedRow | undefined {
  const row = enclosingRow(id, screen.nodes, screen.parents);
  const label = row && countOf(row);
  if (row === undefined || label === undefined || !withinParts(within).some((part) => collapseText(part) === label)) return undefined;
  const totalled = TOTALLED.test(label);
  const name = nameOf(row, label);
  const peers = peersOf(row, screen).filter((peer) => countOf(peer) !== undefined);
  return { label, totalled, name, named: totalled && name !== '' && peers.length > 0 && !peers.some((peer) => nameOf(peer, label) === name) };
}

function hasNumberedPeer(id: string, screen: Screen): boolean {
  const row = enclosingRow(id, screen.nodes, screen.parents);
  return row !== undefined && peersOf(row, screen).some((peer) => countOf(peer) !== undefined);
}

function controlsWith(testId: string, { nodes, parents }: Screen): string[] {
  return [...nodes.values()]
    .filter((node) => node.testId === testId)
    .map((node) => JSON.stringify([containerKey(node.ref.id, nodes, parents), node.role, ownLabel(node)]));
}

export function remintsTestIds(stale: RedactedNode, before: Screen, after: Screen): boolean {
  const row = enclosingRow(stale.ref.id, before.nodes, before.parents);
  const neighbours = [...before.nodes.values()].filter((node) => {
    const other = enclosingRow(node.ref.id, before.nodes, before.parents);
    return node.testId !== undefined && other !== undefined && other !== row;
  });
  const shown = new Set([...after.nodes.values()].map((node) => node.testId));
  return neighbours.length > 0 && !shown.has(stale.testId) && !neighbours.some((node) => shown.has(node.testId));
}

export function isSameNumberedRow(
  row: NumberedRow,
  stale: RedactedNode,
  found: RedactedNode,
  before: Screen,
  after: Screen,
  sharedTestId: boolean,
  rowTestId: string | undefined,
): boolean {
  const within = containerKey(stale.ref.id, before.nodes, before.parents);
  const stayed = containerKey(found.ref.id, after.nodes, after.parents) === within;
  const { testId } = stale;
  const landed = enclosingRow(found.ref.id, after.nodes, after.parents);
  const sameName = landed !== undefined && nameOf(landed, row.label) === row.name;
  if (testId !== undefined && found.testId !== testId) return stayed && found.testId !== undefined && (!row.named || sameName);
  if (testId !== undefined && !sharedTestId) {
    return (stayed && sameName) || hasNumberedPeer(stale.ref.id, before) || (hasNumberedPeer(found.ref.id, after) && controlsWith(testId, after).length === 1);
  }
  if (rowTestId !== undefined && landed?.testId === rowTestId) return true;
  if (row.named) return sameName;
  if (!stayed) return !row.totalled || testId === undefined ? hasNumberedPeer(stale.ref.id, before) : false;
  if (!sameName) return false;
  if (testId === undefined || !row.totalled) return true;
  const shown = new Set(controlsWith(testId, after));
  return controlsWith(testId, before).every((control) => shown.has(control));
}
