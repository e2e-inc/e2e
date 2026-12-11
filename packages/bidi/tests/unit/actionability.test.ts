import { afterEach, describe, expect, it, vi } from 'vitest';
import { actionPoint, actionScroll, framePoint, scrollNodeIntoView, scrollStable } from '../../src/in-page/actionability.ts';

// The page functions run in a browser; these tests give them the few DOM members each case reaches.

/** A box as `getBoundingClientRect` answers it. */
function rect(x: number, y: number, width: number, height: number): DOMRect {
  return { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height } as DOMRect;
}

/** The computed style of an iframe of `width` by `height` with a 4-pixel border, under `transform`. */
function frameStyle(width: number, height: number, transform: string): Partial<CSSStyleDeclaration> {
  return { borderLeftWidth: '4px', borderTopWidth: '4px', borderRightWidth: '4px', borderBottomWidth: '4px', paddingLeft: '0px', paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', boxSizing: 'content-box', width: `${width}px`, height: `${height}px`, transform, rotate: 'none', scale: 'none' };
}

/** Stands in for the DOM's `ShadowRoot`, which no node here is. */
class FakeShadowRoot {
  readonly host = null;
}

/** Stands in for the DOM's `Element`, so `instanceof Element` holds for the fake node. */
class FakeElement {
  readonly tagName = 'DIV';
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('framePoint', () => {
  it('adds the content box offset of an untransformed frame', () => {
    const frame = { getBoundingClientRect: () => rect(33, 24, 408, 408), assignedSlot: null, parentElement: null, getRootNode: () => ({}) };
    vi.stubGlobal('getComputedStyle', () => frameStyle(400, 400, 'none'));
    vi.stubGlobal('ShadowRoot', FakeShadowRoot);
    expect(framePoint(frame as unknown as Element, 10, 20)).toEqual({ x: 33 + 4 + 10, y: 24 + 4 + 20 });
  });

  it('maps a point through a scaled frame', () => {
    // A 100 by 100 content box with a 4-pixel border, scaled by 2 about its centre: its bounding box starts 54 pixels up and left.
    const frame = { getBoundingClientRect: () => rect(-54, -54, 216, 216), assignedSlot: null, parentElement: null, getRootNode: () => ({}) };
    vi.stubGlobal('getComputedStyle', () => frameStyle(100, 100, 'matrix(2, 0, 0, 2, 0, 0)'));
    vi.stubGlobal('ShadowRoot', FakeShadowRoot);
    vi.stubGlobal(
      'DOMMatrix',
      class {
        a = 2;
        b = 0;
        c = 0;
        d = 2;
      },
    );
    expect(framePoint(frame as unknown as Element, 10, 10)).toEqual({ x: -54 + 2 * 14, y: -54 + 2 * 14 });
  });
});

describe('actionPoint', () => {
  /** An element with one box, in a document whose viewport is `width` by `height`. */
  function element(box: DOMRect, width = 800, height = 600): Element {
    const doc = { compatMode: 'CSS1Compat', documentElement: { clientWidth: width, clientHeight: height }, body: null, visibilityState: 'hidden', defaultView: null, createRange: () => ({}) };
    vi.stubGlobal('Element', FakeElement);
    const node = Object.assign(new FakeElement(), {
      isConnected: true,
      ownerDocument: doc,
      getClientRects: () => [box],
      querySelectorAll: () => [],
      scrollIntoView: () => undefined,
      parentElement: null,
    });
    return node as unknown as Element;
  }
  const ready = <K extends string>(answers: Record<K, unknown>) => ((_node: unknown, name: K) => answers[name] ?? null) as Parameters<typeof actionPoint>[2];

  it('answers a whole pixel inside a box whose centre falls on a half pixel', async () => {
    const answer = await actionPoint(element(rect(8, 8, 1, 1)), true, ready({ checkEnabled: { ok: true }, hitTest: { ok: true } }));
    expect(answer).toEqual({ ok: true, x: 8, y: 8 });
  });

  it('clips the box to the viewport the document measures', async () => {
    const answer = await actionPoint(element(rect(700, 500, 200, 200), 800, 600), true, ready({ checkEnabled: { ok: true }, hitTest: { ok: true } }));
    expect(answer).toEqual({ ok: true, x: 750, y: 550 });
  });

  it('marks a covered node as scrolled, so the next try scrolls another way', async () => {
    const answer = await actionPoint(element(rect(0, 0, 10, 10)), true, (_node, name) => (name === 'hitTest' ? { ok: false, reason: 'covered' } : name === 'checkEnabled' ? { ok: true } : null) as never);
    expect(answer).toEqual({ ok: false, reason: 'covered', scrolled: true });
  });

  it('never scrolls inside actionPoint itself, keeping stability read-only', async () => {
    const calls: string[] = [];
    const node = element(rect(0, 0, 10, 10));
    Object.assign(node, { scrollIntoView: () => calls.push('scrollIntoView') });
    const answer = await actionPoint(node, true, ((_node: unknown, name: string) => {
      calls.push(name);
      return name === 'checkEnabled' || name === 'hitTest' ? { ok: true } : null;
    }) as Parameters<typeof actionPoint>[2]);
    expect(answer).toEqual({ ok: true, x: 5, y: 5 });
    expect(calls).not.toContain('scrollIntoViewIfNeeded');
    expect(calls).not.toContain('scrollIntoView');
  });

  /** An element in a shown window, with a frame or none within the wait (a loaded machine draws none); its one animation runs or is pending as asked. */
  function animatedNode(running: boolean, framed = false, pending = false): Element {
    const view = framed
      ? {
          setTimeout: () => 1,
          clearTimeout: () => undefined,
          requestAnimationFrame: (callback: () => void) => {
            callback();
            return 1;
          },
        }
      : {
          setTimeout: (resolve: () => void) => {
            resolve();
            return 1;
          },
          clearTimeout: () => undefined,
          requestAnimationFrame: () => 1,
        };
    const node = element(rect(0, 0, 10, 10)) as unknown as { ownerDocument: Record<string, unknown> };
    Object.assign(node, { getAnimations: () => (running || pending ? [{ playState: 'running', pending }] : []), getRootNode: () => ({}) });
    Object.assign(node.ownerDocument, { visibilityState: 'visible', defaultView: view });
    vi.stubGlobal('ShadowRoot', FakeShadowRoot);
    return node as unknown as Element;
  }
  const settled = ready({ checkEnabled: { ok: true }, hitTest: { ok: true } });

  it('takes an animated node for moving when no frame came between the two measures', async () => {
    expect(await actionPoint(animatedNode(true), true, settled)).toEqual({ ok: false, reason: 'it is not stable: it is still moving' });
  });

  it('takes a node whose animation has not started for moving, as a transition holds its start value until the next frame', async () => {
    expect(await actionPoint(animatedNode(false, true, true), true, settled)).toEqual({ ok: false, reason: 'it is not stable: it is still moving' });
  });

  it('takes a running animation that left the box where it was across a frame for stable', async () => {
    expect(await actionPoint(animatedNode(true, true), true, settled)).toEqual({ ok: true, x: 5, y: 5 });
  });

  it('checks the node is enabled again after the frames it waits, as Playwright checks it once the node is stable', async () => {
    let disabled = false;
    const node = animatedNode(false, true) as unknown as { ownerDocument: { defaultView: { requestAnimationFrame: (callback: () => void) => number } } };
    const view = node.ownerDocument.defaultView;
    const frame = view.requestAnimationFrame;
    view.requestAnimationFrame = (callback) => {
      disabled = true;
      return frame(callback);
    };
    const disabledInAFrame = ((_node: unknown, name: string) => {
      if (name !== 'checkEnabled') return name === 'hitTest' ? { ok: true } : true;
      return disabled ? { ok: false, reason: 'it is disabled' } : { ok: true };
    }) as Parameters<typeof actionPoint>[2];
    expect(await actionPoint(node as unknown as Element, true, disabledInAFrame)).toEqual({ ok: false, reason: 'it is disabled' });
  });

  it('takes a node no animation moves for stable without a frame', async () => {
    expect(await actionPoint(animatedNode(false), true, settled)).toEqual({ ok: true, x: 5, y: 5 });
  });

  it('scrolls synchronously in actionScroll without waiting for frames, and skips scroll when disabled', () => {
    const scrolls: string[] = [];
    const node = animatedNode(true, false);
    Object.assign(node, { scrollIntoView: (opts: { block: string }) => scrolls.push(opts.block) });
    const run = ((_node: unknown, name: string) => {
      if (name === 'scrollIntoViewIfNeeded') {
        scrolls.push('if-needed');
        return true;
      }
      return { ok: true };
    }) as Parameters<typeof actionScroll>[3];
    expect(actionScroll(node, true, 'if-needed', run)).toEqual({ ok: true });
    expect(actionScroll(node, true, 'end', run)).toEqual({ ok: true });
    expect(scrolls).toEqual(['if-needed', 'end']);

    scrolls.length = 0;
    const disabled = ((_node: unknown, name: string) => (name === 'checkEnabled' ? { ok: false, reason: 'it is disabled' } : true)) as Parameters<typeof actionScroll>[3];
    expect(actionScroll(node, true, 'if-needed', disabled)).toEqual({ ok: false, reason: 'it is disabled' });
    expect(scrolls).toEqual([]);
  });

  it('reports unframed for an out-of-view subframe with a running animation and no frames, and scrolls synchronously in scrollNodeIntoView', async () => {
    const subframeNode = animatedNode(true, false) as unknown as {
      getBoundingClientRect: () => DOMRect;
      ownerDocument: { defaultView: Record<string, unknown> };
    };
    subframeNode.getBoundingClientRect = () => rect(0, 0, 10, 10);
    subframeNode.ownerDocument.defaultView.top = {};
    expect(await scrollStable(subframeNode as unknown as Element)).toBe('unframed');

    // Top-level unframed animated node still reports moving.
    subframeNode.ownerDocument.defaultView.top = subframeNode.ownerDocument.defaultView;
    expect(await scrollStable(subframeNode as unknown as Element)).toBe('moving');

    const ops: string[] = [];
    expect(
      scrollNodeIntoView(subframeNode as unknown as Element, ((_node: unknown, name: string) => {
        ops.push(name);
        return true;
      }) as Parameters<typeof scrollNodeIntoView>[1]),
    ).toBe('scrolled');
    expect(ops).toEqual(['scrollIntoViewIfNeeded']);
  });
});
