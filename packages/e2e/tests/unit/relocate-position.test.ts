/** Positional recording: twins the description cannot tell apart resolve by place, at the same count only. */

import { describe, expect, it } from 'vitest';
import { describeAction } from '@e2e-dev/core/lib/agent/actions';
import { describePosition, relocateDescriptor } from '@e2e-dev/core/lib/cache/relocate';
import { buildTraceEntry, type ActionTrace } from '@e2e-dev/core/lib/cache/trace';
import { readTraceEntry } from '@e2e-dev/core/lib/cache/trace-read';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import type { RedactedNode } from '@e2e-dev/core/lib/agent/observation';
import { redactedNodes } from '../helpers/redacted.ts';

function button(id: string, name = 'Set up'): SemanticNode {
  return { ref: { id, revision: 'r' }, role: 'button', name };
}

function screen(...list: SemanticNode[]): ReadonlyMap<string, RedactedNode> {
  return redactedNodes(list);
}

describe('describePosition', () => {
  it('records where a target stands among the twins its description matches', () => {
    const cards = screen(button('a'), button('b'), button('c'));
    expect(describePosition(cards.get('b')!, undefined, cards)).toEqual({ index: 1, of: 3, sharedContainer: true });
  });

  it('records nothing for a target its description already names alone', () => {
    const cards = screen(button('a'), button('x', 'Save'));
    expect(describePosition(cards.get('x')!, undefined, cards)).toBeUndefined();
  });

  it('counts twins inside the recorded container only', () => {
    const rows = screen(
      { ref: { id: 'r1', revision: 'r' }, role: 'row', children: [{ ref: { id: 't1', revision: 'r' }, text: 'Alpha' }, button('d1', 'Delete')] },
      { ref: { id: 't1', revision: 'r' }, text: 'Alpha' },
      button('d1', 'Delete'),
      { ref: { id: 'r2', revision: 'r' }, role: 'row', children: [{ ref: { id: 't2', revision: 'r' }, text: 'Beta' }, button('d2', 'Delete')] },
      { ref: { id: 't2', revision: 'r' }, text: 'Beta' },
      button('d2', 'Delete'),
    );
    expect(describePosition(rows.get('d2')!, 'Beta', rows)).toBeUndefined();
  });

  it('records a place across rows without the proof replay needs', () => {
    const rows = screen(
      { ref: { id: 'r1', revision: 'r' }, role: 'row', children: [button('d1', 'Suspend')] },
      button('d1', 'Suspend'),
      { ref: { id: 'r2', revision: 'r' }, role: 'row', children: [button('d2', 'Suspend')] },
      button('d2', 'Suspend'),
    );
    expect(describePosition(rows.get('d2')!, undefined, rows)).toEqual({ index: 1, of: 2 });
  });

  it('proves a place the twins shared one row or group for', () => {
    const row: SemanticNode = { ref: { id: 'r1', revision: 'r' }, role: 'row', children: [button('a'), button('b')] };
    const rows = screen(row, button('a'), button('b'));
    expect(describePosition(rows.get('b')!, undefined, rows)).toEqual({ index: 1, of: 2, sharedContainer: true });
  });
});

