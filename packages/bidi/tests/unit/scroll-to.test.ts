import { afterEach, describe, expect, it, vi } from 'vitest';
import { scrollJump } from '../../src/in-page/scroll-to.ts';

// The page function runs in a browser; these tests give it the few DOM members each case reaches.

/** A scroller over `extent` pixels of content shown `client` at a time, whose offsets run from `min`; in a hidden document, which reads at once. */
class FakeScroller {
  scrollTop = 0;
  scrollLeft = 0;
  isConnected = true;
  assignedSlot = null;
  parentElement: FakeScroller | null = null;
  readonly ownerDocument: Record<string, unknown>;
  constructor(
    public scrollHeight: number,
    readonly clientHeight: number,
    readonly overflowY: string,
    readonly min = 0,
  ) {
    this.ownerDocument = { visibilityState: 'hidden', defaultView: { getComputedStyle: (element: FakeScroller) => ({ overflowY: element.overflowY, overflowX: 'hidden', contain: 'none' }) } };
  }
  get scrollWidth(): number {
    return 0;
  }
  get clientWidth(): number {
    return 0;
  }
  scrollTo(options: { top: number }): void {
    this.scrollTop = Math.max(this.min, Math.min(this.min + this.scrollHeight - this.clientHeight, options.top));
  }
}

/** A page whose root does not scroll, holding `pane` under the viewport's centre. */
function appShell(pane: FakeScroller): FakeScroller {
  const root = new FakeScroller(600, 600, 'hidden');
  const doc = pane.ownerDocument;
  Object.assign(doc, { scrollingElement: root, documentElement: root, body: null, elementFromPoint: () => pane });
  (doc.defaultView as Record<string, unknown>).innerWidth = 800;
  (doc.defaultView as Record<string, unknown>).innerHeight = 600;
  Object.assign(root, { ownerDocument: doc });
  pane.parentElement = root;
  return root;
}

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('e2e.scrollTo')];
});

describe('scrollJump', () => {
  it('scrolls the app shell pane under the centre when the page does not scroll, and settles at its end', async () => {
    const pane = new FakeScroller(2000, 500, 'auto');
    const root = appShell(pane);
    expect(await scrollJump(() => root as unknown as Element, 'bottom', true, 'k1', undefined)).toMatchObject({ state: 'moved' });
    expect(pane.scrollTop).toBe(1500);
    expect(await scrollJump(() => root as unknown as Element, 'bottom', true, 'k1', undefined)).toMatchObject({ state: 'settled' });
  });

  it('keeps the container it found, and jumps again when the content grew', async () => {
    const pane = new FakeScroller(2000, 500, 'auto');
    const root = appShell(pane);
    await scrollJump(() => root as unknown as Element, 'bottom', true, 'k2', undefined);
    pane.scrollHeight = 3000;
    const start = vi.fn(() => root as unknown as Element);
    expect(await scrollJump(start, 'bottom', true, 'k2', undefined)).toMatchObject({ state: 'moved', extent: 3000 });
    expect(start).not.toHaveBeenCalled();
    expect(pane.scrollTop).toBe(2500);
  });

  it('reaches the start of content whose offsets run negative', async () => {
    const pane = new FakeScroller(2000, 500, 'auto', -1500);
    const root = appShell(pane);
    await scrollJump(() => root as unknown as Element, 'top', true, 'k3', undefined);
    expect(pane.scrollTop).toBe(-1500);
  });

  it('answers none when nothing scrolls', async () => {
    const pane = new FakeScroller(500, 500, 'auto');
    const root = appShell(pane);
    expect(await scrollJump(() => root as unknown as Element, 'bottom', true, 'k4', undefined)).toMatchObject({ state: 'none' });
  });
});
