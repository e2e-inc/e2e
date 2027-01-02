import { describe, expect, it, vi } from 'vitest';
import { EngineError, resolveExpression, type SemanticNode } from '@e2e-dev/core/lib/engine/index';
import { sleep, withTimeout } from '@e2e-dev/core/lib/internal/time';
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

  async function scrollPastConsent(expire: boolean) {
    let nodes = [submit];
    const { screen } = await screenOver({
      locate: (expression) => resolveExpression(expression, nodes),
      observe: () => snapshot(nodes),
      perform: (ref, action, call) => {
        if (action.kind === 'scrollIntoView') {
          nodes = [consent, submit];
          if (expire) vi.setSystemTime(Date.now() + call.timeoutMs);
          throw new EngineError('NOT_ACTIONABLE', 'the element cannot be scrolled into view: it is still moving', { retryable: false });
        }
        if (ref.id === 'consent') nodes = [submit];
      },
      timeoutMs: 1_000,
    });
    const accept = screen.getByRole('button', 'Accept');
    screen.addHandler(accept, (button) => button.tap());
    return { accept, scroll: () => screen.scrollUntilVisible(screen.getByRole('button', 'Submit'), { timeout: 1_000 }) };
  }

  it('dismisses an overlay before confirming visibility when scrolling gives up', async () => {
    const { accept, scroll } = await scrollPastConsent(false);
    await scroll();
    expect(await accept.isVisible()).toBe(false);
  });

  it('reports an overlay without tapping it when the scroll used the whole timeout', async () => {
    const { accept, scroll } = await scrollPastConsent(true);
    await expect(scroll()).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('Accept') });
    expect(await accept.isVisible()).toBe(true);
  });

  it('still confirms the target when an idle overlay lookup slows down after the scroll timeout', async () => {
    let scrolled = false;
    const { screen } = await screenOver({
      locate: (expression, call) => withTimeout(
        sleep(scrolled ? 60 : 6).then(() => resolveExpression(expression, [submit])),
        call.timeoutMs,
        () => new EngineError('OPERATION_TIMEOUT', 'lookup timed out', { retryable: false }),
      ),
      observe: () => snapshot([submit]),
      perform: (_ref, _action, call) => {
        scrolled = true;
        vi.setSystemTime(Date.now() + call.timeoutMs);
        throw new EngineError('OPERATION_TIMEOUT', 'the scroll timed out', { retryable: false });
      },
      timeoutMs: 1_000,
    });
    screen.addHandler(screen.getByRole('button', 'Accept'), (button) => button.tap());
    await expect(screen.scrollUntilVisible(screen.getByRole('button', 'Submit'), { timeout: 1_000 })).resolves.toBeUndefined();
  });

  it('reports a stuck overlay that appears before swiping a scroll container', async () => {
    const feed: SemanticNode = { ref: { id: 'feed', revision: '' }, role: 'list', name: 'Feed' };
    let nodes = [feed];
    const { screen } = await screenOver({
      locate: (expression) => {
        const matches = resolveExpression(expression, nodes);
        if (resolveExpression(expression, [submit]).length > 0) nodes = [feed, consent];
        return matches;
      },
      observe: () => snapshot(nodes),
      perform: () => undefined,
      timeoutMs: 1_000,
    });
    screen.addHandler(screen.getByRole('button', 'Accept'), (button) => button.tap());
    const list = screen.getByRole('list', 'Feed');
    await expect(list.scrollUntilVisible(screen.getByRole('button', 'Submit'), { timeout: 500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED', message: expect.stringContaining('Accept'),
    });
  });

  it('dismisses an earlier registered overlay revealed by the next handler before tapping the target', async () => {
    const offer: SemanticNode = { ref: { id: 'offer', revision: '' }, role: 'button', name: 'No thanks' };
    let nodes = [consent, submit];
    const taps: string[] = [];
    const { screen } = await screenOver({
      locate: (expression) => resolveExpression(expression, nodes),
      observe: () => snapshot(nodes),
      perform: (ref) => {
        taps.push(ref.id);
        nodes = ref.id === 'consent' ? [offer, submit] : [submit];
      },
      timeoutMs: 1_000,
    });
    screen.addHandler(screen.getByRole('button', 'No thanks'), (button) => button.tap());
    screen.addHandler(screen.getByRole('button', 'Accept'), (button) => button.tap());
    await screen.getByRole('button', 'Submit').tap();
    expect(taps).toEqual(['consent', 'offer', 'submit']);
  });

  it.each(['tap', 'waitFor', 'expect', 'missing frame', 'drag target', 'positioned tap'] as const)('handles an overlay that appears during a %s retry', async (operation) => {
    const item: SemanticNode = { ref: { id: 'item', revision: '' }, role: 'button', name: 'Item' };
    const target = { ...submit, rect: { x: 10, y: 10, width: 40, height: 20 } };
    let nodes: SemanticNode[] = [];
    const { screen } = await screenOver({
      locate: (expression) => {
        const matches = resolveExpression(expression, [item, ...nodes]);
        if (resolveExpression(expression, [submit]).length > 0) {
          if (nodes.length === 0) nodes = [consent];
          if (operation === 'missing frame' && nodes.includes(consent)) {
            throw new EngineError('FRAME_NOT_FOUND', 'checkout frame missing', { retryable: true });
          }
        }
        return matches;
      },
      observe: () => snapshot([item, ...nodes]),
      actions: ['tap', 'dragTo'],
      perform: (ref) => { nodes = ref.id === 'consent' ? [target] : []; },
      performAt: () => { nodes = []; },
      timeoutMs: 1_000,
    });
    screen.addHandler(screen.getByRole('button', 'Accept'), (button) => button.tap());
    const order = screen.getByRole('button', 'Submit');
    const run = {
      tap: () => order.tap(),
      waitFor: () => order.waitFor(),
      expect: () => expectFixture(order).toBeVisible(),
      'missing frame': () => order.tap(),
      'drag target': () => screen.getByRole('button', 'Item').dragTo(order),
      'positioned tap': () => order.tap({ position: { x: 1, y: 1 } }),
    };
    await expect(run[operation]()).resolves.toBeUndefined();
    expect(await order.isVisible()).toBe(operation === 'waitFor' || operation === 'expect');
  });

  it('uses a handler registered while waiting for the target', async () => {
    const missed = gate();
    let nodes = [consent];
    const { screen } = await screenOver({
      locate: (expression) => {
        const matches = resolveExpression(expression, nodes);
        if (matches.length === 0) missed.open();
        return matches;
      },
      observe: () => snapshot(nodes),
      perform: (ref) => { if (ref.id === consent.ref.id) nodes = [submit]; },
      timeoutMs: 1_000,
    });
    const waiting = screen.getByRole('button', 'Submit').waitFor();
    await Promise.race([missed.promise, waiting]);
    screen.addHandler(screen.getByRole('button', 'Accept'), (button) => button.tap());
    await expect(waiting).resolves.toBeUndefined();
  });

  it('keeps waiting for a closing overlay without dismissing it twice when the first caller times out', async () => {
    let visible = true;
    const nodes = () => [submit, { ...consent, states: { hidden: !visible } }];
    const { screen } = await screenOver({
      locate: (expression) => resolveExpression(expression, nodes()),
      observe: () => snapshot(nodes()),
      perform: () => { expect(visible).toBe(false); },
      timeoutMs: 1_000,
    });
    let handled = 0;
    const entered = gate();
    screen.addHandler(screen.getByRole('button', 'Accept'), () => {
      handled++;
      entered.open();
      setTimeout(() => { visible = false; }, 200);
    });
    const order = screen.getByRole('button', 'Submit');
    const short = expectFixture(order).toBeVisible({ timeout: 100 });
    await Promise.race([entered.promise, short]);
    await Promise.all([
      expect(short).rejects.toMatchObject({ code: 'ACTION_FAILED' }),
      expect(order.tap()).resolves.toBeUndefined(),
    ]);
    await expectFixture(screen.getByRole('button', 'Accept')).toBeHidden();
    expect(handled).toBe(1);
  });

  it.each(['close timeout', 'callback failure'] as const)('shares a dismissal with a slower trigger lookup after a %s', async (outcome) => {
    const reading = gate();
    const resume = gate();
    const failed = new Error('consent refused');
    let first = true;
    let visible = true;
    let calls = 0;
    const nodes = () => visible ? [consent, submit] : [submit];
    const { screen } = await screenOver({
      locate: async (expression) => {
        if (first) {
          first = false;
          reading.open();
          await resume.promise;
        }
        return resolveExpression(expression, nodes());
      },
      observe: () => snapshot(nodes()),
      perform: () => { expect(visible).toBe(false); },
      timeoutMs: 1_000,
    });
    screen.addHandler(screen.getByRole('button', 'Accept'), () => {
      calls++;
      if (outcome === 'callback failure') throw failed;
      setTimeout(() => { visible = false; }, 200);
    });
    const order = screen.getByRole('button', 'Submit');
    const long = order.tap();
    await Promise.race([reading.promise, long]);
    const short = expectFixture(order).toBeVisible({ timeout: 100 });
    const [result] = await Promise.allSettled([short]);
    resume.open();
    const [other] = await Promise.allSettled([long]);
    const rejects = outcome === 'callback failure';
    expect(result).toMatchObject({ status: 'rejected', reason: rejects ? failed : { code: 'ACTION_FAILED' } });
    expect(other).toMatchObject(rejects ? { status: 'rejected', reason: failed } : { status: 'fulfilled' });
    expect(calls).toBe(1);
  });

  it('shares a running dismissal across concurrent checks without reentering it from the callback', async () => {
    const { screen, accept, order, taps } = await checkout();
    screen.addHandler(accept, async () => {
      await expectFixture(accept).toBeVisible();
      await accept.tap();
    });
    await Promise.all([
      expect(expectFixture(accept).toBeHidden()).resolves.toBeUndefined(),
      expect(expectFixture(order).toBeVisible()).resolves.toBeUndefined(),
    ]);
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

  it('propagates a handler failure to both callers without repeating it or dispatching the blocked action', async () => {
    const { screen, accept, order, taps } = await checkout();
    const failure = new Error('Consent refused');
    let calls = 0;
    const remove = screen.addHandler(accept, () => { calls++; throw failure; });
    await Promise.all([
      expect(order.tap()).rejects.toBe(failure),
      expect(expectFixture(order).toBeVisible()).rejects.toBe(failure),
    ]);
    expect(calls).toBe(1);
    remove();
    await accept.tap();
    expect(taps).toEqual(['consent']);
  });

  it('names the unfinished callback when it closes the overlay but never returns', async () => {
    const { screen, accept, order, taps } = await checkout();
    const pending = gate();
    screen.addHandler(accept, async (button) => {
      await button.tap();
      await pending.promise;
    });
    try {
      await expect(order.tap({ timeout: 250 })).rejects.toMatchObject({
        code: 'ACTION_FAILED', message: expect.stringMatching(/callback.*Accept/),
      });
      expect(taps).toEqual(['consent']);
    } finally {
      pending.open();
    }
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

  it.each(['assertion timeout', 'poll cancellation'] as const)('lets a waiting action continue after %s and refuses late input', async (interruption) => {
    const { screen, accept, order, taps } = await checkout();
    const entered = gate();
    const resume = gate();
    let late: Promise<void> | undefined;
    screen.addHandler(accept, () => {
      if (late) return accept.tap();
      entered.open();
      late = resume.promise.then(() => accept.tap());
      return late;
    });
    const cancelled = interruption === 'poll cancellation';
    const short = cancelled
      ? expectFixture(() => expectFixture(order).toBeVisible()).toPass({ timeout: 100 })
      : expectFixture(order).toBeVisible({ timeout: 100 });
    await Promise.race([entered.promise, short]);
    try {
      await Promise.all([
        expect(short).rejects.toMatchObject({ code: cancelled ? 'ASSERTION_FAILED' : 'ACTION_FAILED' }),
        expect(order.tap({ timeout: 1_000 })).resolves.toBeUndefined(),
      ]);
    } finally {
      resume.open();
    }
    await expect(late).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(taps).toEqual(['consent', 'submit']);
  });

  it('refuses input left behind by a handler after it returns', async () => {
    const { screen, accept, order, taps } = await checkout();
    const resume = gate();
    let late: Promise<void> | undefined;
    screen.addHandler(accept, async (button) => {
      await button.tap();
      late = resume.promise.then(() => order.tap());
    });
    await expectFixture(accept).toBeHidden();
    resume.open();
    await expect(late).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(taps).toEqual(['consent']);
  });

  it.each([
    ['tap', 1_000],
    ['tap', 10_000],
    ['missing frame', 1_000],
    ['screenshot', 1_000],
  ] as const)('reports the missing target on %s when a slow trigger lookup reaches the deadline with a %i ms attempt', async (action, attemptMs) => {
    const { screen } = await screenOver({
      locate: (expression, operation) => {
        if (!resolveExpression(expression, [consent]).length) {
          if (action === 'missing frame') throw new EngineError('FRAME_NOT_FOUND', 'checkout frame missing', { retryable: true });
          return [];
        }
        return withTimeout(
          sleep(300).then(() => []),
          operation.timeoutMs,
          () => new EngineError('OPERATION_TIMEOUT', 'trigger lookup timed out', { retryable: false }),
        );
      },
      observe: () => snapshot([]),
      actions: ['tap'],
      perform: () => { throw new Error('No button to tap'); },
      screenshot: () => { throw new Error('No target to capture'); },
      timeoutMs: 1_000,
      attemptMs,
    });
    screen.addHandler(screen.getByRole('button', 'Accept'), (button) => button.tap());
    const order = screen.getByRole('button', 'Submit');
    await expect(action === 'screenshot' ? order.screenshot() : order.tap()).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND', message: expect.stringContaining('Submit'),
    });
  });

  it.each(['tap', 'assertion'])('reports a timed-out overlay tap after the first %s lookup misses', async (step) => {
    let showing = false;
    const { screen } = await screenOver({
      locate: (expression) => {
        const matches = resolveExpression(expression, showing ? [consent] : []);
        if (resolveExpression(expression, [submit]).length > 0) showing = true;
        return matches;
      },
      observe: () => snapshot(showing ? [consent] : []),
      perform: (_ref, _action, operation) => {
        vi.setSystemTime(Date.now() + operation.timeoutMs);
        throw new EngineError('OPERATION_TIMEOUT', 'tap timed out', { retryable: false });
      },
      timeoutMs: 90,
      attemptMs: 90,
    });
    screen.addHandler(screen.getByRole('button', 'Accept'), (button) =>
      step === 'tap' ? button.tap() : button.tap({ timeout: 30 }));
    const order = screen.getByRole('button', 'Submit');
    await expect(step === 'tap' ? order.tap() : expectFixture(order).toBeVisible()).rejects.toMatchObject({
      code: 'ACTION_FAILED', message: expect.stringContaining('Accept'),
    });
  });

  it('reports the overlay when checking that it closed runs out of time after a missed target', async () => {
    let showing = false;
    let tapped = false;
    const { screen } = await screenOver({
      locate: (expression, operation) => {
        if (!resolveExpression(expression, [consent]).length) {
          showing = true;
          return [];
        }
        if (!tapped) return showing ? [consent] : [];
        return withTimeout(
          sleep(300).then(() => []),
          operation.timeoutMs,
          () => new EngineError('OPERATION_TIMEOUT', 'close lookup timed out', { retryable: false }),
        );
      },
      observe: () => snapshot([consent]),
      perform: () => { tapped = true; },
      timeoutMs: 90,
    });
    screen.addHandler(screen.getByRole('button', 'Accept'), (button) => button.tap());
    await expect(screen.getByRole('button', 'Submit').tap()).rejects.toMatchObject({
      code: 'ACTION_FAILED', message: expect.stringContaining('Accept'),
    });
  });

  it.each([
    [1, 900, 650],
    [2, 1_000, 950],
  ] as const)('finishes the last target read after slow overlay lookups (handler count %i)', async (count, timeoutMs, shownAt) => {
    const start = Date.now();
    const nodes = () => Date.now() - start >= shownAt ? [submit] : [];
    const { screen } = await screenOver({
      locate: (expression, operation) => withTimeout(
        sleep(300).then(() => resolveExpression(expression, nodes())),
        operation.timeoutMs,
        () => new EngineError('OPERATION_TIMEOUT', 'locate timed out', { retryable: false }),
      ),
      observe: () => snapshot(nodes()),
      timeoutMs,
    });
    for (const name of ['Accept', 'Dismiss'].slice(0, count)) {
      screen.addHandler(screen.getByRole('button', name), (button) => button.tap());
    }
    await expect(expectFixture(screen.getByRole('button', 'Submit')).toBeVisible()).resolves.toBeUndefined();
  });

  it('rejects a final assertion match supplied by a new overlay without starting a late callback', async () => {
    let nodes: SemanticNode[] = [];
    let handled = false;
    const { screen } = await screenOver({
      locate: (expression) => {
        const matches = resolveExpression(expression, nodes);
        if (resolveExpression(expression, [submit]).length) nodes = [consent, submit];
        return matches;
      },
      observe: () => snapshot(nodes),
      timeoutMs: 1_000,
    });
    screen.addHandler(screen.getByRole('button', 'Accept'), () => { handled = true; });
    await expect(expectFixture(screen.getByRole('button', 'Submit')).toBeVisible({ timeout: 10 }))
      .rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('Accept') });
    expect(handled).toBe(false);
  });

  it.each(['trigger lookup', 'dismissal'] as const)('checks the final assertion sample during a concurrent %s', async (phase) => {
    const sampled = gate();
    const release = gate();
    let nodes: SemanticNode[] = [];
    let holdLookup = false;
    const { screen } = await screenOver({
      locate: async (expression) => {
        if (resolveExpression(expression, [submit]).length > 0) sampled.open();
        else if (holdLookup) {
          holdLookup = false;
          await release.promise;
        }
        return resolveExpression(expression, nodes);
      },
      observe: () => snapshot(nodes),
      timeoutMs: 1_000,
    });
    screen.addHandler(screen.getByRole('button', 'Accept'), async () => {
      nodes = [submit];
      await release.promise;
    });
    const order = screen.getByRole('button', 'Submit');
    const short = expectFixture(order).toBeVisible({ timeout: 10 });
    await Promise.race([sampled.promise, short]);
    holdLookup = phase === 'trigger lookup';
    nodes = holdLookup ? [submit] : [consent, submit];
    const other = expectFixture(order).toBeVisible();
    try {
      const [result] = await Promise.allSettled([short]);
      expect(result).toMatchObject(phase === 'trigger lookup'
        ? { status: 'fulfilled' }
        : { status: 'rejected', reason: { code: 'ACTION_FAILED' } });
    } finally {
      release.open();
      await other;
    }
  });

  it.each([
    ['may have been sent', ['rejected', 'rejected']],
    ['was sent', ['rejected', 'fulfilled']],
  ] as const)('does not tap the overlay again for a concurrent waiter when a cut-off tap %s', async (outcome, statuses) => {
    const started = gate();
    let visible = true;
    let taps = 0;
    const nodes = () => visible ? [consent, submit] : [submit];
    const { screen } = await screenOver({
      locate: (expression) => resolveExpression(expression, nodes()),
      observe: () => snapshot(nodes()),
      actions: ['tap'],
      perform: async (ref, _action, operation) => {
        if (ref.id === 'submit') return;
        taps += 1;
        started.open();
        await new Promise<void>((resolve) => { operation.signal.addEventListener('abort', () => resolve(), { once: true }); });
        await sleep(20);
        if (outcome === 'may have been sent') throw new EngineError('ACTION_MAY_HAVE_COMMITTED', 'tap may have reached the app', { retryable: false });
        setTimeout(() => { visible = false; }, 50);
      },
      timeoutMs: 1_000,
    });
    screen.addHandler(screen.getByRole('button', 'Accept'), (button) => button.tap());
    const order = screen.getByRole('button', 'Submit');
    const short = expectFixture(order).toBeVisible({ timeout: 50 });
    await Promise.race([started.promise, short]);
    const results = await Promise.allSettled([short, order.tap({ timeout: 500 })]);
    expect(results.map(({ status }) => status)).toEqual(statuses);
    expect(results[0]).toMatchObject({ reason: { code: 'ACTION_FAILED', message: expect.stringContaining('Accept') } });
    expect(taps).toBe(1);
  });
});
