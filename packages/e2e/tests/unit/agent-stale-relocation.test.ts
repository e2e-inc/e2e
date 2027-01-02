import { describe, expect, it } from 'vitest';
import { defineEngine, EngineError, LOCATOR_ACTION_KINDS, type SemanticNode } from '@e2e-dev/core/lib/engine/index';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { snapshot } from '../helpers/snapshot.ts';

interface StaleTapOptions {
  readonly observe: (gen: number, performs: number) => readonly SemanticNode[];
  readonly targetId: (gen: number) => string;
  readonly retryable?: boolean;
  readonly staleCount?: number;
}

async function runStaleTap(options: StaleTapOptions) {
  const counts = { observe: 0, perform: 0 };
  const performedIds: string[] = [];
  const staleCount = options.staleCount ?? 1;
  const retryable = options.retryable ?? true;
  const engine = defineEngine({
    name: 'fake',
    version: '1',
    platform: 'custom',
    appIdentity: () => 'fake',
    start: startWith({
      observe: async () => {
        counts.observe += 1;
        return snapshot(options.observe(counts.observe, counts.perform));
      },
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async (ref) => {
        counts.perform += 1;
        performedIds.push(ref.id);
        if (counts.perform <= staleCount) {
          throw new EngineError('NODE_STALE', 'the node remounted', { retryable });
        }
      },
    }),
  });
  let failure: unknown;
  let tappedId = '';
  const executor: StepExecutor = {
    name: 'test',
    async runStep(context) {
      await context.observe();
      tappedId = options.targetId(counts.observe);
      await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
        failure = cause;
      });
      return { status: 'passed', summary: 'tapped' };
    },
  };
  const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
  await fixtures.agent.act('tap control');
  return { failure, tappedId, counts, performedIds };
}

function listRow(
  gen: number,
  key: string,
  label: string,
  button: { readonly name?: string; readonly testId?: string } = {},
): SemanticNode {
  return {
    ref: { id: `row-${key}-${gen}`, revision: '' },
    role: 'listitem',
    children: [
      { ref: { id: `label-${key}-${gen}`, revision: '' }, role: 'text', text: label },
      {
        ref: { id: `btn-${key}-${gen}`, revision: '' },
        role: 'button',
        name: button.name ?? 'Open',
        ...(button.testId === undefined ? {} : { testId: button.testId }),
      },
    ],
  };
}

