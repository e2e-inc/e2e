import { containerKey, describeTarget } from './actions.ts';
import { enclosingRow } from './container-label.ts';
import { isPositional, isSameNumberedRow, numberedRow, remintsTestIds } from './numbered-row.ts';
import type { RedactedNode, SemanticAgentObservation } from './observation.ts';
import type { LabeledTarget } from '../internal/target-label.ts';

export type SeenScreen = Pick<SemanticAgentObservation, 'nodes' | 'parents'>;

export interface Sighting {
  readonly node: RedactedNode;
  readonly observation: SeenScreen;
}

export function findAgain(sightings: readonly [Sighting, ...Sighting[]], screen: SeenScreen): RedactedNode | undefined {
  const last = sightings.at(-1)!;
  const known = describeTarget(last.node);
  if (known === undefined) return undefined;
  const before = last.observation;
  const neverHadTwins = hasLabel(known) && sightings.every(({ node, observation }) => nodesLike(known, observation).every(({ ref }) => ref.id === node.ref.id));
  const place = containerKey(last.node.ref.id, before.nodes, before.parents);
  const row = place === undefined ? undefined : numberedRow(last.node.ref.id, before, place);
  const alike = nodesLike(known, screen);
  const reminted = (): RedactedNode | undefined => {
    if (row === undefined || known.testId === undefined || !remintsTestIds(last.node, before, screen)) return undefined;
    const { testId: _testId, ...semantic } = known;
    return only(nodesLike(semantic, before)) && only(nodesLike(semantic, screen));
  };
  const found = (): RedactedNode | undefined => {
    if (neverHadTwins && (alike.length === 1 || known.testId !== undefined)) return only(alike) ?? reminted();
    if (place === undefined || isPositional(place) || (row?.totalled === true && !row.named)) return undefined;
    const inPlace = (nodes: readonly RedactedNode[], shown: SeenScreen): RedactedNode[] =>
      nodes.filter((node) => containerKey(node.ref.id, shown.nodes, shown.parents) === place);
    return only(inPlace(nodesLike(known, before), before)) && only(inPlace(alike, screen));
  };
  const node = found();
  if (node === undefined || row === undefined) return node;
  return isSameNumberedRow(row, last.node, node, before, screen, sharedTestId(sightings), soleRowTestId(last)) ? node : undefined;
}

function sharedTestId(sightings: readonly Sighting[]): boolean {
  const testId = sightings.at(-1)?.node.testId;
  return testId !== undefined && sightings.some(({ node, observation }) => [...observation.nodes.values()].some((other) => other.testId === testId && other.ref.id !== node.ref.id));
}

function soleRowTestId({ node, observation: { nodes, parents } }: Sighting): string | undefined {
  const testId = enclosingRow(node.ref.id, nodes, parents)?.testId;
  return [...nodes.values()].filter((other) => other.testId === testId).length === 1 ? testId : undefined;
}

function only(nodes: readonly RedactedNode[]): RedactedNode | undefined {
  return nodes.length === 1 ? nodes[0] : undefined;
}

function hasLabel({ name, text, testId, placeholder }: LabeledTarget): boolean {
  return [name, text, testId, placeholder].some((label) => label !== undefined);
}

function nodesLike(known: LabeledTarget, { nodes }: SeenScreen): RedactedNode[] {
  const labelled = hasLabel(known);
  const keeps = (seen: LabeledTarget, field: 'name' | 'testId' | 'placeholder'): boolean => seen[field] === known[field] || (labelled && known[field] === undefined);
  return [...nodes.values()].filter((node) => {
    if (node.states?.hidden === true) return false;
    const seen = describeTarget(node);
    if (seen === undefined || seen.role !== known.role) return false;
    const toldByText = known.name === undefined && known.testId === undefined;
    return keeps(seen, 'name') && keeps(seen, 'testId') && keeps(seen, 'placeholder') && (!toldByText || seen.text === known.text);
  });
}
