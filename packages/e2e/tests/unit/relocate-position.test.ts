import { describe, expect, it } from 'vitest';
import { describeAction } from '@e2e-dev/core/lib/agent/actions';
import { describeNeighbors, describePosition, relocateDescriptor } from '@e2e-dev/core/lib/cache/relocate';
import { buildTraceEntry, MAX_TRACE_DESCRIPTOR_CHARS, MAX_TRACE_NEIGHBOR_TEXTS, type ActionTrace } from '@e2e-dev/core/lib/cache/trace';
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

describe('texts the step names beside a twin', () => {
  const shown = (id: string, text: string): SemanticNode => ({ ref: { id, revision: 'r' }, text });
  const titled = (...titles: string[]) => titles.flatMap((title) => [shown(`t-${title}`, title), button(title, 'Delete')]);
  const captioned = (...titles: string[]) => titles.flatMap((title) => [button(title, 'Delete'), shown(`t-${title}`, title)]);
  const filed = (...files: (readonly [team: string, title: string])[]) =>
    files.flatMap(([team, title]) => [shown(`m-${team}`, team), shown(`f-${team}`, title), button(team, 'Delete')]);
  const split = (...cards: (readonly [title: string, team: string])[]) =>
    cards.flatMap(([title, team], at) => [shown(`t${at}`, title), button(`d${at}`, 'Delete'), shown(`m${at}`, team)]);
  const shared = (...files: (readonly [team: string, title: string])[]) =>
    files.flatMap(([team, title]) => [
      shown(`m-${team}`, team),
      shown(`f-${team}`, title),
      ...['Updated yesterday', 'Share', 'Edit'].map((label) => shown(`${label}-${team}`, label)),
      button(team, 'Delete'),
    ]);
  const badged = (...files: (readonly [team: string, title: string])[]) =>
    files.flatMap(([team, title], at) => [shown(`m-${team}`, team), shown(`f-${team}`, title), ...(at === 0 ? [shown('s', 'Selected')] : []), button(team, 'Delete')]);
  const linked = (...people: (readonly [person: string, team: string])[]) =>
    people.flatMap(([person, team]): SemanticNode[] => [
      { ref: { id: `l-${person}`, revision: 'r' }, role: 'link', name: `View ${person}`, text: person },
      { ref: { id: `m-${person}`, revision: 'r' }, role: 'heading', name: team, text: team },
      button(person, 'Delete'),
    ]);
  const worded = (...people: (readonly [person: string, team: string])[]) =>
    people.flatMap(([person, team]): SemanticNode[] => [shown(`m-${person}`, team), { ...button(person, 'Delete'), text: `Delete ${person}` }]);
  const tailed = (...files: (readonly [team: string, title: string])[]) =>
    files.flatMap(([team, title]) => [
      shown(`m-${team}`, team),
      shown(`f-${team}`, title),
      button(team, 'Delete'),
      ...Array.from({ length: MAX_TRACE_NEIGHBOR_TEXTS - 1 }, (_, at) => shown(`${team}${at}`, `Detail ${at}`)),
    ]);
  const refused = (candidates: string[]) => ({ kind: 'failed', failure: 'target-ambiguous', candidates, twinLeft: true });

  it('are recorded with the labels between them and the control, when they sit within sixteen labels of it and tell it from the others', () => {
    const cards = screen(shown('h', 'Cards'), ...titled('One', 'Two'), { ...shown('m', 'Two'), states: { hidden: true } });
    expect(describeNeighbors(cards.get('Two')!, undefined, cards, (text) => text === 'Two')).toEqual({ after: ['Two'] });
    const tracks = screen(...captioned('One', 'Two'), shown('f', 'Footer'));
    expect(describeNeighbors(tracks.get('Two')!, undefined, tracks, (text) => text === 'Two')).toEqual({ before: ['Two'] });
    const chrome = (id: string) => Array.from({ length: MAX_TRACE_NEIGHBOR_TEXTS }, (_, at) => shown(`${id}${at}`, `${id}${at}`));
    const page = screen(shown('h', 'Cards'), ...chrome('n'), ...titled('One', 'Two'), ...chrome('p'), shown('f', 'Cards'));
    const told = (text: string) => ['Cards', 'One', 'p0'].includes(text);
    expect(describeNeighbors(page.get('One')!, undefined, page, told)).toEqual({ after: ['One'] });
    expect(describeNeighbors(page.get('Two')!, undefined, page, told)).toEqual({ before: ['p0'] });
    const files = screen(...filed(['Engineering', 'Roadmap'], ['Sales', 'Roadmap']));
    expect(describeNeighbors(files.get('Engineering')!, undefined, files, (text) => text !== 'Sales')).toEqual({ after: ['Engineering', 'Roadmap'], before: [null, 'Roadmap'] });
    expect(describeNeighbors(files.get('Engineering')!, undefined, files, (text) => text === 'Roadmap')).toEqual({});
    const labelled = screen(shown('t1', 'One'), button('p1', 'Pay'), shown('c1', 'Pay'), shown('t2', 'Two'), button('p2', 'Pay'));
    expect(describeNeighbors(labelled.get('p1')!, undefined, labelled, () => true)).toEqual({ after: ['One'], before: [null, 'Two'] });
    const paid = screen(...['One', 'Two'].flatMap((title) => [shown(`t-${title}`, title), { ...button(title, 'Pay invoice'), text: 'Pay' }]));
    expect(describeNeighbors(paid.get('One')!, undefined, paid, (text) => text !== 'Two')).toEqual({ after: ['One', 'Pay'] });
    const rows = screen(...[0, 1, 2].flatMap((row) => [shown(`s${row}`, 'Unpaid'), button(`p${row}`, 'Pay')]));
    expect(describeNeighbors(rows.get('p0')!, undefined, rows, () => true)).toEqual({});
    const long = 'x'.repeat(MAX_TRACE_DESCRIPTOR_CHARS + 1);
    const wordy = screen(...titled('One', long));
    expect(describeNeighbors(wordy.get(long)!, undefined, wordy, () => true)).toEqual({});
    const numbered = (card: string) => Array.from({ length: MAX_TRACE_NEIGHBOR_TEXTS + 1 }, (_, at) => shown(`${card}${at}`, `${card}${at}`));
    const crowded = screen(...numbered('a'), button('first', 'Delete'), ...numbered('b'), button('second', 'Delete'));
    const nearest = `b${MAX_TRACE_NEIGHBOR_TEXTS}`;
    const windowed = describeNeighbors(crowded.get('second')!, undefined, crowded, (text) => text === 'b1' || text === nearest);
    expect(windowed).toEqual({ after: ['b1', ...Array.from({ length: MAX_TRACE_NEIGHBOR_TEXTS - 2 }, () => null), nearest] });
    const wide = screen(...tailed(['Engineering', 'Roadmap'], ['Sales', 'Roadmap']));
    expect(describeNeighbors(wide.get('Engineering')!, undefined, wide, (text) => text !== 'Sales')).toEqual({});
  });

  it('keep the twin at the recorded place only while it is the one twin that still shows them at the same place on that side', () => {
    const after = { role: 'button', name: 'Delete', position: { index: 1, of: 2 }, after: ['Two'] };
    expect(relocateDescriptor(after, screen(...titled('One', 'Two')))).toEqual({ kind: 'found', id: 'Two' });
    expect(relocateDescriptor(after, screen(...titled('Two', 'One')))).toEqual(refused(['Two', 'One']));
    expect(relocateDescriptor(after, screen(...titled('Zero', 'One', 'Two')))).toEqual(refused(['Zero', 'One', 'Two']));
    const first = { role: 'button', name: 'Delete', position: { index: 0, of: 2 }, after: ['One'] };
    expect(relocateDescriptor(first, screen(shown('h', 'One'), ...titled('Two', 'One')))).toEqual(refused(['Two', 'One']));
    const before = { role: 'button', name: 'Delete', position: { index: 1, of: 3 }, before: ['Two'] };
    expect(relocateDescriptor(before, screen(...captioned('One', 'Two', 'Three')))).toEqual({ kind: 'found', id: 'Two' });
    expect(relocateDescriptor(before, screen(...captioned('Two', 'Three', 'One')))).toEqual(refused(['Two', 'Three', 'One']));

    const file = { role: 'button', name: 'Delete', position: { index: 1, of: 2 }, after: ['Engineering', 'Roadmap'] };
    expect(relocateDescriptor(file, screen(...filed(['Sales', 'Plan'], ['Engineering', 'Roadmap'])))).toEqual({ kind: 'found', id: 'Engineering' });
    expect(relocateDescriptor(file, screen(...filed(['Marketing', 'Plan'], ['Sales', 'Roadmap'])))).toEqual(refused(['Marketing', 'Sales']));
    expect(relocateDescriptor(file, screen(...filed(['Sales', 'Plan'], ['Roadmap', 'Engineering'])))).toEqual(refused(['Sales', 'Roadmap']));
    const roadmap = { ...file, after: ['Roadmap'] };
    expect(relocateDescriptor(roadmap, screen(...filed(['Engineering', 'Roadmap'], ['Sales', 'Roadmap'])))).toEqual(refused(['Engineering', 'Sales']));
    const team = { ...file, after: ['Engineering', null] };
    expect(relocateDescriptor(team, screen(...filed(['Sales', 'Plan'], ['Engineering', 'Roadmap'])))).toEqual({ kind: 'found', id: 'Engineering' });
    expect(relocateDescriptor(team, screen(...filed(['Sales', 'Engineering'], ['Plan', 'Roadmap'])))).toEqual(refused(['Sales', 'Plan']));
    const short = screen(...filed(['Sales', 'Plan'], ['Legal', 'Plan']), shown('t', 'Roadmap'), button('last', 'Delete'));
    expect(relocateDescriptor({ ...team, position: { index: 2, of: 3 } }, short)).toEqual(refused(['Sales', 'Legal', 'last']));
    const bare = screen(shown('t1', 'One'), button('b1', 'Delete'), button('b2', 'Delete'), shown('t3', 'Three'), button('b3', 'Delete'));
    expect(relocateDescriptor({ ...after, position: { index: 0, of: 3 }, after: ['One'] }, bare)).toEqual(refused(['b1', 'b2', 'b3']));
  });

  it('tell a twin from one that a neighbouring card lends the same text', () => {
    for (const { cards, names, beside, later } of [
      {
        cards: split(['Roadmap', 'Engineering'], ['Roadmap', 'Sales'], ['Plan', 'Engineering']),
        names: ['Engineering', 'Roadmap'],
        beside: { after: ['Roadmap'], before: ['Engineering', 'Roadmap'] },
        later: split(['Plan', 'Engineering'], ['Roadmap', 'Sales'], ['Roadmap', 'Engineering']),
      },
      {
        cards: split(['Paris', 'London'], ['London', 'Rome']),
        names: ['Paris', 'London'],
        beside: { after: ['Paris'], before: ['London', 'London'] },
        later: split(['Paris', 'Berlin'], ['London', 'Rome']),
      },
      {
        cards: filed(['Draft', 'Published'], ['Proposal', 'Draft']),
        names: ['Draft'],
        beside: { after: ['Draft', null], before: [null, 'Draft'] },
        later: filed(['Proposal', 'Draft'], ['Draft', 'Published']),
      },
      {
        cards: shared(['Engineering', 'Roadmap'], ['Sales', 'Roadmap']),
        names: ['Engineering', 'Roadmap'],
        beside: { after: ['Engineering', 'Roadmap', null, null, null], before: [null, 'Roadmap'] },
        later: shared(['Sales', 'Roadmap'], ['Engineering', 'Roadmap']),
      },
      {
        cards: badged(['Engineering', 'Roadmap'], ['Sales', 'Roadmap']),
        names: ['Engineering', 'Roadmap'],
        beside: { after: ['Engineering', 'Roadmap', null], before: [null, 'Roadmap'] },
        later: badged(['Sales', 'Roadmap'], ['Engineering', 'Roadmap']),
      },
      {
        cards: linked(['Alice', 'Engineering'], ['Bob', 'Engineering'], ['Carla', 'Sales']),
        names: ['Alice', 'Engineering'],
        beside: { after: ['Alice', 'Engineering'], before: [null, null, 'Engineering'] },
        later: linked(['Bob', 'Engineering'], ['Alice', 'Engineering'], ['Carla', 'Sales']),
      },
      {
        cards: worded(['Alice', 'Engineering'], ['Bob', 'Engineering'], ['Carla', 'Sales']),
        names: ['Delete Alice', 'Engineering'],
        beside: { after: ['Engineering', 'Delete Alice'], before: ['Engineering'] },
        later: worded(['Bob', 'Engineering'], ['Alice', 'Engineering'], ['Carla', 'Sales']),
      },
    ]) {
      const recording = screen(...cards);
      const picked = [...recording.values()].find((node) => node.role === 'button');
      expect(describeNeighbors(picked!, undefined, recording, (text) => names.includes(text))).toEqual(beside);
      const recorded = { role: 'button', name: 'Delete', position: describePosition(picked!, undefined, recording)!, ...beside };
      expect(relocateDescriptor(recorded, recording)).toEqual({ kind: 'found', id: picked!.ref.id });
      expect(relocateDescriptor(recorded, screen(...later))).toMatchObject({ kind: 'failed', failure: 'target-ambiguous', twinLeft: true });
    }
  });

  it('do not stand in the way of a control its own test ID still finds alone', () => {
    const icon = (id: string, minted: string): SemanticNode => ({ ref: { id, revision: 'r' }, role: 'button', testId: `delete-${minted}` });
    const second = icon('b2', '7c9e6679-7425-40de-944b-e07fc1f90ae7');
    const first = icon('b1', '3f2504e0-4f89-41d3-9a0c-0305e82c3301');
    const icons = screen(shown('t1', 'One'), first, shown('t2', 'Two'), second);
    const recorded = {
      role: 'button',
      testId: second.testId!,
      position: describePosition(icons.get('b2')!, undefined, icons)!,
      ...describeNeighbors(icons.get('b2')!, undefined, icons, (text) => text === 'Two'),
    };
    expect(recorded).toMatchObject({ position: { index: 1, of: 2 }, after: ['Two'] });
    expect(relocateDescriptor(recorded, screen(shown('t1', 'One'), first, shown('t2', 'Dos'), second))).toEqual({ kind: 'found', id: 'b2' });
    const lone = screen(shown('t2', 'Two'), second);
    expect(describePosition(lone.get('b2')!, undefined, lone)).toEqual({ index: 0, of: 1 });
    expect(describeNeighbors(lone.get('b2')!, undefined, lone, (text) => text === 'Two')).toEqual({});
  });

  it('are left out of the recording when redaction would change any of them', () => {
    const cards = screen(button('a'), button('b'));
    const described = describeAction(
      { name: 'tap', node: cards.get('b')!, position: { index: 1, of: 2 }, after: ['Acme', 'Team hunter2'], before: [null, 'Billing'] },
      { redact: (text) => text.replaceAll('hunter2', '[secret]'), redactCut: (text) => text },
    );
    expect(described.target).toEqual({ role: 'button', name: 'Set up', position: { index: 1, of: 2 } });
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

  it('survives the store and rejects a malformed position or a malformed list of texts beside it', () => {
    const payload: ActionTrace = {
      actions: [
        {
          name: 'tap',
          summary: 'tap button "Set up" (2 of 3)',
          target: { role: 'button', name: 'Set up', position: { index: 1, of: 3 }, after: ['Billing', null], before: ['Usage'] },
        },
      ],
      verify: [{ text: 'Saved', check: 'visible' }],
      executor: { name: 'example-agent', version: '1' },
      summary: 'configured the card',
      startPath: '/integrations',
    };
    const stored = JSON.parse(JSON.stringify(buildTraceEntry(payload)));
    expect(readTraceEntry(stored)?.payload.actions[0]).toMatchObject({
      target: { position: { index: 1, of: 3 }, after: ['Billing', null], before: ['Usage'] },
    });
    for (const position of [{ index: 3, of: 3 }, { index: -1, of: 3 }, { index: 0, of: 0 }, { index: '1', of: 3 }, 'second', { index: 0, of: 1 }, undefined]) {
      const broken = JSON.parse(JSON.stringify(stored));
      broken.payload.actions[0].target.position = position;
      expect(readTraceEntry(broken)).toBeUndefined();
    }
    const tooMany = Array.from({ length: MAX_TRACE_NEIGHBOR_TEXTS + 1 }, (_, index) => `Usage ${index}`);
    for (const [side, texts] of [['before', 'Usage'], ['before', []], ['before', ['Usage', 7]], ['before', tooMany], ['before', ['Usage', null]], ['after', [null, 'Billing']]] as const) {
      const broken = JSON.parse(JSON.stringify(stored));
      broken.payload.actions[0].target[side] = texts;
      expect(readTraceEntry(broken)).toBeUndefined();
    }
  });
});
