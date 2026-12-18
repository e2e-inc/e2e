/** Every combination of tier, recorded proof and live count a positioned descriptor can meet, with the one outcome each must have. */

import { describe, expect, it } from 'vitest';
import { relocateDescriptor } from '@e2e-dev/core/lib/cache/relocate';
import type { TraceTargetDescriptor } from '@e2e-dev/core/lib/cache/trace';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { redactedNodes } from '../helpers/redacted.ts';

const button = (id: string, testId?: string): SemanticNode => ({
  ref: { id, revision: 'r' },
  role: 'button',
  name: 'Set up',
  ...(testId === undefined ? {} : { testId }),
});

/** Each control in a row of its own: twins that sit in different containers. */
const rows = (...controls: SemanticNode[]): SemanticNode[] =>
  controls.flatMap((control, i) => [{ ref: { id: `row${i}`, revision: 'r' }, role: 'row', children: [control] }, control]);

/** All controls in one row: twins that share a container. */
const oneRow = (...controls: SemanticNode[]): SemanticNode[] => [{ ref: { id: 'row', revision: 'r' }, role: 'row', children: controls }, ...controls];

const proven = { index: 1, of: 2, sharedContainer: true as const };
const unproven = { index: 1, of: 2 };
const base = { role: 'button', name: 'Set up' } as const;

/** `found:<id>` for a node, else `refused` and the marks that say how a replay may go on. */
function outcome(descriptor: TraceTargetDescriptor, live: SemanticNode[]): string {
  const result = relocateDescriptor(descriptor, redactedNodes(live));
  if (result.kind === 'found') return `found:${result.id}`;
  if (result.failure === 'target-not-found') return 'not-found';
  return ['refused', ...(result.twinLeft === true ? ['twinLeft'] : []), ...(result.crossContainer === true ? ['crossContainer'] : [])].join(' ');
}

const cases: ReadonlyArray<readonly [string, TraceTargetDescriptor, SemanticNode[], string]> = [
  // Strict tier: the recorded test id still matches, so the place counts.
  ['strict, proven place, same count in one container: picks by place', { ...base, testId: 't', position: proven }, oneRow(button('a', 't'), button('b', 't')), 'found:b'],
  ['strict, proven place, same count across containers: refuses without waiting', { ...base, testId: 't', position: proven }, rows(button('a', 't'), button('b', 't')), 'refused crossContainer'],
  ['strict, unproven place, same count in one container: refuses without waiting', { ...base, testId: 't', position: unproven }, oneRow(button('a', 't'), button('b', 't')), 'refused crossContainer'],
  ['strict, proven place, other count: refuses but may wait for the count', { ...base, testId: 't', position: proven }, oneRow(button('a', 't'), button('b', 't'), button('c', 't')), 'refused'],
  ['strict, proven place, lone match: refuses as a twin and may wait', { ...base, testId: 't', position: proven }, [button('b', 't')], 'refused twinLeft'],
  ['strict, unproven place, lone match after an earlier look: refuses as a twin', { ...base, testId: 't', position: unproven, countedOnEarlierLook: true }, [button('b', 't')], 'refused twinLeft crossContainer'],
  ['strict, proven place, lone match after an earlier look: still the recorded set', { ...base, testId: 't', position: proven, countedOnEarlierLook: true }, [button('b', 't')], 'found:b'],
  ['strict, no place, lone match: found', { ...base, testId: 't' }, [button('b', 't')], 'found:b'],
  ['strict, no place, two matches: refuses, nothing to wait for', { ...base, testId: 't' }, [button('a', 't'), button('b', 't')], 'refused'],

  // Semantic tier: the test id churned, so only the fields beside it match.
  ['semantic, no twins recorded, lone match: found', { ...base, testId: 'gone' }, [button('b', 'other')], 'found:b'],
  ['semantic, twins recorded, lone match: refuses as a twin and may wait', { ...base, testId: 'gone', twinsWithoutTestId: true }, [button('b', 'other')], 'refused twinLeft'],
  ['semantic, twins recorded, lone match after an earlier look: found', { ...base, testId: 'gone', twinsWithoutTestId: true, countedOnEarlierLook: true }, [button('b', 'other')], 'found:b'],
  ['semantic, twins and unproven place, lone match: refuses as a twin, no waiting', { ...base, testId: 'gone', twinsWithoutTestId: true, position: unproven }, [button('b', 'other')], 'refused twinLeft crossContainer'],
  ['semantic, twins and proven place, lone match: refuses as a twin and may wait', { ...base, testId: 'gone', twinsWithoutTestId: true, position: proven }, [button('b', 'other')], 'refused twinLeft'],
  ['semantic, twins and proven place, lone match after an earlier look: refuses as a twin', { ...base, testId: 'gone', twinsWithoutTestId: true, position: proven, countedOnEarlierLook: true }, [button('b', 'other')], 'refused twinLeft'],
  ['semantic, proven place, several matches: no place picks among them, may wait', { ...base, testId: 'gone', twinsWithoutTestId: true, position: proven }, oneRow(button('b', 'x'), button('c', 'y')), 'refused twinLeft'],
  ['semantic, place without recorded twins, several matches: no place picks among them, may wait', { ...base, testId: 'gone', position: proven }, oneRow(button('b', 'x'), button('c', 'y')), 'refused twinLeft'],
  ['semantic, no place, several matches: refuses, a recorded point may still choose', { ...base, testId: 'gone', twinsWithoutTestId: true }, oneRow(button('b', 'x'), button('c', 'y')), 'refused'],
  ['semantic, nothing recorded, several matches: refuses, a recorded point may still choose', { ...base, testId: 'gone' }, oneRow(button('b', 'x'), button('c', 'y')), 'refused'],
  ['nothing matches', { ...base, testId: 'gone' }, [], 'not-found'],
];

describe('relocateDescriptor outcomes', () => {
  it.each(cases)('%s', (_label, descriptor, live, expected) => {
    expect(outcome(descriptor, live)).toBe(expected);
  });
});
