import { describe, expect, it } from 'vitest';
import { describeAction } from '@e2e-dev/core/lib/agent/actions';
import { describeNeighbors, describePosition, relocateDescriptor } from '@e2e-dev/core/lib/cache/relocate';
import { buildTraceEntry, MAX_TRACE_DESCRIPTOR_CHARS, type ActionTrace } from '@e2e-dev/core/lib/cache/trace';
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
    expect(describePosition(cards.get('b')!, undefined, cards)).toEqual({ index: 1, of: 3 });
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
});

describe('a text the step names beside a twin', () => {
  const shown = (id: string, text: string): SemanticNode => ({ ref: { id, revision: 'r' }, text });
  const titled = (...titles: string[]) => titles.flatMap((title) => [shown(`t-${title}`, title), button(title, 'Delete')]);
  const captioned = (...titles: string[]) => titles.flatMap((title) => [button(title, 'Delete'), shown(`t-${title}`, title)]);

  it('is recorded on the side it is shown, when it sits as close as one twin is to the next and beside no other twin', () => {
    const cards = screen(shown('h', 'Cards'), ...titled('One', 'Two'), { ...shown('m', 'Two'), states: { hidden: true } });
    expect(describeNeighbors(cards.get('Two')!, undefined, cards, (text) => text === 'Two')).toEqual({ after: 'Two' });
    expect(describeNeighbors(cards.get('One')!, undefined, cards, (text) => text === 'Cards')).toEqual({});
    const badged = screen(...titled('One'), shown('n', 'New'), ...titled('Two'));
    expect(describeNeighbors(badged.get('Two')!, undefined, badged, () => true)).toEqual({ after: 'Two' });
    const tracks = screen(...captioned('One', 'Two'));
    expect(describeNeighbors(tracks.get('Two')!, undefined, tracks, (text) => text === 'Two')).toEqual({ before: 'Two' });
    const sampled = screen(...captioned('One'), shown('n', 'New'), ...captioned('Two'));
    expect(describeNeighbors(sampled.get('One')!, undefined, sampled, () => true)).toEqual({ before: 'One' });
    const rows = screen(shown('s1', 'Unpaid'), button('p1', 'Pay'), shown('c1', 'Pay'), shown('s2', 'Unpaid'), button('p2', 'Pay'));
    expect(describeNeighbors(rows.get('p1')!, undefined, rows, () => true)).toEqual({});
    const long = 'x'.repeat(MAX_TRACE_DESCRIPTOR_CHARS + 1);
    const wordy = screen(...titled('One', long));
    expect(describeNeighbors(wordy.get(long)!, undefined, wordy, () => true)).toEqual({});
  });

  it('keeps the twin at the recorded place only while the text is still that close on that side of it', () => {
    const after = { role: 'button', name: 'Delete', position: { index: 1, of: 2 }, after: 'Two' };
    expect(relocateDescriptor(after, screen(...titled('One', 'Two')))).toEqual({ kind: 'found', id: 'Two' });
    expect(relocateDescriptor(after, screen(...titled('Two', 'One')))).toEqual({
      kind: 'failed',
      failure: 'target-ambiguous',
      candidates: ['Two', 'One'],
      twinLeft: true,
    });
    const first = { role: 'button', name: 'Delete', position: { index: 0, of: 2 }, after: 'One' };
    expect(relocateDescriptor(first, screen(shown('h', 'One'), ...titled('Two', 'One')))).toMatchObject({ failure: 'target-ambiguous', twinLeft: true });
    const before = { role: 'button', name: 'Delete', position: { index: 1, of: 3 }, before: 'Two' };
    expect(relocateDescriptor(before, screen(...captioned('One', 'Two', 'Three')))).toEqual({ kind: 'found', id: 'Two' });
    expect(relocateDescriptor(before, screen(...captioned('Two', 'Three', 'One')))).toMatchObject({ failure: 'target-ambiguous', twinLeft: true });
  });

  it('is left out of the recording when redaction would change it', () => {
    const cards = screen(button('a'), button('b'));
    const described = describeAction(
      { name: 'tap', node: cards.get('b')!, position: { index: 1, of: 2 }, after: 'Team hunter2', before: 'Billing' },
      { redact: (text) => text.replaceAll('hunter2', '[secret]'), redactCut: (text) => text },
    );
    expect(described.target).toEqual({ role: 'button', name: 'Set up', position: { index: 1, of: 2 }, before: 'Billing' });
  });
});

describe('relocation with a recorded position', () => {
  const descriptor = { role: 'button', name: 'Set up', position: { index: 1, of: 3 } };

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
    expect(relocateDescriptor({ role: 'button', name: 'Set up', position: { index: 0, of: 2 } }, screen(button('q')))).toEqual({
      kind: 'failed',
      failure: 'target-ambiguous',
      candidates: ['q'],
      twinLeft: true,
    });
  });

  it('diverges when one of two nameless controls showing the same text is left, with no test id to set the text apart', () => {
    const preview = (id: string): SemanticNode => ({ ref: { id, revision: 'r' }, role: 'button', text: 'Preview' });
    const both = screen(preview('p'), preview('q'));
    expect(describePosition(both.get('p')!, undefined, both)).toEqual({ index: 0, of: 2 });
    expect(relocateDescriptor({ role: 'button', text: 'Preview', position: { index: 0, of: 2 } }, screen(preview('q')))).toEqual({
      kind: 'failed',
      failure: 'target-ambiguous',
      candidates: ['q'],
      twinLeft: true,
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
          target: { role: 'button', name: 'Set up', position: { index: 1, of: 3 }, after: 'Billing', before: 'Usage' },
        },
      ],
      verify: [{ text: 'Saved', check: 'visible' }],
      executor: { name: 'example-agent', version: '1' },
      summary: 'configured the card',
      startPath: '/integrations',
    };
    const stored = JSON.parse(JSON.stringify(buildTraceEntry(payload)));
    expect(readTraceEntry(stored)?.payload.actions[0]).toMatchObject({
      target: { position: { index: 1, of: 3 }, after: 'Billing', before: 'Usage' },
    });
    for (const position of [{ index: 3, of: 3 }, { index: -1, of: 3 }, { index: 0, of: 0 }, { index: '1', of: 3 }, 'second']) {
      const broken = JSON.parse(JSON.stringify(stored));
      broken.payload.actions[0].target.position = position;
      expect(readTraceEntry(broken)).toBeUndefined();
    }
  });
});