describe('relocation with a recorded position', () => {
  const descriptor = { role: 'button', name: 'Set up', position: { index: 1, of: 3, sharedContainer: true as const } };

  it('relocates to the same twin when the live screen shows the same number of them', () => {
    expect(relocateDescriptor(descriptor, screen(button('p'), button('q'), button('r')))).toEqual({
      kind: 'found',
      id: 'q',
    });
  });

  it('diverges as ambiguous when a twin appeared or vanished', () => {
    expect(relocateDescriptor(descriptor, screen(button('p'), button('q')))).toEqual({
      kind: 'failed',
      failure: 'target-ambiguous',
      candidates: ['p', 'q'],
    });
    expect(
      relocateDescriptor(descriptor, screen(button('p'), button('q'), button('r'), button('s'))),
    ).toEqual({ kind: 'failed', failure: 'target-ambiguous', candidates: ['p', 'q', 'r', 's'] });
  });

  it('diverges as ambiguous when one of two recorded twins is left, rather than taking it', () => {
    expect(
      relocateDescriptor({ role: 'button', name: 'Set up', position: { index: 0, of: 2, sharedContainer: true } }, screen(button('q'))),
    ).toEqual({
      kind: 'failed',
      failure: 'target-ambiguous',
      candidates: ['q'],
      twinLeft: true,
    });
  });

  it('diverges when one of two nameless controls showing the same text is left, with no test id to set the text apart', () => {
    const preview = (id: string): SemanticNode => ({ ref: { id, revision: 'r' }, role: 'button', text: 'Preview' });
    const both = screen(preview('p'), preview('q'));
    expect(describePosition(both.get('p')!, undefined, both)).toEqual({ index: 0, of: 2, sharedContainer: true });
    expect(
      relocateDescriptor({ role: 'button', text: 'Preview', position: { index: 0, of: 2, sharedContainer: true } }, screen(preview('q'))),
    ).toEqual({
      kind: 'failed',
      failure: 'target-ambiguous',
      candidates: ['q'],
      twinLeft: true,
    });
  });

  it('keeps a lone semantic twin retryable while the recorded test id may return', () => {
    const result = relocateDescriptor(
      {
        role: 'button',
        name: 'Set up',
        testId: 'setup-primary',
        position: { index: 0, of: 2, sharedContainer: true },
        twinsWithoutTestId: true,
      },
      screen(button('q', 'Set up')),
    );
    expect(result).toEqual({
      kind: 'failed',
      failure: 'target-ambiguous',
      candidates: ['q'],
      twinLeft: true,
    });
  });

  it('hands off a recorded position that spans different rows, even at the same count', () => {
    const rows = screen(
      { ref: { id: 'r1', revision: 'r' }, role: 'row', children: [button('d1', 'Suspend')] },
      button('d1', 'Suspend'),
      { ref: { id: 'r2', revision: 'r' }, role: 'row', children: [button('d2', 'Suspend')] },
      button('d2', 'Suspend'),
    );
    expect(relocateDescriptor({ role: 'button', name: 'Suspend', position: { index: 1, of: 2 } }, rows)).toEqual({
      kind: 'failed',
      failure: 'target-ambiguous',
      candidates: ['d1', 'd2'],
      crossContainer: true,
    });
  });

  it('hands off a recorded position whose container key matches twins in different rows', () => {
    const glyph = (id: string): SemanticNode => ({ ref: { id, revision: 'r' }, role: 'button', name: 'Archive', text: '×' });
    const rows = screen(
      { ref: { id: 'r1', revision: 'r' }, role: 'row', children: [glyph('d1')] },
      glyph('d1'),
      { ref: { id: 'r2', revision: 'r' }, role: 'row', children: [glyph('d2')] },
      glyph('d2'),
    );
    expect(relocateDescriptor({ role: 'button', name: 'Archive', within: '×', position: { index: 1, of: 2 } }, rows)).toEqual({
      kind: 'failed',
      failure: 'target-ambiguous',
      candidates: ['d1', 'd2'],
      crossContainer: true,
    });
  });

  it('hands off an unproven place even when the live twins regrouped into one container', () => {
    const row: SemanticNode = { ref: { id: 'r1', revision: 'r' }, role: 'row', children: [button('d1', 'Suspend'), button('d2', 'Suspend')] };
    const rows = screen(row, button('d1', 'Suspend'), button('d2', 'Suspend'));
    expect(relocateDescriptor({ role: 'button', name: 'Suspend', position: { index: 1, of: 2 } }, rows)).toEqual({
      kind: 'failed',
      failure: 'target-ambiguous',
      candidates: ['d1', 'd2'],
      crossContainer: true,
    });
  });

  it('hands off a proven place once the live twins split across rows', () => {
    const rows = screen(
      { ref: { id: 'r1', revision: 'r' }, role: 'row', children: [button('d1', 'Suspend')] },
      button('d1', 'Suspend'),
      { ref: { id: 'r2', revision: 'r' }, role: 'row', children: [button('d2', 'Suspend')] },
      button('d2', 'Suspend'),
    );
    expect(
      relocateDescriptor({ role: 'button', name: 'Suspend', position: { index: 1, of: 2, sharedContainer: true } }, rows),
    ).toEqual({
      kind: 'failed',
      failure: 'target-ambiguous',
      candidates: ['d1', 'd2'],
      crossContainer: true,
    });
  });

  it('hands off a proven place whose live matches split across rows at a new count', () => {
    const rows = screen(
      { ref: { id: 'r1', revision: 'r' }, role: 'row', children: [button('d1', 'Suspend')] },
      button('d1', 'Suspend'),
      { ref: { id: 'r2', revision: 'r' }, role: 'row', children: [button('d2', 'Suspend'), button('d3', 'Suspend')] },
      button('d2', 'Suspend'),
      button('d3', 'Suspend'),
    );
    expect(
      relocateDescriptor({ role: 'button', name: 'Suspend', position: { index: 1, of: 2, sharedContainer: true } }, rows),
    ).toEqual({
      kind: 'failed',
      failure: 'target-ambiguous',
      candidates: ['d1', 'd2', 'd3'],
      crossContainer: true,
    });
  });

  it('still relocates a place among twins inside one container', () => {
    const row: SemanticNode = { ref: { id: 'r1', revision: 'r' }, role: 'row', children: [button('a'), button('b')] };
    const rows = screen(row, button('a'), button('b'));
    expect(relocateDescriptor({ role: 'button', name: 'Set up', position: { index: 1, of: 2, sharedContainer: true } }, rows)).toEqual({
      kind: 'found',
      id: 'b',
    });
  });

  it('still relocates a lone match the recording saw alone', () => {
    expect(relocateDescriptor({ role: 'button', name: 'Set up' }, screen(button('q')))).toEqual({ kind: 'found', id: 'q' });
  });

  it('still diverges without a recorded position', () => {
    expect(relocateDescriptor({ role: 'button', name: 'Set up' }, screen(button('p'), button('q')))).toEqual({
      kind: 'failed',
      failure: 'target-ambiguous',
      candidates: ['p', 'q'],
    });
  });

  it('names the position in the action summary and carries it on the target', () => {
    const cards = screen(button('a'), button('b'));
    const described = describeAction(
      { name: 'tap', node: cards.get('b')!, position: { index: 1, of: 2 } },
      { redact: (text) => text, redactCut: (text) => text },
    );
    expect(described.summary).toBe('tap button "Set up" (2 of 2)');
    expect(described.target?.position).toEqual({ index: 1, of: 2 });
  });

  it('survives the store and rejects a malformed position', () => {
    const payload: ActionTrace = {
      actions: [
        {
          name: 'tap',
          summary: 'tap button "Set up" (2 of 3)',
          target: { role: 'button', name: 'Set up', position: { index: 1, of: 3, sharedContainer: true } },
        },
      ],
      executor: { name: 'example-agent', version: '1' },
      summary: 'configured the card',
      startPath: '/integrations',
    };
    const stored = JSON.parse(JSON.stringify(buildTraceEntry(payload)));
    expect(readTraceEntry(stored)?.payload.actions[0]).toMatchObject({
      target: { position: { index: 1, of: 3, sharedContainer: true } },
    });
    for (const position of [
      { index: 3, of: 3 },
      { index: -1, of: 3 },
      { index: 0, of: 0 },
      { index: '1', of: 3 },
      'second',
      { index: 1, of: 3, sharedContainer: false },
      { index: 1, of: 3, sharedContainer: 'yes' },
      { index: 0, of: 1, sharedContainer: true },
    ]) {
      const broken = JSON.parse(JSON.stringify(stored));
      broken.payload.actions[0].target.position = position;
      expect(readTraceEntry(broken)).toBeUndefined();
    }
  });
});
