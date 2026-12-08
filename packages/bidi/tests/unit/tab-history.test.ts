import { describe, expect, it } from 'vitest';
import { TabHistory } from '../../src/tab-history.ts';

describe('the tab shown after the shown one closes', () => {
  const [main, other, popup, nested] = [{ name: 'main' }, { name: 'other' }, { name: 'popup' }, { name: 'nested' }];

  it('is the tab that opened it, wherever that tab sits', () => {
    const history = new TabHistory<{ name: string }>();
    history.shown(main);
    history.shown(other);
    history.opened(popup, main);
    history.shown(popup);
    expect(history.returnTo(popup, [main, other])).toBe(main);
  });

  it("is the opener's opener when the opener closed first", () => {
    const history = new TabHistory<{ name: string }>();
    history.opened(popup, main);
    history.opened(nested, popup);
    history.shown(nested);
    expect(history.returnTo(nested, [main, other])).toBe(main);
  });

  it('is the open tab shown most recently when no opener is open', () => {
    const history = new TabHistory<{ name: string }>();
    history.shown(other);
    history.shown(main);
    history.opened(popup, nested);
    expect(history.returnTo(popup, [main, other])).toBe(main);
    expect(history.returnTo(main, [other, popup])).toBe(other);
  });

  it('is the first open tab when none was shown, and nothing when none is open', () => {
    const history = new TabHistory<{ name: string }>();
    expect(history.returnTo(popup, [main, other])).toBe(main);
    expect(history.returnTo(popup, [])).toBeUndefined();
  });
});
