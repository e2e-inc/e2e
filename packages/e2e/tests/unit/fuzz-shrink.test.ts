import { describe, expect, it } from 'vitest';
import { shrink } from '../../src/fuzz/shrink.ts';

describe('shrinking a fuzz failure', () => {
  it('removes detours together and keeps repeated actions needed to reproduce the bug', async () => {
    const actions = Object.freeze(['add', 'remove', 'open cart', 'add', 'view details', 'back', 'apply', 'apply', 'checkout']);
    const result = await shrink(actions, async (steps) => {
      let items = 0;
      let discounts = 0;
      for (const step of steps) {
        if (step === 'add') items++;
        if (step === 'remove' && --items < 0) return false;
        if (step === 'apply' && items > 0) discounts++;
        if (step === 'checkout') return items === 1 && discounts === 2;
      }
      return false;
    }, () => false);
    expect(result).toEqual(['add', 'apply', 'apply', 'checkout']);
  });

  it('can report a failure during startup with no actions', async () => {
    expect(await shrink(['open cart'], async () => true, () => false)).toEqual([]);
  });

  it('keeps the last confirmed reduction when a replay spends the remaining budget', async () => {
    let expired = false;
    const result = await shrink(['open menu', 'close menu', 'add', 'checkout'], async (steps) => {
      if (expired) throw new Error('started another replay after the deadline');
      expired = steps.includes('checkout');
      return expired;
    }, () => expired);
    expect(result).toEqual(['add', 'checkout']);
  });
});
