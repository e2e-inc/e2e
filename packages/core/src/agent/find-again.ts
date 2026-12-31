import { containerKey, describeTarget } from './actions.ts';
import type { RedactedNode, SemanticAgentObservation } from './observation.ts';
import type { LabeledTarget } from '../internal/target-label.ts';

export type SeenScreen = Pick<SemanticAgentObservation, 'nodes' | 'parents'>;

export interface Sighting {
  readonly node: RedactedNode;
  readonly observation: SeenScreen;
}

const POSITIONAL_LABEL = /^(?:(?:rank|row|line|pos(?:ition)?|no\.?)\s+)?#?\d+(?:st|nd|rd|th)?[.)]?$/iu;

export function isPositionalLabel(label: string): boolean {
  return POSITIONAL_LABEL.test(label);
}

export function findAgain(sightings: readonly [Sighting, ...Sighting[]], screen: SeenScreen): RedactedNode | undefined {
  const last = sightings.at(-1)!;
  const known = describeTarget(last.node);
  if (known === undefined) return undefined;
  const alike = nodesLike(known, screen);
  const neverHadTwins = hasLabel(known) && sightings.every(({ node, observation }) => nodesLike(known, observation).every(({ ref }) => ref.id === node.ref.id));
  if (neverHadTwins && (alike.length === 1 || known.testId !== undefined)) return only(alike);
  const place = placeOf(last.node, last.observation);
  if (place === undefined) return undefined;
  const inPlace = (nodes: readonly RedactedNode[], shown: SeenScreen): RedactedNode[] => nodes.filter((node) => placeOf(node, shown) === place);
  return only(inPlace(nodesLike(known, last.observation), last.observation)) && only(inPlace(alike, screen));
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

function placeOf(node: RedactedNode, { nodes, parents }: SeenScreen): string | undefined {
  const place = containerKey(node.ref.id, nodes, parents);
  const labels = place?.replace(/^\["|"\]$/gu, '').split('","') ?? [];
  return labels.some(isPositionalLabel) ? undefined : place;
}
