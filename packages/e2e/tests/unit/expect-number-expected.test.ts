import { describe, expect as vexpect, it, vi } from 'vitest';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { TestError } from '@e2e-dev/core/lib/internal/errors';
import { expect as e2eExpect } from '../../src/expect/index.ts';
import { createScreenFixture } from '../helpers/screen-fixture.ts';

const INVALID_EXPECTED_VALUES: unknown[] = [undefined, null, '5', Number.NaN, {}, true];

function expectInvalidArgument(fn: () => unknown, matcherName: string): void {
  try {
    fn();
  } catch (error) {
    vexpect(error).toBeInstanceOf(TestError);
    vexpect((error as TestError).code).toBe('INVALID_ARGUMENT');
    vexpect((error as TestError).message).toContain(matcherName);
    return;
  }
  vexpect.fail(`expected ${matcherName} to throw INVALID_ARGUMENT`);
}

async function expectAsyncInvalidArgument(fn: () => Promise<unknown>, matcherName: string): Promise<void> {
  try {
    await fn();
  } catch (error) {
    vexpect(error).toBeInstanceOf(TestError);
    vexpect((error as TestError).code).toBe('INVALID_ARGUMENT');
    vexpect((error as TestError).message).toContain(matcherName);
    return;
  }
  vexpect.fail(`expected ${matcherName} to reject with INVALID_ARGUMENT`);
}

describe('numeric matcher expected validation', () => {
  const numericMatchers = [
    'toBeGreaterThan',
    'toBeGreaterThanOrEqual',
    'toBeLessThan',
    'toBeLessThanOrEqual',
    'toBeCloseTo',
  ] as const;
  type NumericMatcherName = (typeof numericMatchers)[number];

  for (const matcher of numericMatchers) {
    describe(matcher, () => {
      it.each(INVALID_EXPECTED_VALUES)('throws INVALID_ARGUMENT for positive and .not when expected is %p', (bad) => {
        expectInvalidArgument(() => (e2eExpect(5) as unknown as Record<NumericMatcherName, (v: unknown) => void>)[matcher](bad), matcher);
        expectInvalidArgument(() => (e2eExpect(5).not as unknown as Record<NumericMatcherName, (v: unknown) => void>)[matcher](bad), matcher);
      });

      it('validates expected before checking actual type', () => {
        expectInvalidArgument(() => (e2eExpect('500') as unknown as Record<NumericMatcherName, (v: unknown) => void>)[matcher](undefined), matcher);
        expectInvalidArgument(() => (e2eExpect('500').not as unknown as Record<NumericMatcherName, (v: unknown) => void>)[matcher](undefined), matcher);
      });
    });
  }

  describe('toHaveLength', () => {
    it.each(INVALID_EXPECTED_VALUES)('throws INVALID_ARGUMENT for positive and .not when expected is %p', (bad) => {
      expectInvalidArgument(() => e2eExpect([1, 2, 3]).toHaveLength(bad as never), 'toHaveLength');
      expectInvalidArgument(() => e2eExpect([1, 2, 3]).not.toHaveLength(bad as never), 'toHaveLength');
    });

    it('validates expected before checking actual length', () => {
      expectInvalidArgument(() => e2eExpect(42).toHaveLength(undefined as never), 'toHaveLength');
      expectInvalidArgument(() => e2eExpect(42).not.toHaveLength(undefined as never), 'toHaveLength');
    });

    it('keeps valid numeric assertions intact', () => {
      e2eExpect([1, 2]).not.toHaveLength(-1);
      e2eExpect([1, 2]).not.toHaveLength(1.5);
    });
  });

  describe('valid Infinity bounds', () => {
    it('allows Infinity and -Infinity in ordering matchers and toBeCloseTo', () => {
      e2eExpect(5).toBeLessThan(Number.POSITIVE_INFINITY);
      e2eExpect(5).toBeGreaterThan(Number.NEGATIVE_INFINITY);
      e2eExpect(Number.POSITIVE_INFINITY).toBeCloseTo(Number.POSITIVE_INFINITY);
    });
  });

  describe('expect.poll', () => {
    it('fails immediately with INVALID_ARGUMENT without retrying', async () => {
      const probe = vi.fn(() => 500);
      await expectAsyncInvalidArgument(
        () => e2eExpect.poll(probe, { timeout: 2000 }).toBeGreaterThan(undefined as never),
        'toBeGreaterThan',
      );
      vexpect(probe).toHaveBeenCalledTimes(1);

      const negatedProbe = vi.fn(() => 500);
      await expectAsyncInvalidArgument(
        () => e2eExpect.poll(negatedProbe, { timeout: 2000 }).not.toBeGreaterThan(undefined as never),
        'toBeGreaterThan',
      );
      vexpect(negatedProbe).toHaveBeenCalledTimes(1);
    });
  });

  describe('toHaveCount', () => {
    const itemA: SemanticNode = { ref: { id: 'n1', revision: '' }, role: 'button', name: 'A' };
    const itemB: SemanticNode = { ref: { id: 'n2', revision: '' }, role: 'button', name: 'B' };
    const screen = createScreenFixture([itemA, itemB]);

    it.each(INVALID_EXPECTED_VALUES)('throws INVALID_ARGUMENT for positive and .not when expected is %p', (bad) => {
      expectInvalidArgument(() => e2eExpect(screen.getByRole('button')).toHaveCount(bad as never, { timeout: 2000 }), 'toHaveCount');
      expectInvalidArgument(() => e2eExpect(screen.getByRole('button')).not.toHaveCount(bad as never, { timeout: 2000 }), 'toHaveCount');
    });
  });
});
