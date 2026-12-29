import { describe, expect, it } from 'vitest';
import { EngineError, resolveExpression, type SemanticNode } from '@e2e-dev/core/lib/engine/index';
import { expect as expectFixture } from '../../src/expect/index.ts';
import { useFakeTime } from '../helpers/fake-time.ts';
import { gate } from '../helpers/gate.ts';
import { screenOver } from '../helpers/screen-over.ts';
import { snapshot } from '../helpers/snapshot.ts';

useFakeTime();

const consent: SemanticNode = { ref: { id: 'consent', revision: '' }, role: 'button', name: 'Accept' };
const submit: SemanticNode = { ref: { id: 'submit', revision: '' }, role: 'button', name: 'Submit' };

async function checkout() {
  let overlay = true;
  const taps: string[] = [];
  const nodes = () => overlay ? [consent, submit] : [submit];
  const { screen } = await screenOver({
    locate: (expression) => resolveExpression(expression, nodes()),
    observe: () => snapshot(nodes()),
    perform: (ref) => {
      if (ref.id === 'submit' && overlay) throw new Error('Consent still covers Submit');
      taps.push(ref.id);
      overlay = ref.id === 'submit';
    },
    timeoutMs: 1_000,
  });
  return { screen, accept: screen.getByRole('button', 'Accept'), order: screen.getByRole('button', 'Submit'), taps };
}

describe('screen.addHandler', () => {
  it('dismisses a recurring overlay before actions and assertions, leaving immediate reads and removal under test control', async () => {
    const { screen, accept, order, taps } = await checkout();
    const remove = screen.addHandler(accept, (button) => button.tap());
    expect(await accept.isVisible()).toBe(true);
    await order.tap();
    await expect(expectFixture(screen.getByRole('button')).toHaveCount(1)).resolves.toBeUndefined();
    remove();
    await order.tap();
    await expectFixture(order).toBeVisible();
    expect(await accept.isVisible()).toBe(true);
    expect(taps).toEqual(['consent', 'submit', 'consent', 'submit']);
  });

  it.each(['tap', 'waitFor', 'expect', 'missing frame'] as const)('handles an overlay that appears during a %s retry', async (operation) => {
    let nodes: SemanticNode[] = [];
    const { screen } = await screenOver({
      locate: (expression) => {
        const matches = resolveExpression(expression, nodes);
        if (resolveExpression(expression, [submit]).length > 0) {
          if (nodes.length === 0) nodes = [consent];
          if (operation === 'missing frame' && nodes.includes(consent)) {
            throw new EngineError('FRAME_NOT_FOUND', 'checkout frame missing', { retryable: true });
          }
        }
        return matches;
      },
      observe: () => snapshot(nodes),
      perform: (ref) => { nodes = ref.id === 'consent' ? [submit] : []; },
      timeoutMs: 1_000,
    });
    screen.addHandler(screen.getByRole('button', 'Accept'), (button) => button.tap());
    const order = screen.getByRole('button', 'Submit');
    const action = operation === 'missing frame' ? 'tap' : operation;
    const ready = action === 'expect' ? expectFixture(order).toBeVisible() : order[action]();
    await expect(ready).resolves.toBeUndefined();
    expect(await order.isVisible()).toBe(action !== 'tap');
  });

  it('ignores hidden triggers and waits for a dismissed overlay to disappear before continuing', async () => {
    let visible = true;
    const nodes = () => [submit, { ...consent, states: { hidden: !visible } }];
    const { screen } = await screenOver({
      locate: (expression) => resolveExpression(expression, nodes()),
      observe: () => snapshot(nodes()),
      perform: () => { expect(visible).toBe(false); },
      timeoutMs: 1_000,
    });
    let handled = 0;
    screen.addHandler(screen.getByRole('button', 'Accept'), () => {
      handled++;
      setTimeout(() => { visible = false; }, 50);
    });
    await screen.getByRole('button', 'Submit').tap();
    await expectFixture(screen.getByRole('button', 'Accept')).toBeHidden();
    expect(handled).toBe(1);
  });

  it('shares a running dismissal across concurrent checks without reentering it from the callback', async () => {
    const { screen, accept, order, taps } = await checkout();
    screen.addHandler(accept, async () => {
      await expectFixture(accept).toBeVisible();
      await accept.tap();
    });
    await Promise.all([expectFixture(accept).toBeHidden(), expectFixture(order).toBeVisible()]);
    expect(taps).toEqual(['consent']);
  });

  it('keeps an in-flight dismissal blocking other input after it unregisters itself', async () => {
    const { screen, accept, order, taps } = await checkout();
    const entered = gate();
    const resume = gate();
    const remove = screen.addHandler(accept, async (button) => {
      remove();
      entered.open();
      await resume.promise;
      await button.tap();
    });
    const dismissal = expectFixture(accept).toBeHidden();
    await Promise.race([entered.promise, dismissal]);
    try {
      await expect(order.tap({ timeout: 100 })).rejects.toMatchObject({
        code: 'ACTION_FAILED', message: expect.stringContaining('handler'),
      });
    } finally {
      resume.open();
      await dismissal;
    }
    expect(taps).toEqual(['consent']);
  });

  it('propagates a handler failure without dispatching the blocked action and lets later calls recover', async () => {
    const { screen, accept, order, taps } = await checkout();
    const failure = new Error('Consent refused');
    const remove = screen.addHandler(accept, () => { throw failure; });
    await expect(order.tap()).rejects.toBe(failure);
    remove();
    await accept.tap();
    expect(taps).toEqual(['consent']);
  });

  it('waits for the overlay to hide within the triggering action timeout and never clicks through it', async () => {
    const { screen, accept, order, taps } = await checkout();
    let calls = 0;
    screen.addHandler(accept, () => { calls++; });
    const started = Date.now();
    await expect(order.tap({ timeout: 250 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('Accept') });
    expect(Date.now() - started).toBe(250);
    expect(calls).toBe(1);
    expect(taps).toEqual([]);
  });

  it('bounds a pending handler by the assertion timeout and refuses its late input', async () => {
    const { screen, accept, order, taps } = await checkout();
    const resume = gate();
    let late: Promise<void> | undefined;
    screen.addHandler(accept, () => {
      late = resume.promise.then(() => accept.tap());
      return late;
    });
    await expect(expectFixture(order).toBeVisible({ timeout: 100 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    resume.open();
    await expect(late).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(taps).toEqual([]);
  });
});
