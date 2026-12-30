import { describeTarget } from './actions.ts';
import type { RedactedNode } from './observation.ts';

export function findAgain(earlier: RedactedNode, nodes: ReadonlyMap<string, RedactedNode>): RedactedNode | undefined {
  const known = describeTarget(earlier);
  if (known === undefined) return undefined;
  const { testId } = known;
  const same = (node: RedactedNode): boolean => {
    if (node.states?.hidden === true) return false;
    const seen = describeTarget(node);
    if (seen === undefined || seen.role !== known.role) return false;
    if (testId !== undefined) return seen.testId === testId;
    return seen.testId === undefined && seen.name === known.name && seen.text === known.text && seen.placeholder === known.placeholder;
  };
  const found = [...nodes.values()].filter(same);
  return found.length === 1 ? found[0] : undefined;
}
