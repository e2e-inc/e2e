import { describe, expect, it, vi } from 'vitest';
import { toAgentError } from '@e2e-dev/core/lib/agent/error';
import { prepareObservation } from '@e2e-dev/core/lib/agent/observation';
import { EngineError, type AppLogEntry } from '@e2e-dev/core/lib/engine/surface';
import { InvariantChecks } from '../../src/fuzz/invariants.ts';
import type { FuzzInvariants } from '../../src/fuzz/types.ts';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { createFakeEngine, FAKE_APP_URL, type FakeEngineBehavior } from '../helpers/fake-engine.ts';

async function attempt(behavior: FakeEngineBehavior = {}) {
  const { engine } = createFakeEngine({ platform: 'web', logs: true, errors: true, ...behavior });
  const { fixtures, agentRuntime, steps, session } = await attemptFixtures(engine, { redact: (text) => text.replaceAll('coupon-code', '[secret]') });
  return {
    screen: fixtures.screen,
    checks: (options: FuzzInvariants = {}) => new InvariantChecks(options, fixtures, agentRuntime),
    report: (entry: AppLogEntry) => steps.recordAppEvent({ kind: 'log', entry }),
    async observe() {
      const raw = await session.observe(agentRuntime.engine.operation());
      const result = prepareObservation(raw, { redact: agentRuntime.redact, maxBytes: 4096 });
      if (result.kind !== 'semantic') throw new Error('Expected a semantic observation');
      return result;
    },
  };
}

describe('fuzz invariants', () => {
  it('only considers errors after reset, even when earlier shrink attempts filled the same app log', async () => {
    const { checks, report, observe } = await attempt();
    const first = checks();
    report({ source: 'console', level: 'error', text: 'Invalid coupon-code' });
    expect(await first.check(await observe())).toMatchObject({ kind: 'noConsoleErrors', message: 'Invalid [secret]' });
    first.close();

    const replay = checks();
    report({ source: 'console', level: 'warning', text: 'Discount ignored' });
    expect(await replay.check(await observe())).toBeUndefined();
    report({ source: 'error', level: 'error', text: 'Uncaught TypeError' });
    expect(await replay.check(await observe())).toMatchObject({ kind: 'noCrash', message: 'Uncaught TypeError' });
    replay.close();
  });

  it('finds a renderer crash inside an action failure and leaves other engine failures to the runner', async () => {
    const { checks } = await attempt();
    const guard = checks();
    const crash = new EngineError('ENGINE_FAILURE', 'the page crashed', { retryable: false });
    const closed = new EngineError('ENGINE_FAILURE', 'the page closed while attaching', { retryable: false });
    expect(guard.crash(toAgentError(crash))).toMatchObject({ kind: 'noCrash' });
    expect(guard.crash(toAgentError(closed))).toBeUndefined();
    guard.close();
  });

  it('allows delayed redirects after back but detects a trap on a different hash route', async () => {
    const { checks, observe, screen } = await attempt({ scene: () => [], navigation: true });
    const guard = checks({ backGoesBack: true });
    const cart = `${FAKE_APP_URL}/shop#cart`;
    await screen.navigate(cart);
    await screen.navigate('/shop#shipping');
    await screen.back();
    vi.useFakeTimers();
    try {
      const redirecting = guard.check(await observe(), cart);
      await vi.advanceTimersByTimeAsync(100);
      await screen.navigate(cart);
      await vi.advanceTimersByTimeAsync(100);
      expect(await redirecting).toBeUndefined();

      await screen.navigate('/shop#shipping');
      await screen.back();
      const trapped = guard.check(await observe(), cart);
      await vi.runAllTimersAsync();
      expect(await trapped).toMatchObject({ kind: 'backGoesBack', expectedUrl: cart });
    } finally {
      vi.useRealTimers();
      guard.close();
    }
  });

  it('refreshes after transient loading and catches a busy region that stays visible after the progress bar disappears', async () => {
    const spinner = { id: 'spinner', role: 'progressbar', states: { hidden: false } };
    const cart = { id: 'cart', role: 'region', attributes: { 'aria-busy': 'false' }, children: [spinner] };
    const { checks, observe } = await attempt({ scene: () => [cart] });
    const guard = checks({ noStuckLoading: '1s' });
    vi.useFakeTimers();
    try {
      const transient = guard.check(await observe());
      await vi.advanceTimersByTimeAsync(100);
      spinner.states.hidden = true;
      await vi.advanceTimersByTimeAsync(100);
      expect(await transient).toBeUndefined();
      expect(guard.needsRefresh).toBe(true);

      cart.attributes['aria-busy'] = 'true';
      const stuck = guard.check(await observe());
      await vi.advanceTimersByTimeAsync(1000);
      expect(await stuck).toMatchObject({ kind: 'noStuckLoading', timeoutMs: 1000, busyAttribute: true });
    } finally {
      vi.useRealTimers();
      guard.close();
    }
  });

  it('reports the browser read error when a connection change prevents checking the spinner again', async () => {
    let disconnected = false;
    const { checks, observe } = await attempt({
      scene: () => [{ id: 'spinner', role: 'progressbar' }],
      observe() {
        if (disconnected) throw new EngineError('NODE_STALE', 'the connection changed while reading the screen', { retryable: true });
      },
    });
    const guard = checks();
    const page = await observe();
    disconnected = true;
    vi.useFakeTimers();
    try {
      await Promise.all([expect(guard.check(page)).rejects.toMatchObject({ code: 'NODE_STALE' }), vi.runAllTimersAsync()]);
    } finally {
      vi.useRealTimers();
      guard.close();
    }
  });

  it('records how long after the action a console error arrived while waiting for loading to finish', async () => {
    const { checks, observe, report } = await attempt({ scene: () => [{ id: 'quote', role: 'progressbar' }] });
    const guard = checks();
    vi.useFakeTimers();
    try {
      await vi.advanceTimersByTimeAsync(700);
      guard.beginAction();
      const pending = guard.check(await observe());
      await vi.advanceTimersByTimeAsync(4_000);
      report({ source: 'console', level: 'error', text: 'Missing delivery quote' });
      await vi.advanceTimersByTimeAsync(100);
      expect(await pending).toMatchObject({ kind: 'noConsoleErrors', observedAfterMs: 4_000 });
    } finally {
      vi.useRealTimers();
      guard.close();
    }
  });
});
