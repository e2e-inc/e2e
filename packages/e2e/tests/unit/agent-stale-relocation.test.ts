/**
 * An agent action on a node the engine reports stale: re-found and retried
 * only when the engine says the action may be retried (`retryable`), never
 * when it says the action must not repeat.
 */

import { describe, expect, it } from 'vitest';
import { defineEngine, EngineError, LOCATOR_ACTION_KINDS } from '@e2e-dev/core/lib/engine/index';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { snapshot } from '../helpers/snapshot.ts';

/** An engine whose first tap is `NODE_STALE` with `retryable`, and whose second observation mounts a fresh node id. */
function staleOnce(retryable: boolean) {
  const counts = { observe: 0, perform: 0 };
  const performedIds: string[] = [];
  const engine = defineEngine({
    name: 'fake',
    version: '1',
    platform: 'custom',
    start: startWith({
      observe: async () => {
        counts.observe += 1;
        return snapshot([{ ref: { id: `save-${counts.observe}`, revision: '' }, role: 'button', name: 'Save' }]);
      },
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async (ref) => {
        counts.perform += 1;
        performedIds.push(ref.id);
        if (counts.perform === 1) throw new EngineError('NODE_STALE', 'the row remounted', { retryable });
      },
    }),
  });
  return { engine, counts, performedIds };
}

/** Runs one agent step that observes and taps the current `save` node, keeping what the tap threw. */
async function tapSave(
  { engine, counts }: ReturnType<typeof staleOnce>,
): Promise<{ readonly failure: unknown; readonly tappedId: string }> {
  let failure: unknown;
  let tappedId = '';
  const executor: StepExecutor = {
    name: 'test',
    async runStep(context) {
      await context.observe();
      tappedId = `save-${counts.observe}`;
      await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
        failure = cause;
      });
      return { status: 'passed', summary: 'tapped' };
    },
  };
  const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
  await fixtures.agent.act('tap save');
  return { failure, tappedId };
}

describe('agent action on a stale node', () => {
  it('re-finds the node and retries when the engine says the action may be retried', async () => {
    const fake = staleOnce(true);
    const { failure, tappedId } = await tapSave(fake);
    expect(failure).toBeUndefined();
    expect(fake.counts.perform).toBe(2);
    expect(fake.performedIds).toEqual([tappedId, `save-${fake.counts.observe}`]);
    expect(fake.performedIds[1]).not.toBe(fake.performedIds[0]);
  });

  it('neither re-finds the node nor retries when the engine says the action must not repeat', async () => {
    const fake = staleOnce(false);
    const { failure, tappedId } = await tapSave(fake);
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND', cause: { code: 'NODE_STALE', message: 'the row remounted' } });
    expect(fake.counts.perform).toBe(1);
    expect(fake.performedIds).toEqual([tappedId]);
    // No extra observation after the one that produced `tappedId`.
    expect(`save-${fake.counts.observe}`).toBe(tappedId);
  });

  it('re-finds a repeated control by its container when a layout shift makes the first tap stale', async () => {
    const counts = { observe: 0, perform: 0 };
    const performedIds: string[] = [];
    const row = (gen: number, offer: string) => ({
      ref: { id: `row-${offer}-${gen}`, revision: '' },
      role: 'listitem',
      children: [
        { ref: { id: `label-${offer}-${gen}`, revision: '' }, role: 'text', text: `Offer ${offer}` },
        { ref: { id: `btn-${offer}-${gen}`, revision: '' }, role: 'button', name: 'Reserve now' },
      ],
    });
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () => {
          counts.observe += 1;
          const gen = counts.observe;
          const shifted = counts.perform > 0;
          const rows = shifted ? [row(gen, 'C'), row(gen, 'B'), row(gen, 'A')] : [row(gen, 'A'), row(gen, 'B'), row(gen, 'C')];
          const extra = shifted ? [{ ref: { id: `chat-${gen}`, revision: '' }, role: 'text', text: 'Chat with us' }] : [];
          return snapshot([...extra, ...rows]);
        },
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          counts.perform += 1;
          performedIds.push(ref.id);
          if (counts.perform === 1) throw new EngineError('NODE_STALE', 'shifted under pointer', { retryable: true });
        },
      }),
    });
    let failure: unknown;
    let tappedId = '';
    const executor: StepExecutor = {
      name: 'test',
      async runStep(context) {
        await context.observe();
        tappedId = `btn-B-${counts.observe}`;
        await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
          failure = cause;
        });
        return { status: 'passed', summary: 'reserved' };
      },
    };
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
    await fixtures.agent.act('reserve offer B');
    expect(failure).toBeUndefined();
    expect(counts.perform).toBe(2);
    expect(performedIds).toEqual([tappedId, `btn-B-${counts.observe}`]);
    expect(performedIds[1]).not.toBe(performedIds[0]);
  });

  it('re-finds an uncontained twin by position when the count holds, and fails closed when a twin vanishes', async () => {
    const run = async (secondCount: number) => {
      const counts = { observe: 0, perform: 0 };
      const performedIds: string[] = [];
      const engine = defineEngine({
        name: 'fake',
        version: '1',
        platform: 'custom',
        start: startWith({
          observe: async () => {
            counts.observe += 1;
            const gen = counts.observe;
            const total = counts.perform > 0 ? secondCount : 3;
            return snapshot(
              Array.from({ length: total }, (_, index) => ({
                ref: { id: `add-${index}-${gen}`, revision: '' },
                role: 'button',
                name: 'Add',
              })),
            );
          },
          actions: { kinds: LOCATOR_ACTION_KINDS },
          perform: async (ref) => {
            counts.perform += 1;
            performedIds.push(ref.id);
            if (counts.perform === 1) throw new EngineError('NODE_STALE', 'shifted under pointer', { retryable: true });
          },
        }),
      });
      let failure: unknown;
      let tappedId = '';
      const executor: StepExecutor = {
        name: 'test',
        async runStep(context) {
          await context.observe();
          tappedId = `add-1-${counts.observe}`;
          await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
            failure = cause;
          });
          return { status: 'passed', summary: 'added' };
        },
      };
      const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
      await fixtures.agent.act('tap second add');
      return { failure, counts, performedIds, tappedId };
    };

    const held = await run(3);
    expect(held.failure).toBeUndefined();
    expect(held.performedIds).toEqual([held.tappedId, `add-1-${held.counts.observe}`]);
    expect(held.performedIds[1]).not.toBe(held.performedIds[0]);

    const shrank = await run(2);
    expect(shrank.failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(shrank.counts.perform).toBe(1);
  });
});
