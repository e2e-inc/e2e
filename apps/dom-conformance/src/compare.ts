/**
 * The differences between two engines' semantics of one page, keyed without
 * ids or positions so a list of them can be committed and diffed on the next
 * run, as the web engine's cross-check keeps its own (`expectations.ts`
 * there, which reads and writes this suite's lists too).
 */

import { labelOf, type Entry, type Json, type Semantics } from './normalize.ts';

export interface Difference {
  /** `raw` for the reader's answer, `tree` for the host projection of it. */
  readonly scope: 'raw' | 'tree';
  /** A field's path (`states.disabled`), `node` for a node only one side has, or `documents` for their count. */
  readonly field: string;
  readonly node: string;
  readonly reference: string;
  readonly other: string;
}

/** A node's fields as paths, objects opened one level per key and arrays kept whole. */
function fieldsOf(node: Entry): Map<string, string> {
  const fields = new Map<string, string>();
  const open = (value: Json | undefined, path: string): void => {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      for (const [key, inner] of Object.entries(value)) open(inner, `${path}.${key}`);
    } else if (value !== undefined) fields.set(path, typeof value === 'string' ? value : JSON.stringify(value));
  };
  for (const [key, value] of Object.entries(node)) open(value, key);
  return fields;
}

interface Placed {
  readonly entry: Entry;
  readonly label: string;
  readonly depth: number;
  /** The label of the node above it, which stands for the raw `parent` index. */
  readonly parent: string;
}

/** Each node with its depth: a tree node carries it, a raw node's follows from its `parent` index. */
function place(nodes: readonly Entry[]): Placed[] {
  const placed: Placed[] = [];
  const open: Placed[] = [];
  for (const entry of nodes) {
    const depth = typeof entry['depth'] === 'number' ? entry['depth'] : entry['parent'] === -1 ? 0 : (placed[entry['parent'] as number]?.depth ?? 0) + 1;
    const node = { entry, label: labelOf(entry), depth, parent: open[depth - 1]?.label ?? 'none' };
    open.length = depth;
    open[depth] = node;
    placed.push(node);
  }
  return placed;
}

/** Pairs the nodes two engines both list, by the longest run of equal depth and label in document order. */
function align(reference: readonly Placed[], other: readonly Placed[]): { pairs: [Placed, Placed][]; onlyReference: Placed[]; onlyOther: Placed[] } {
  const same = (a: Placed, b: Placed): boolean => a.depth === b.depth && a.label === b.label;
  const lengths: number[][] = Array.from({ length: reference.length + 1 }, () => Array.from<number>({ length: other.length + 1 }).fill(0));
  for (let i = reference.length - 1; i >= 0; i -= 1) {
    for (let j = other.length - 1; j >= 0; j -= 1) {
      lengths[i]![j] = same(reference[i]!, other[j]!) ? lengths[i + 1]![j + 1]! + 1 : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!);
    }
  }
  const pairs: [Placed, Placed][] = [];
  const onlyReference: Placed[] = [];
  const onlyOther: Placed[] = [];
  let i = 0;
  let j = 0;
  while (i < reference.length && j < other.length) {
    if (same(reference[i]!, other[j]!)) pairs.push([reference[i++]!, other[j++]!]);
    else if (lengths[i + 1]![j]! >= lengths[i]![j + 1]!) onlyReference.push(reference[i++]!);
    else onlyOther.push(other[j++]!);
  }
  onlyReference.push(...reference.slice(i));
  onlyOther.push(...other.slice(j));
  return { pairs, onlyReference, onlyOther };
}

/** A raw node's `parent` is an index, which moves whenever a node before it is added: the parent's label is compared in its place. */
const POSITIONAL = new Set(['parent', 'depth']);

function compareNodes(scope: Difference['scope'], reference: readonly Entry[], other: readonly Entry[], into: Difference[]): void {
  const { pairs, onlyReference, onlyOther } = align(place(reference), place(other));
  for (const node of onlyReference) into.push({ scope, field: 'node', node: node.label, reference: `under ${node.parent}`, other: 'no node' });
  for (const node of onlyOther) into.push({ scope, field: 'node', node: node.label, reference: 'no node', other: `under ${node.parent}` });
  for (const [ours, theirs] of pairs) {
    const a = fieldsOf(ours.entry);
    const b = fieldsOf(theirs.entry);
    if (ours.parent !== theirs.parent) into.push({ scope, field: 'parent', node: ours.label, reference: ours.parent, other: theirs.parent });
    for (const field of new Set([...a.keys(), ...b.keys()])) {
      if (POSITIONAL.has(field) || a.get(field) === b.get(field)) continue;
      into.push({ scope, field, node: ours.label, reference: a.get(field) ?? 'absent', other: b.get(field) ?? 'absent' });
    }
  }
}

/**
 * Every difference between `other` and `reference`. The tree is built from
 * the raw nodes, so a raw difference shows in it again; a tree difference is
 * listed only when the raw nodes do not already differ on that field of that
 * node, which leaves what the projection itself did differently.
 */
export function compare(reference: Semantics, other: Semantics): Difference[] {
  const raw: Difference[] = [];
  if (reference.documents.length !== other.documents.length) {
    raw.push({ scope: 'raw', field: 'documents', node: 'page', reference: String(reference.documents.length), other: String(other.documents.length) });
  }
  for (let index = 0; index < Math.max(reference.documents.length, other.documents.length); index += 1) {
    compareNodes('raw', reference.documents[index] ?? [], other.documents[index] ?? [], raw);
  }
  const known = new Set(raw.map((difference) => `${difference.field}\n${difference.node}`));
  const tree: Difference[] = [];
  compareNodes('tree', reference.tree, other.tree, tree);
  return [...raw, ...tree.filter((difference) => !known.has(`${difference.field}\n${difference.node}`))];
}