describe('agent action on a stale node', () => {
  it('re-finds the node and retries when the engine says the action may be retried', async () => {
    const result = await runStaleTap({
      observe: (gen) => [{ ref: { id: `save-${gen}`, revision: '' }, role: 'button', name: 'Save' }],
      targetId: (gen) => `save-${gen}`,
      retryable: true,
    });
    expect(result.failure).toBeUndefined();
    expect(result.counts.perform).toBe(2);
    expect(result.performedIds).toEqual([result.tappedId, `save-${result.counts.observe}`]);
    expect(result.performedIds[1]).not.toBe(result.performedIds[0]);
  });

  it('neither re-finds the node nor retries when the engine says the action must not repeat', async () => {
    const result = await runStaleTap({
      observe: (gen) => [{ ref: { id: `save-${gen}`, revision: '' }, role: 'button', name: 'Save' }],
      targetId: (gen) => `save-${gen}`,
      retryable: false,
    });
    expect(result.failure).toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      cause: { code: 'NODE_STALE', message: 'the node remounted' },
    });
    expect(result.counts.perform).toBe(1);
    expect(result.performedIds).toEqual([result.tappedId]);
    expect(`save-${result.counts.observe}`).toBe(result.tappedId);
  });

  it('re-finds a repeated control by its container when a layout shift makes the first tap stale', async () => {
    const result = await runStaleTap({
      observe: (gen, performs) => {
        const rows = performs > 0
          ? [listRow(gen, 'B', 'Offer B', { name: 'Reserve now' }), listRow(gen, 'C', 'Offer C', { name: 'Reserve now' }), listRow(gen, 'A', 'Offer A', { name: 'Reserve now' })]
          : [listRow(gen, 'A', 'Offer A', { name: 'Reserve now' }), listRow(gen, 'B', 'Offer B', { name: 'Reserve now' }), listRow(gen, 'C', 'Offer C', { name: 'Reserve now' })];
        const extra: SemanticNode[] = performs > 0 ? [{ ref: { id: `chat-${gen}`, revision: '' }, role: 'text', text: 'Chat with us' }] : [];
        return [...extra, ...rows];
      },
      targetId: (gen) => `btn-B-${gen}`,
    });
    expect(result.failure).toBeUndefined();
    expect(result.counts.perform).toBe(2);
    expect(result.performedIds).toEqual([result.tappedId, `btn-B-${result.counts.observe}`]);
    expect(result.performedIds[1]).not.toBe(result.performedIds[0]);
  });

  it('fails closed when twins cannot be uniquely identified, with duplicate container labels or uncontained', async () => {
    const duplicateContainer = await runStaleTap({
      observe: (gen, performs) =>
        performs > 0
          ? [listRow(gen, 'p2', 'Pending', { name: 'Delete' }), listRow(gen, 'd1', 'Done', { name: 'Delete' })]
          : [listRow(gen, 'p1', 'Pending', { name: 'Delete' }), listRow(gen, 'p2', 'Pending', { name: 'Delete' }), listRow(gen, 'd1', 'Done', { name: 'Delete' })],
      targetId: (gen) => `btn-p1-${gen}`,
    });
    expect(duplicateContainer.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(duplicateContainer.counts.perform).toBe(1);
    expect(duplicateContainer.performedIds).toEqual([duplicateContainer.tappedId]);

    const uncontained = await runStaleTap({
      observe: (gen) =>
        Array.from({ length: 3 }, (_, index) => ({
          ref: { id: `add-${index}-${gen}`, revision: '' },
          role: 'button',
          name: 'Add',
        })),
      targetId: (gen) => `add-1-${gen}`,
    });
    expect(uncontained.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(uncontained.counts.perform).toBe(1);
    expect(uncontained.performedIds).toEqual([uncontained.tappedId]);
  });

  it('follows a globally unique testId across reordered positional row labels, and fails closed if it disappears', async () => {
    const reordered = await runStaleTap({
      observe: (gen, performs) =>
        performs === 0
          ? [listRow(gen, 'alpha', '1', { testId: 'item-alpha' }), listRow(gen, 'beta', '2', { testId: 'item-beta' })]
          : [listRow(gen, 'beta', '1', { testId: 'item-beta' }), listRow(gen, 'alpha', '2', { testId: 'item-alpha' })],
      targetId: (gen) => `btn-alpha-${gen}`,
    });
    expect(reordered.failure).toBeUndefined();
    expect(reordered.counts.perform).toBe(2);
    expect(reordered.performedIds).toEqual([reordered.tappedId, `btn-alpha-${reordered.counts.observe}`]);

    const replaced = await runStaleTap({
      observe: (gen, performs) =>
        performs === 0
          ? [listRow(gen, 'alpha', '1', { testId: 'item-alpha' }), listRow(gen, 'beta', '2', { testId: 'item-beta' })]
          : [listRow(gen, 'beta', '1', { testId: 'item-beta' })],
      targetId: (gen) => `btn-alpha-${gen}`,
    });
    expect(replaced.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(replaced.counts.perform).toBe(1);
    expect(replaced.performedIds).toEqual([replaced.tappedId]);
  });

  it('retries distinct buttons sharing a testId in positional rows', async () => {
    const result = await runStaleTap({
      observe: (gen) => [
        listRow(gen, 'alpha', 'Row 1 of 2', { name: 'Save', testId: 'action' }),
        listRow(gen, 'beta', 'Row 2 of 2', { name: 'Cancel', testId: 'action' }),
      ],
      targetId: (gen) => `btn-alpha-${gen}`,
    });
    expect(result.failure).toBeUndefined();
    expect(result.performedIds).toEqual([result.tappedId, `btn-alpha-${result.counts.observe}`]);
  });

  it('follows a uniquely named button with a shared testId across bare row numbers', async () => {
    const result = await runStaleTap({
      observe: (gen, performs) => {
        const alpha = { name: 'Delete Alpha', testId: 'delete' };
        const beta = { name: 'Delete Beta', testId: 'delete' };
        return performs === 0
          ? [listRow(gen, 'alpha', '1', alpha), listRow(gen, 'beta', '2', beta)]
          : [listRow(gen, 'beta', '1', beta), listRow(gen, 'alpha', '2', alpha)];
      },
      targetId: (gen) => `btn-alpha-${gen}`,
    });
    expect(result.failure).toBeUndefined();
    expect(result.performedIds).toEqual([result.tappedId, `btn-alpha-${result.counts.observe}`]);
  });

  it.each([['Item 12', 'Item 13'], ['12/25', '12/26']])('keeps %s as a row name because it has no total', async (first, second) => {
    const result = await runStaleTap({
      observe: (gen, performs) =>
        performs === 0
          ? [listRow(gen, 'alpha', first), listRow(gen, 'beta', second)]
          : [listRow(gen, 'beta', second), listRow(gen, 'alpha', first)],
      targetId: (gen) => `btn-alpha-${gen}`,
    });
    expect(result.failure).toBeUndefined();
    expect(result.performedIds).toEqual([result.tappedId, `btn-alpha-${result.counts.observe}`]);
  });

  it('does not follow a shared testId to a replacement in another numbered row', async () => {
    const result = await runStaleTap({
      observe: (gen, performs) => performs === 0
        ? [
            listRow(gen, 'alpha', 'Row 1 of 2', { name: 'Save', testId: 'action' }),
            listRow(gen, 'beta', 'Row 2 of 2', { name: 'Cancel', testId: 'action' }),
          ]
        : [listRow(gen, 'beta', 'Row 2 of 2', { name: 'Save', testId: 'action' })],
      targetId: (gen) => `btn-alpha-${gen}`,
    });
    expect(result.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(result.performedIds).toEqual([result.tappedId]);
  });

  it.each([['Row 1 of 2', 'Row 2 of 2'], ['Row 1 of 2', 'Row 1 of 2'], ['1', '2']])('stops if the only visible button changes testId from row %s to row %s', async (before, after) => {
    const result = await runStaleTap({
      observe: (gen, performs) => performs === 0
        ? [listRow(gen, 'alpha', before, { testId: 'item-alpha' })]
        : [listRow(gen, 'beta', after, { testId: 'item-beta' })],
      targetId: (gen) => `btn-alpha-${gen}`,
    });
    expect(result.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(result.performedIds).toEqual([result.tappedId]);
  });

  it('fails closed when two rows share a testId and the targeted row disappears', async () => {
    const result = await runStaleTap({
      observe: (gen, performs) =>
        performs > 0
          ? [listRow(gen, 'A', 'Offer A', { name: 'Reserve now', testId: 'reserve-btn' })]
          : [
              listRow(gen, 'A', 'Offer A', { name: 'Reserve now', testId: 'reserve-btn' }),
              listRow(gen, 'B', 'Offer B', { name: 'Reserve now', testId: 'reserve-btn' }),
            ],
      targetId: (gen) => `btn-B-${gen}`,
    });
    expect(result.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(result.counts.perform).toBe(1);
    expect(result.performedIds).toEqual([result.tappedId]);
  });

  it('prevents semantic fallback when twins existed on an earlier look or appear on the fresh observation', async () => {
    const screens: ReadonlyArray<(gen: number, performs: number) => readonly SemanticNode[]> = [
      (gen, performs) => {
        if (performs === 0) return [listRow(gen, 'alpha', 'Inbox', { testId: 'item-alpha' }), listRow(gen, 'beta', 'Archive', { testId: 'item-beta' })];
        if (performs === 1) return [listRow(gen, 'alpha', 'Inbox', { testId: 'item-alpha' })];
        return [listRow(gen, 'beta', 'Inbox', { testId: 'item-beta' }), listRow(gen, 'gamma', 'Archive', { testId: 'item-gamma' })];
      },
      (gen, performs) => {
        if (performs === 0) return [listRow(gen, 'alpha', 'Inbox', { testId: 'item-alpha' })];
        if (performs === 1) return [listRow(gen, 'alpha', 'Inbox', { testId: 'item-alpha' }), listRow(gen, 'beta', 'Archive', { testId: 'item-beta' })];
        return [listRow(gen, 'beta', 'Inbox', { testId: 'item-beta' })];
      },
      (gen, performs) => {
        if (performs === 0) return [listRow(gen, 'alpha', 'Inbox', { testId: 'item-alpha' })];
        if (performs === 1) return [listRow(gen, 'alpha', 'Archive', { testId: 'item-alpha' })];
        return [listRow(gen, 'beta', 'Inbox', { testId: 'item-beta' }), listRow(gen, 'alpha', 'Archive', { testId: 'item-alpha-v2' })];
      },
    ];
    for (const observe of screens) {
      const result = await runStaleTap({ observe, targetId: (gen) => `btn-alpha-${gen}`, staleCount: 2 });
      expect(result.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
      expect(result.counts.perform).toBe(2);
      expect(result.performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);
    }
  });

  it('preserves a unique testId acquired during an earlier stale retry when the control moves containers', async () => {
    const result = await runStaleTap({
      observe: (gen, performs) => {
        if (performs === 0) return [listRow(gen, 'alpha', 'Inbox')];
        if (performs === 1) return [listRow(gen, 'alpha', 'Inbox', { testId: 'item-alpha' })];
        return [listRow(gen, 'beta', 'Inbox', { testId: 'item-beta' }), listRow(gen, 'alpha', 'Archive', { testId: 'item-alpha' })];
      },
      targetId: (gen) => `btn-alpha-${gen}`,
      staleCount: 2,
    });
    expect(result.failure).toBeUndefined();
    expect(result.counts.perform).toBe(3);
    expect(result.performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);
  });

  it("remembers another control's testId across retries so it cannot authorize a cross-container match", async () => {
    const shared = await runStaleTap({
      observe: (gen, performs) => {
        if (performs === 0) return [listRow(gen, 'alpha', 'Inbox', { testId: 'open-btn' }), listRow(gen, 'beta', 'Archive', { testId: 'open-btn' })];
        if (performs === 1) return [listRow(gen, 'alpha', 'Inbox', { testId: 'open-btn' })];
        return [listRow(gen, 'beta', 'Archive', { testId: 'open-btn' })];
      },
      targetId: (gen) => `btn-alpha-${gen}`,
      staleCount: 2,
    });
    expect(shared.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(shared.counts.perform).toBe(2);
    expect(shared.performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);

    const acquired = await runStaleTap({
      observe: (gen, performs) => {
        if (performs === 0) return [
          listRow(gen, 'alpha', 'Inbox'),
          listRow(gen, 'beta', 'Archive', { testId: 'open-btn' }),
          listRow(gen, 'charlie', 'Spam', { testId: 'open-btn' }),
          listRow(gen, 'delta', 'Drafts', { testId: 'other' }),
        ];
        if (performs === 1) return [listRow(gen, 'alpha', 'Inbox', { testId: 'open-btn' }), listRow(gen, 'delta', 'Drafts', { testId: 'other' })];
        return [listRow(gen, 'beta', 'Archive', { testId: 'open-btn' }), listRow(gen, 'delta', 'Drafts', { testId: 'other' })];
      },
      targetId: (gen) => `btn-alpha-${gen}`,
      staleCount: 2,
    });
    expect(acquired.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(acquired.counts.perform).toBe(2);
    expect(acquired.performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);
  });

  it('still relocates uncontained buttons with distinct names sharing a testId or exact minted testIds', async () => {
    const distinctNames = await runStaleTap({
      observe: (gen) => [
        { ref: { id: `save-${gen}`, revision: '' }, role: 'button', name: 'Save', testId: 'action' },
        { ref: { id: `cancel-${gen}`, revision: '' }, role: 'button', name: 'Cancel', testId: 'action' },
      ],
      targetId: (gen) => `save-${gen}`,
    });
    expect(distinctNames.failure).toBeUndefined();
    expect(distinctNames.counts.perform).toBe(2);
    expect(distinctNames.performedIds).toEqual([distinctNames.tappedId, `save-${distinctNames.counts.observe}`]);

    const minted = await runStaleTap({
      observe: (gen) => [
        { ref: { id: `del-1-${gen}`, revision: '' }, role: 'button', testId: 'delete-a1b2c3d4' },
        { ref: { id: `del-2-${gen}`, revision: '' }, role: 'button', testId: 'delete-d4c3b2a1' },
      ],
      targetId: (gen) => `del-1-${gen}`,
    });
    expect(minted.failure).toBeUndefined();
    expect(minted.counts.perform).toBe(2);
    expect(minted.performedIds).toEqual([minted.tappedId, `del-1-${minted.counts.observe}`]);
  });

  it('falls back globally when a no-testId control changes container label only if it never had twins', async () => {
    const unique = await runStaleTap({
      observe: (gen, performs) => [
        {
          ref: { id: `dialog-${gen}`, revision: '' },
          role: 'dialog',
          children: [
            { ref: { id: `title-${gen}`, revision: '' }, role: 'text', text: performs > 0 ? 'Results' : 'Loading...' },
            { ref: { id: `save-${gen}`, revision: '' }, role: 'button', name: 'Save' },
          ],
        },
      ],
      targetId: (gen) => `save-${gen}`,
    });
    expect(unique.failure).toBeUndefined();
    expect(unique.counts.perform).toBe(2);
    expect(unique.performedIds).toEqual([unique.tappedId, `save-${unique.counts.observe}`]);

    const previouslyTwinned = await runStaleTap({
      observe: (gen, performs) => {
        if (performs === 0) return [listRow(gen, 'alpha', 'Inbox'), listRow(gen, 'beta', 'Archive')];
        if (performs === 1) return [listRow(gen, 'alpha', 'Inbox')];
        return [listRow(gen, 'beta', 'Archive')];
      },
      targetId: (gen) => `btn-alpha-${gen}`,
      staleCount: 2,
    });
    expect(previouslyTwinned.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(previouslyTwinned.counts.perform).toBe(2);
    expect(previouslyTwinned.performedIds.every((id) => id.startsWith('btn-alpha-'))).toBe(true);
  });

  it('stops when a previously unique testId becomes globally ambiguous instead of falling back to the old container', async () => {
    const duplicated = await runStaleTap({
      observe: (gen, performs) =>
        performs > 0
          ? [
              listRow(gen, 'other', 'Offer A', { testId: 'item-other' }),
              listRow(gen, 'dup1', 'Offer B', { testId: 'item-alpha' }),
              listRow(gen, 'dup2', 'Offer C', { testId: 'item-alpha' }),
            ]
          : [listRow(gen, 'alpha', 'Offer A', { testId: 'item-alpha' })],
      targetId: (gen) => `btn-alpha-${gen}`,
    });
    expect(duplicated.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(duplicated.counts.perform).toBe(1);
    expect(duplicated.performedIds).toEqual([duplicated.tappedId]);

    const sharedRaw = await runStaleTap({
      observe: (gen, performs) =>
        performs > 0
          ? [listRow(gen, 'gamma', 'Inbox', { name: 'Open', testId: 'action' }), listRow(gen, 'alpha', 'Archive', { name: 'Open', testId: 'action' })]
          : [listRow(gen, 'alpha', 'Inbox', { name: 'Open', testId: 'action' }), listRow(gen, 'beta', 'Archive', { name: 'Cancel', testId: 'action' })],
      targetId: (gen) => `btn-alpha-${gen}`,
    });
    expect(sharedRaw.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(sharedRaw.counts.perform).toBe(1);
    expect(sharedRaw.performedIds).toEqual([sharedRaw.tappedId]);
  });

  it('rejects positional row labels with or without totals when controls have no unique testId', async () => {
    const plain = (row: SemanticNode): SemanticNode => row;
    const withMenu = (row: SemanticNode): SemanticNode => ({
      ...row,
      children: [...row.children!, { ref: { id: `more-${row.ref.id}`, revision: '' }, role: 'button', name: 'More' }],
    });
    for (const [first, second, shape] of [
      ['1', '2', plain],
      ['1st', '2nd', plain],
      ['Rank 1', 'Rank 2', plain],
      ['Rank 1', 'Rank 2', withMenu],
      ['Row 1 of 2', 'Row 2 of 2', plain],
      ['Row 1 of 2', 'Row 2 of 2', withMenu],
      ['1st of 2', '2nd of 2', plain],
      ['Row 1 of 1,000', 'Row 2 of 1,000', plain],
      ['Row 1/2', 'Row 2/2', plain],
      ['Item 1 of 2', 'Item 2 of 2', plain],
    ] as const) {
      const result = await runStaleTap({
        observe: (gen, performs) =>
          performs > 0
            ? [shape(listRow(gen, 'beta', first)), shape(listRow(gen, 'alpha', second))]
            : [shape(listRow(gen, 'alpha', first)), shape(listRow(gen, 'beta', second))],
        targetId: (gen) => `btn-alpha-${gen}`,
      });
      expect(result.failure, first).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
      expect(result.counts.perform, first).toBe(1);
      expect(result.performedIds, first).toEqual([result.tappedId]);
    }
  });

  describe('proof that a numbered row is still the same row', () => {
    const firstRow = 'Row 1 of 2';
    const secondRow = 'Row 2 of 2';
    const sharedId = 'action';
    interface Item { readonly key: string; readonly label: string; readonly name: string; readonly testId?: string; readonly rowName?: string }
    const rowsOf = (gen: number, items: readonly Item[]): SemanticNode[] => items.map(({ key, label, name, testId, rowName }) => ({
      ...listRow(gen, key, label, { name, ...(testId === undefined ? {} : { testId }) }),
      ...(rowName === undefined ? {} : { name: rowName }),
    }));
    const tapAlpha = (before: readonly Item[], after: readonly Item[]) => runStaleTap({
      observe: (gen, performs) => rowsOf(gen, performs === 0 ? before : after),
      targetId: (gen) => `btn-alpha-${gen}`,
    });
    const expectRetry = (result: Awaited<ReturnType<typeof runStaleTap>>) => {
      expect(result.failure).toBeUndefined();
      expect(result.performedIds).toEqual([result.tappedId, `btn-alpha-${result.counts.observe}`]);
    };
    const expectStop = (result: Awaited<ReturnType<typeof runStaleTap>>) => {
      expect(result.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
      expect(result.performedIds).toEqual([result.tappedId]);
    };
    const alpha: Item = { key: 'alpha', label: firstRow, name: 'Open' };
    const beta: Item = { key: 'beta', label: secondRow, name: 'Open' };
    const shared = { testId: sharedId };

    it.each([
      { ids: 'no test ID', extra: {}, labels: [firstRow, secondRow] },
      { ids: 'a shared test ID', extra: shared, labels: [firstRow, secondRow] },
      { ids: 'no test ID', extra: {}, labels: ['1', '2'] },
      { ids: 'a shared test ID', extra: shared, labels: ['1', '2'] },
    ])('stops when another row replaces the only visible one ($ids, $labels)', async ({ extra, labels }) => {
      expectStop(await tapAlpha([{ ...alpha, ...extra, label: labels[0]! }], [{ ...beta, ...extra, label: labels[1]! }]));
    });

    it.each([{ ids: 'no test ID', extra: {} }, { ids: 'a shared test ID', extra: shared }])('stops when a new row shows the name the tapped button had ($ids)', async ({ extra }) => {
      expectStop(await tapAlpha([{ ...alpha, ...extra }], [{ ...alpha, ...extra, name: 'Close' }, { ...beta, ...extra }]));
    });

    it('retries the only visible row when it did not move', async () => {
      expectRetry(await tapAlpha([alpha], [alpha]));
    });

    it('follows its own test ID when a new row pushes the only visible one down', async () => {
      const ownId = { ...alpha, testId: 'item-alpha' };
      expectRetry(await tapAlpha([ownId], [{ ...beta, label: firstRow, testId: 'item-beta' }, { ...ownId, label: secondRow }]));
    });

    it('stops when a neighbour with the same test ID takes over the row and the name', async () => {
      const retry = { ...beta, ...shared, name: 'Retry' };
      expectStop(await tapAlpha([{ ...alpha, ...shared }, retry], [{ ...retry, label: firstRow, name: 'Open' }]));
    });

    it.each([
      { change: 'leaves', neighbours: [] },
      { change: 'renames its button', neighbours: [{ ...beta, ...shared, label: '2', name: 'Restore Beta' }] },
    ])('retries a uniquely named button in a plain numbered row when a neighbour $change', async ({ neighbours }) => {
      const tapped = { ...alpha, ...shared, label: '1', name: 'Delete Alpha' };
      expectRetry(await tapAlpha([tapped, { ...beta, ...shared, label: '2', name: 'Delete Beta' }], [tapped, ...neighbours]));
    });

    describe('rows with their own test IDs', () => {
      const row = (gen: number, key: string, label: string, name: string, button: string): SemanticNode => ({
        ...listRow(gen, key, label, { name: button, testId: sharedId }),
        name,
        testId: `order-${key}`,
      });

      it('retries when the row name changes', async () => {
        expectRetry(await runStaleTap({
          observe: (gen, performs) => [
            row(gen, 'alpha', firstRow, performs === 0 ? 'Order Alpha' : 'Order Alpha, paid', 'Open'),
            row(gen, 'beta', secondRow, 'Order Beta', 'Cancel'),
          ],
          targetId: (gen) => `btn-alpha-${gen}`,
        }));
      });

      it('stops when a neighbour takes over the row and the button name', async () => {
        expectStop(await runStaleTap({
          observe: (gen, performs) => performs === 0
            ? [row(gen, 'alpha', firstRow, 'Order Alpha', 'Open'), row(gen, 'beta', secondRow, 'Order Beta', 'Cancel')]
            : [row(gen, 'beta', firstRow, 'Order Beta', 'Open')],
          targetId: (gen) => `btn-alpha-${gen}`,
        }));
      });
    });

    it('retries next to a new row when the earlier neighbours are unchanged', async () => {
      const items = [{ ...alpha, ...shared, label: 'Row 1 of 3' }, { ...beta, ...shared, label: 'Row 2 of 3', name: 'Cancel' }];
      expectRetry(await tapAlpha(items, [...items, { key: 'gamma', label: 'Row 3 of 3', name: 'Cancel', ...shared }]));
    });

    describe.each([[firstRow, secondRow], ['1', '2']])('test IDs in rows %s and %s', (first, second) => {
      const named = (alphaId: string, betaId: string): Item[] => [
        { key: 'alpha', label: first, name: 'Delete Alpha', testId: alphaId },
        { key: 'beta', label: second, name: 'Delete Beta', testId: betaId },
      ];

      it('retries by a unique name when every render makes new test IDs', async () => {
        expectRetry(await tapAlpha(named('r1', 'r2'), named('r3', 'r4')));
      });

      it('retries with new test IDs next to a page button that keeps its own', async () => {
        const refresh = (gen: number): SemanticNode => ({ ref: { id: `refresh-${gen}`, revision: '' }, role: 'button', name: 'Refresh', testId: 'refresh' });
        expectRetry(await runStaleTap({
          observe: (gen, performs) => [refresh(gen), ...rowsOf(gen, performs === 0 ? named('r1', 'r2') : named('r3', 'r4'))],
          targetId: (gen) => `btn-alpha-${gen}`,
        }));
      });

      it('stops when only the tapped button has a new test ID', async () => {
        expectStop(await tapAlpha(named('r1', 'r2'), named('r3', 'r2')));
      });

      it('stops when every test ID disappears', async () => {
        const withoutIds = named('r1', 'r2').map(({ testId: _testId, ...item }) => item);
        expectStop(await tapAlpha(named('r1', 'r2'), withoutIds));
      });

      it('follows its own test ID when its neighbour leaves', async () => {
        const [a] = named('r1', 'r2');
        expectRetry(await tapAlpha(named('r1', 'r2'), [{ ...a!, label: second }]));
      });

      it('stops when the tapped button kept its test ID but moved and changed its name', async () => {
        const [a, b] = named('r1', 'r2');
        const moved = { ...a!, label: second, name: 'Restore Alpha' };
        expectStop(await tapAlpha([a!, b!], [{ key: 'gamma', label: first, name: a!.name, testId: 'r3' }, moved]));
      });

      it('stops when the new test ID belonged to a neighbour', async () => {
        expectStop(await tapAlpha(named('r1', 'r2'), named('r2', 'r4')));
      });

      it('stops when new test IDs come with a move', async () => {
        const [a, b] = named('r3', 'r4');
        expectStop(await tapAlpha(named('r1', 'r2'), [{ ...b!, label: first }, { ...a!, label: second }]));
      });

      it('stops when new test IDs come on buttons with the same name', async () => {
        const twins = (ids: readonly string[]): Item[] => [{ ...alpha, label: first, testId: ids[0]! }, { ...beta, label: second, testId: ids[1]! }];
        expectStop(await tapAlpha(twins(['r1', 'r2']), twins(['r3', 'r4'])));
      });
    });

    describe('rows with their own names', () => {
      const orders = (alphaName: string, betaName: string): Item[] => [{ ...alpha, rowName: alphaName }, { ...beta, rowName: betaName }];

      it('retries when the named row did not move', async () => {
        const items = orders('Order Alpha', 'Order Beta');
        expectRetry(await tapAlpha(items, items));
      });

      it('stops when a row with another name and test ID replaces the only visible one', async () => {
        const [a, b] = orders('Order Alpha', 'Order Beta');
        expectStop(await tapAlpha([{ ...a!, testId: 'item-alpha' }], [{ ...b!, label: firstRow, testId: 'item-beta' }]));
      });

      it('stops when a row with the same name but another test ID replaces the only visible one', async () => {
        const [a, b] = orders('Order', 'Order');
        expectStop(await tapAlpha([{ ...a!, testId: 'item-alpha' }], [{ ...b!, label: firstRow, testId: 'item-beta' }]));
      });

      it.each([{ ids: 'no test ID', extra: {}, label: firstRow }, { ids: 'a shared test ID', extra: shared, label: '1' }])('stops when a row with another name replaces the only visible one ($ids)', async ({ extra, label }) => {
        const [a, b] = orders('Order Alpha', 'Order Beta');
        expectStop(await tapAlpha([{ ...a!, ...extra, label }], [{ ...b!, ...extra, label }]));
      });

      it('retries the only visible named row when it did not move', async () => {
        const [a] = orders('Order Alpha', 'Order Beta');
        expectRetry(await tapAlpha([a!], [a!]));
      });

      it('follows a uniquely named button when the names of plain numbered rows go by place', async () => {
        const place = (item: Item, index: number): Item => ({ ...item, label: String(index + 1), rowName: index === 0 ? 'Top order' : 'Next order' });
        const items: Item[] = [{ ...alpha, name: 'Delete Alpha' }, { ...beta, name: 'Delete Beta' }];
        expectRetry(await tapAlpha(items.map(place), items.toReversed().map(place)));
      });

      it.each([
        ['its own name', 'Order Alpha', 'Order Beta'],
        ['a name every row has', 'Order', 'Order'],
      ])('stops when another row took its place and the row has %s', async (_kind, alphaName, betaName) => {
        const [a, b] = orders(alphaName, betaName);
        expectStop(await tapAlpha([a!, b!], [{ ...b!, label: firstRow }, { ...a!, label: secondRow }]));
      });
    });

    it.each([
      ['Row 1,000', 'Row 1,001'],
      ['Row 1 000', 'Row 1 001'],
      ['Row 1 of 10 000', 'Row 2 of 10 000'],
      ['Row 1 of 10\u202f000', 'Row 2 of 10\u202f000'],
      ['Row 1 of 10.000', 'Row 2 of 10.000'],
      ['Row 1 of 2:', 'Row 2 of 2:'],
      ['Row 1:', 'Row 2:'],
      ['Result 1 of 2', 'Result 2 of 2'],
      ['Slide 1 of 3', 'Slide 2 of 3'],
      ['Card 1 of 2', 'Card 2 of 2'],
      ['Card 1/2', 'Card 2/2'],
    ])('stops when rows labelled %s and %s swap', async (first, second) => {
      expectStop(await tapAlpha(
        [{ ...alpha, label: first }, { ...beta, label: second }],
        [{ ...beta, label: first }, { ...alpha, label: second }],
      ));
    });

    it.each([['Due 12/25', 'Due 12/26'], ['Best of 2024', 'Best of 2025'], ['Order 1000', 'Order 1001'], ['1,250', '1,300'], ['0.125', '0.250']])('follows moved rows named %s and %s', async (first, second) => {
      const items = [{ ...alpha, label: first }, { ...beta, label: second }];
      expectRetry(await tapAlpha(items, items.toReversed()));
    });
  });

  describe('a count that is not a list row number', () => {
    const buttonName = 'Next';
    const holder = (gen: number, key: string, role: string, count: string, name?: string): SemanticNode => ({
      ...listRow(gen, key, count, { name: buttonName }),
      role,
      ...(name === undefined ? {} : { name }),
    });

    it.each(['dialog', 'region', 'group', 'tabpanel', 'article'])('retries in a remounted %s that starts with its progress', async (role) => {
      const result = await runStaleTap({
        observe: (gen) => [
          holder(gen, 'alpha', role, '1 of 3'),
          { ref: { id: `page-${gen}`, revision: '' }, role: 'button', name: buttonName },
        ],
        targetId: (gen) => `btn-alpha-${gen}`,
      });
      expect(result.failure).toBeUndefined();
      expect(result.performedIds).toEqual([result.tappedId, `btn-alpha-${result.counts.observe}`]);
    });

    it('retries in the same carousel when each one shows its progress', async () => {
      const result = await runStaleTap({
        observe: (gen) => [
          holder(gen, 'alpha', 'region', '1 of 3', 'Related products'),
          holder(gen, 'beta', 'region', '1 of 5', 'Popular products'),
        ],
        targetId: (gen) => `btn-alpha-${gen}`,
      });
      expect(result.failure).toBeUndefined();
      expect(result.performedIds).toEqual([result.tappedId, `btn-alpha-${result.counts.observe}`]);
    });

    it('follows a named row whose first cell shows its progress', async () => {
      const cells = (gen: number, key: string, count: string, name: string): SemanticNode => {
        const row = holder(gen, key, 'row', count, name);
        return {
          ...row,
          children: row.children!.map((child) => ({ ref: { id: `cell-${child.ref.id}`, revision: '' }, role: 'group', children: [child] })),
        };
      };
      const result = await runStaleTap({
        observe: (gen, performs) => {
          const rows = [cells(gen, 'alpha', '1 of 3', 'Order Alpha'), cells(gen, 'beta', '2 of 3', 'Order Beta')];
          return performs === 0 ? rows : rows.toReversed();
        },
        targetId: (gen) => `btn-alpha-${gen}`,
      });
      expect(result.failure).toBeUndefined();
      expect(result.performedIds).toEqual([result.tappedId, `btn-alpha-${result.counts.observe}`]);
    });

    describe('a numbered row whose button sits in a named group', () => {
      const groupName = 'Actions';
      const firstCount = 'Row 1 of 2';
      const secondCount = 'Row 2 of 2';
      const groupedRow = (gen: number, key: string, count: string, name?: string): SemanticNode => {
        const row = holder(gen, key, 'listitem', count, name);
        const [label, button] = row.children!;
        return {
          ...row,
          children: [label!, { ref: { id: `actions-${key}-${gen}`, revision: '' }, role: 'group', name: groupName, children: [button!] }],
        };
      };

      it('retries when the row has its own name', async () => {
        const result = await runStaleTap({
          observe: (gen) => [groupedRow(gen, 'alpha', firstCount, 'Order Alpha'), groupedRow(gen, 'beta', secondCount, 'Order Beta')],
          targetId: (gen) => `btn-alpha-${gen}`,
        });
        expect(result.failure).toBeUndefined();
        expect(result.performedIds).toEqual([result.tappedId, `btn-alpha-${result.counts.observe}`]);
      });

      it.each([
        { kind: 'its own name', alpha: () => 'Order Alpha', beta: () => 'Order Beta' },
        { kind: 'a name every row has', alpha: () => 'Order', beta: () => 'Order' },
        { kind: 'a name read from its content', alpha: (count: string) => `${count} ${buttonName}`, beta: (count: string) => `${count} ${buttonName}` },
        { kind: 'no name', alpha: () => undefined, beta: () => undefined },
      ])('never taps the row that took its place when the row has $kind', async ({ alpha, beta }) => {
        const result = await runStaleTap({
          observe: (gen, performs) => performs === 0
            ? [groupedRow(gen, 'alpha', firstCount, alpha(firstCount)), groupedRow(gen, 'beta', secondCount, beta(secondCount))]
            : [groupedRow(gen, 'beta', firstCount, beta(firstCount)), groupedRow(gen, 'alpha', secondCount, alpha(secondCount))],
          targetId: (gen) => `btn-alpha-${gen}`,
        });
        expect(result.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
        expect(result.performedIds).toEqual([result.tappedId]);
      });
    });

    it.each(['article', 'group', 'region'])('follows a reordered %s card by its count', async (role) => {
      const result = await runStaleTap({
        observe: (gen, performs) => {
          const cards = [holder(gen, 'alpha', role, '3 of 5'), holder(gen, 'beta', role, '4 of 5')];
          return performs === 0 ? cards : cards.toReversed();
        },
        targetId: (gen) => `btn-alpha-${gen}`,
      });
      expect(result.failure).toBeUndefined();
      expect(result.performedIds).toEqual([result.tappedId, `btn-alpha-${result.counts.observe}`]);
    });

    it.each([['listitem', '1 of 2', '2 of 2'], ['row', '1 of 2', '2 of 2'], ['article', 'Item 1 of 2', 'Item 2 of 2']])('still stops in a reordered %s numbered %s', async (role, first, second) => {
      const result = await runStaleTap({
        observe: (gen, performs) => performs === 0
          ? [holder(gen, 'alpha', role, first), holder(gen, 'beta', role, second)]
          : [holder(gen, 'beta', role, first), holder(gen, 'alpha', role, second)],
        targetId: (gen) => `btn-alpha-${gen}`,
      });
      expect(result.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
      expect(result.performedIds).toEqual([result.tappedId]);
    });
  });
});
