import { describe, expect, it } from 'vitest';
import { CallBudget } from '../../src/engine/timing.ts';

const never = (): Promise<never> => new Promise<never>(() => undefined);

describe('CallBudget.signal', () => {
  it('aborts when the budget runs out though the call signal never does, before the caller sees the timeout', async () => {
    const call = { signal: new AbortController().signal, timeoutMs: 20, origin: 'test' as const };
    const budget = new CallBudget(call, 'tap');
    const seen = await budget.run(never).catch((cause: unknown) => ({ cause, aborted: budget.signal.aborted }));
    expect(seen).toMatchObject({ cause: { code: 'OPERATION_TIMEOUT' }, aborted: true });
    expect(call.signal.aborted).toBe(false);
    expect(budget.signal.reason).toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('aborts when check() finds the deadline already expired, before it throws', async () => {
    const call = { signal: new AbortController().signal, timeoutMs: 1, origin: 'test' as const };
    const budget = new CallBudget(call, 'tap');
    await new Promise((resolve) => setTimeout(resolve, 10));
    let aborted: boolean | undefined;
    try {
      budget.check();
    } catch (cause) {
      aborted = budget.signal.aborted;
      expect(cause).toMatchObject({ code: 'OPERATION_TIMEOUT' });
    }
    expect(aborted).toBe(true);
    expect(budget.signal.reason).toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('aborts with the call signal', () => {
    const controller = new AbortController();
    const budget = new CallBudget({ signal: controller.signal, timeoutMs: 5_000, origin: 'test' }, 'tap');
    expect(budget.signal.aborted).toBe(false);
    controller.abort();
    expect(budget.signal.aborted).toBe(true);
  });
});
