import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineCall, SemanticNode } from '@e2e-dev/core/engine';
import { projectSnapshot } from '../../src/nodes.ts';
import { above, clipTo, regionSignature } from '../../src/scroll-to.ts';
import type { ScreenFixture, NodeFixture } from '../helpers/screens.ts';
import { PHONE, rawNodes, SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/screens.ts';
import { harness, openHandle, type Harness } from '../helpers/harness.ts';
import { deviceInfo } from '../helpers/fake-driver.ts';
import { autoAdvanceTimers, sleep } from '../helpers/engine.ts';

beforeEach(autoAdvanceTimers);

afterEach(() => {
  vi.useRealTimers();
});

const REGION = { x: 0, y: 100, width: 400, height: 800 };

function operation(timeoutMs = 30_000): EngineCall {
  return { signal: new AbortController().signal, timeoutMs, origin: 'test' };
}

function scrolled(offset: number): ScreenFixture {
  const nodes = SETTINGS_NODES.map((node) =>
    node.rect !== undefined && node.rect.y > 100 ? { ...node, rect: { ...node.rect, y: node.rect.y - offset } } : node,
  );
  return { ...SETTINGS_SNAPSHOT, nodes };
}

function screens(h: Harness, list: readonly ScreenFixture[]): void {
  let taken = 0;
  h.fake.respond('snapshot', () => list[Math.min(taken++, list.length - 1)]!);
}

async function opened(): Promise<Harness> {
  const h = harness({ transition: 0 });
  await openHandle(h);
  return h;
}

function named(root: SemanticNode, name: string): SemanticNode {
  const found = [root, ...(root.children ?? []).flatMap(function walk(node): SemanticNode[] {
    return [node, ...(node.children ?? []).flatMap(walk)];
  })].find((node) => node.name === name);
  if (found === undefined) throw new Error(`no node named ${name}`);
  return found;
}

describe('regionSignature', () => {
  const project = (nodes: readonly NodeFixture[]) => {
    let id = 0;
    return projectSnapshot(rawNodes(nodes), { mintId: () => `n${(id += 1)}`, viewport: PHONE }).index;
  };
  const row = (label: string, y: number, role = 'Cell'): NodeFixture => ({ depth: 0, role, label, rect: { x: 0, y, width: 390, height: 44 } });

  it('changes when a row in the region moves, and not when only a row outside it does', () => {
    const region = { x: 0, y: 100, width: 390, height: 400 };
    const before = regionSignature(project([row('A', 120), row('Outside', 600)]), region);
    expect(regionSignature(project([row('A', 120), row('Outside', 640)]), region)).toBe(before);
    expect(regionSignature(project([row('A', 90), row('Outside', 600)]), region)).not.toBe(before);
  });

  it('tells apart pages of a gallery that differ only in their test id', () => {
    const region = { x: 0, y: 0, width: 390, height: 844 };
    const page = (identifier: string): NodeFixture => ({ ...row('Photo', 100, 'Image'), identifier });
    expect(regionSignature(project([page('photo-2')]), region)).not.toBe(regionSignature(project([page('photo-1')]), region));
  });

  it('leaves out a spinner, which turns on its own, and rounds boxes to whole points', () => {
    const region = { x: 0, y: 0, width: 390, height: 844 };
    const base = regionSignature(project([row('A', 120)]), region);
    expect(regionSignature(project([row('A', 120.3), row('Loading', 300, 'ActivityIndicator')]), region)).toBe(base);
  });
});

describe('above', () => {
  it('cuts the region off at the keyboard, and leaves it whole with none or one below it', () => {
    expect(above(REGION, 500)).toEqual({ ...REGION, height: 400 });
    expect(above(REGION, undefined)).toBe(REGION);
    expect(above(REGION, 1_000)).toBe(REGION);
  });
});

describe('clipTo', () => {
  it('keeps the part of a box on the screen, and nothing of one off it', () => {
    expect(clipTo({ x: -10, y: 700, width: 420, height: 400 }, { width: 390, height: 844 })).toEqual({ x: 0, y: 700, width: 390, height: 144 });
    expect(clipTo({ x: 0, y: 900, width: 390, height: 40 }, { width: 390, height: 844 })).toMatchObject({ height: 0 });
  });
});

describe('scrollTo on the device surface', () => {
  it('reports every swipe it sends, edge drags one by one, in debug output', async () => {
    const h = harness({ transition: 0 });
    const phases: string[] = [];
    await h.start();
    await h.open({ onTiming: (phase) => phases.push(phase) });
    await h.handle.openApp!({ restart: true }, operation());
    const point = { x: 100, y: 300 };
    const action = { kind: 'swipeTo', target: { x: 100, y: 100 } } as const;
    await h.handle.performAt!(point, action, operation());
    await h.handle.performAt!(point, { ...action, durationMs: 400 }, operation());
    const { root } = await h.handle.observe!({}, operation());
    screens(h, [scrolled(0), scrolled(300), scrolled(600), scrolled(600)]);
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(phases.filter((phase) => phase === 'mobile.swipe')).toHaveLength(8);
    expect(phases).not.toContain('mobile.input');
  });

  it.each([
    ['ios', 'simulator', 60],
    ['ios', 'device', 60],
    ['android', 'emulator', 32],
    ['android', 'device', 32],
  ] as const)('drags the screen of an %s %s until a drag moves nothing, sending more drags per read while it moves', async (platform, kind, durationMs) => {
    const h = harness({ platform, transition: 0 });
    h.fake.list({ id: deviceInfo(platform).id, kind });
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    screens(h, [scrolled(0), scrolled(300), scrolled(600), scrolled(600)]);
    const before = h.fake.calls.length;
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    const calls = h.fake.calls.slice(before).filter((call) => call.method !== 'screenshot' && call.method !== 'settle');
    expect(calls.map((call) => call.method)).toEqual([
      'snapshot',
      'swipe',
      'snapshot',
      'swipe',
      'swipe',
      'snapshot',
      'swipe',
      'swipe',
      'swipe',
      'snapshot',
      'snapshot',
    ]);
    const swipes = h.fake.of('swipe', before);
    expect(swipes).toEqual(swipes.map(() => ({ from: { x: 195, y: 633 }, to: { x: 195, y: 211 }, durationMs })));
  });

  it('waits out the bounce at the edge, so reads that catch it at different heights still end the scroll', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    let drags = 0;
    let bounce: number[] = [];
    h.fake.respond('swipe', () => {
      drags += 1;
      bounce = [120 + drags * 7, 40];
      return null;
    });
    h.fake.respond('snapshot', () => scrolled(600 + (bounce.shift() ?? 0)));
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation(5_000));
    expect(drags).toBe(1);
  });

  it.each(['left', 'right'] as const)('lets an iOS list come to rest after each drag to the %s, so a bounce neither hides its edge nor lets a drag swipe the screen back', async (edge) => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    const end = 1_000;
    const goal = edge === 'left' ? 0 : end;
    let offset = edge === 'left' ? end : 0;
    let bounce = 0;
    let drags = 0;
    let swipedBack = false;
    h.fake.respond('swipe', () => {
      drags += 1;
      swipedBack ||= bounce < 0;
      const next = offset + (edge === 'left' ? -400 : 400);
      offset = Math.max(0, Math.min(end, next));
      bounce = next === offset ? 0 : Math.sign(next - offset) * (120 + drags);
      return null;
    });
    h.fake.respond('settle', () => {
      bounce = 0;
      return { settled: true };
    });
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: swipedBack
        ? SETTINGS_NODES
        : [
            SETTINGS_NODES[0]!,
            { depth: 1, role: 'ScrollView', label: 'Cards', rect: { x: 0, y: 100, width: PHONE.width, height: 112 } },
            ...Array.from({ length: 10 }, (_, at) => ({ depth: 2, role: 'Button', label: `Card ${at}`, rect: { x: at * 148 - offset - bounce, y: 108, width: 140, height: 96 } })),
          ],
    }));
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge }, operation());
    expect({ swipedBack, offset }).toEqual({ swipedBack: false, offset: goal });
  });

  const ROW = 211;
  const END = 8 * ROW;
  const onPhone = async (): Promise<Harness> => {
    const h = harness({ transition: 0 });
    h.fake.list({ id: '00008110-001A2B3C4D5E6F70', name: 'iPhone', kind: 'device' });
    await openHandle(h);
    return h;
  };
  const rows = (offset: number, row: (at: number) => Partial<NodeFixture>): ScreenFixture => ({
    ...SETTINGS_SNAPSHOT,
    nodes: [
      SETTINGS_NODES[0]!,
      ...Array.from({ length: 6 }, (_, depth) => ({ depth: depth + 1, role: 'Other', rect: { x: 0, y: 300, width: PHONE.width, height: 544 } })),
      ...Array.from({ length: 12 }, (_, at) => ({ depth: 7, role: 'Button', rect: { x: 0, y: at * ROW - offset, width: PHONE.width, height: ROW }, ...row(at) })),
      { depth: 1, role: 'Other', rect: { x: 0, y: 0, ...PHONE } },
    ],
  });

  it('waits out the bounce at the edge of a phone\'s list whose rows rewrite themselves, and knows them by their test ids', async () => {
    const h = await onPhone();
    const { root } = await h.handle.observe!({}, operation());
    let offset = 0;
    let drags = 0;
    let beat = 0;
    let bounce: number[] = [];
    h.fake.respond('swipe', () => {
      drags += 1;
      bounce = offset === END ? [105, 4] : [];
      offset = Math.min(END, offset + 2 * ROW);
      return null;
    });
    h.fake.respond('snapshot', () => {
      beat += 1;
      return rows(offset + (bounce.shift() ?? 0), (at) => ({ label: `Row ${at}, beat ${beat}`, identifier: `row-${at}` }));
    });
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(drags).toBe(12);
  });

  it('keeps dragging a phone\'s list that still coasts after a drag while most of the screen around it holds still', async () => {
    const h = await onPhone();
    const { root } = await h.handle.observe!({}, operation());
    let offset = 10;
    let coast: number[] = [];
    h.fake.respond('swipe', () => {
      coast = offset < END ? [372, 300, 250, 150, 60] : [];
      offset = Math.min(END, offset + 2 * ROW);
      return null;
    });
    h.fake.respond('snapshot', () => rows(offset - (coast.shift() ?? 0), (at) => ({ label: `Row ${at}` })));
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(offset).toBe(END);
  });

  it.each([
    ['drags on at once after a first drag whose fling looks like a bounce, when a phone\'s list says it has more below', 3, [90, 60, 30], false, ['swipe', 'swipe']],
    ['waits out the bounce of a first drag at the edge, when a phone\'s list says it has no more below', 0, [90, 30], false, ['swipe', 'settle']],
    ['still ends at the edge of a phone\'s list that bounces and always says it has more below', 0, [90, 30], true, ['swipe', 'swipe']],
  ])('%s', async (_name, rowsLeft, motion, alwaysMore, begins) => {
    const h = await onPhone();
    h.fake.respond('settle', () => {
      moving = [];
      return { settled: true };
    });
    let offset = END - rowsLeft * ROW;
    let moving: number[] = [];
    h.fake.respond('swipe', () => {
      const moved = Math.min(END, offset + 2 * ROW) - offset;
      offset += moved;
      moving = motion.map((by) => (moved > 0 ? -by : by));
      return null;
    });
    h.fake.respond('snapshot', () => {
      const at = offset + (moving.shift() ?? 0);
      const shown = rows(at, (row) => ({ label: `Row ${row}` }));
      const nodes = shown.nodes.map((node) => (node.role === 'Other' && node.depth === 1 ? { ...node, scrollable: true, hiddenBelow: alwaysMore || at < END } : node));
      return { ...shown, nodes };
    });
    const { root } = await h.handle.observe!({}, operation());
    const before = h.fake.calls.length;
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(offset).toBe(END);
    expect(h.fake.methods(before).filter((method) => method === 'swipe' || method === 'settle').slice(0, 2)).toEqual(begins);
  });

  it('does not mistake repeated or sparse row labels for an edge bounce during fast flings, while still settling identical-row lists at a bouncing edge', async () => {
    const h = await onPhone();
    const longEnd = 4_000;
    let offset = 0;
    h.fake.respond('swipe', () => {
      offset = Math.min(longEnd, offset + 530);
      return null;
    });
    h.fake.respond('snapshot', () => {
      const start = Math.floor(offset / ROW);
      const visible: NodeFixture[] = [];
      for (let row = start; row < start + 10; row += 1) {
        const y = 100 + row * ROW - offset;
        visible.push(
          { depth: 2, role: 'StaticText', label: `Feed row ${row}`, rect: { x: 16, y, width: 200, height: 24 } },
          { depth: 2, role: 'StaticText', label: 'note', rect: { x: 16, y: y + 24, width: 60, height: 16 } },
          { depth: 2, role: 'Button', label: 'Like', rect: { x: 300, y, width: 70, height: 36 } },
          ...(row % 10 === 0 ? [{ depth: 2, role: 'StaticText' as const, label: 'Sponsored', rect: { x: 220, y, width: 70, height: 16 } }] : []),
        );
      }
      return {
        ...SETTINGS_SNAPSHOT,
        nodes: [
          SETTINGS_NODES[0]!,
          { depth: 1, role: 'Other', rect: { x: 0, y: 100, width: PHONE.width, height: 700 }, scrollable: true, hiddenBelow: offset < longEnd },
          ...visible,
        ],
      };
    });
    const { root } = await h.handle.observe!({}, operation());
    const before = h.fake.calls.length;
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(offset).toBe(longEnd);
    expect(h.fake.of('settle', before).length).toBeLessThanOrEqual(2);

    const repeated = await onPhone();
    let bounce: number[] = [];
    let drags = 0;
    repeated.fake.respond('settle', () => {
      bounce = [];
      return { settled: true };
    });
    repeated.fake.respond('swipe', () => {
      drags += 1;
      bounce = [90 + drags * 10, 30];
      return null;
    });
    repeated.fake.respond('snapshot', () => {
      const shift = bounce.shift() ?? 0;
      const items: NodeFixture[] = Array.from({ length: 6 }, (_, i) => ({
        depth: 2,
        role: 'Image',
        rect: { x: 16, y: 100 + i * ROW - shift, width: 358, height: ROW - 8 },
      }));
      return {
        ...SETTINGS_SNAPSHOT,
        nodes: [SETTINGS_NODES[0]!, { depth: 1, role: 'Other', rect: { x: 0, y: 100, width: PHONE.width, height: 700 }, scrollable: true, hiddenBelow: true }, ...items],
      };
    });
    const { root: repeatedRoot } = await repeated.handle.observe!({}, operation());
    await repeated.handle.perform!(repeatedRoot.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(drags).toBeLessThanOrEqual(8);
  });

  const CARDS = { x: 0, y: 100, width: PHONE.width, height: 600 };
  const cards = (offset: number, height: number, count: number, more?: boolean): ScreenFixture => ({
    ...SETTINGS_SNAPSHOT,
    nodes: [
      SETTINGS_NODES[0]!,
      { depth: 1, role: 'Cell', label: 'Cards', rect: CARDS, ...(more === undefined ? {} : { scrollable: true, hiddenBelow: more }) },
      ...Array.from({ length: count }, (_, at) => {
        const y = Math.max(CARDS.y, CARDS.y + at * height - offset);
        const bottom = Math.min(CARDS.y + CARDS.height, CARDS.y + (at + 1) * height - offset);
        return { depth: 2, role: 'Button', label: `Card ${at}`, rect: { ...CARDS, y, height: bottom - y } };
      }).filter(({ rect }) => rect.height > 0),
    ],
  });
  const coasting = async (
    kind: 'emulator' | 'device',
    [height, count]: readonly [height: number, count: number],
    [perDrag, perStep]: readonly [perDrag: number, perStep: number],
    more: boolean,
  ): Promise<{ readonly offset: number; readonly end: number }> => {
    const h = harness({ platform: 'android', transition: 0 });
    h.fake.list({ id: deviceInfo('android').id, kind });
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    const end = count * height - CARDS.height;
    let from = 100;
    let flungAt = Number.NEGATIVE_INFINITY;
    const offset = (): number => Math.min(end, from + perStep * Math.floor(Math.min(1_500, Date.now() - flungAt) / 50));
    h.fake.respond('swipe', async () => {
      await sleep(80);
      from = Math.min(end, offset() + perDrag);
      flungAt = Date.now();
      return null;
    });
    h.fake.respond('snapshot', () => cards(offset(), height, count, more ? offset() < end : undefined));
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    return { offset: offset(), end };
  };

  it('keeps dragging a list of cards with no test ids, each as tall as the list and cut off at its edges, that still coasts when it is read', async () => {
    const { offset, end } = await coasting('emulator', [600, 12], [50, 30], false);
    expect(offset).toBe(end);
  });

  it.each(['emulator', 'device'] as const)('looks for no rows that change in place while the list of an Android %s says it has more below, so rows that pass by whole rows between reads do not end the scroll', async (kind) => {
    const { offset, end } = await coasting(kind, [150, 60], [300, 150], true);
    expect(offset).toBe(end);
  });

  const list = (offset: number, hiddenBelow: boolean): ScreenFixture => {
    const base = scrolled(offset);
    return { ...base, nodes: base.nodes.map((node) => (node.label === 'Scroller' ? { ...node, scrollable: true, hiddenBelow } : node)) };
  };

  it('reads an Android fling as a fling while the list reports more rows, and confirms the edge on a screen at rest', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    let atRest = false;
    let reads = 0;
    const waitsAfterRead: number[] = [];
    h.fake.respond('swipe', () => {
      atRest = false;
      return null;
    });
    h.fake.respond('settle', () => {
      waitsAfterRead.push(reads);
      atRest = true;
      return { settled: true };
    });
    h.fake.respond('snapshot', () => {
      reads += 1;
      if (reads <= 3) return list(reads * 40, true);
      return list(atRest && reads > 4 ? 200 : 160, false);
    });
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(waitsAfterRead[0]).toBe(4);
    expect(atRest).toBe(true);
    expect(h.fake.of('settle')).toEqual(h.fake.of('settle').map(() => expect.objectContaining({ quietMs: 300 })));
  });

  it('scopes screen.scrollTo() and screen.swipe() inside an open Android modal dialog over a covered scroller, without trapping toolbars or adjustResize apps', async () => {
    const dialogRect = { x: 40, y: 260, width: 330, height: 300 };
    const overBackground = (behindHittable: boolean) => ({
      ...SETTINGS_SNAPSHOT,
      unit: 'dp' as const,
      viewport: { width: 411, height: 914 },
      nodes: [
        { depth: 0, role: 'androidx.recyclerview.widget.RecyclerView', windowId: 'main', scrollable: true, hittable: behindHittable, rect: { x: 0, y: 0, width: 411, height: 914 } },
        { depth: 0, role: 'android.widget.FrameLayout', windowId: 'dialog', hittable: true, rect: dialogRect },
        { depth: 1, role: 'android.widget.Button', windowId: 'dialog', label: 'Delete', hittable: true, rect: { x: 60, y: 490, width: 290, height: 50 } },
        { depth: 0, role: 'android.widget.FrameLayout', windowId: 'bar', bundleId: 'com.android.systemui', hittable: true, rect: { x: 0, y: 0, width: 411, height: 48 } },
      ],
    });
    const assertInside = (swipes: readonly { from: { x: number; y: number }; to: { x: number; y: number } }[]) => {
      expect(swipes.length).toBeGreaterThan(0);
      for (const { from, to } of swipes) {
        expect(from.x).toBeGreaterThanOrEqual(dialogRect.x);
        expect(from.x).toBeLessThanOrEqual(dialogRect.x + dialogRect.width);
        expect(from.y).toBeGreaterThanOrEqual(dialogRect.y);
        expect(from.y).toBeLessThanOrEqual(dialogRect.y + dialogRect.height);
        expect(to.y).toBeGreaterThanOrEqual(dialogRect.y);
        expect(to.y).toBeLessThanOrEqual(dialogRect.y + dialogRect.height);
      }
    };

    const modalScroll = harness({ platform: 'android', transition: 0 });
    modalScroll.fake.respond('snapshot', () => overBackground(false));
    modalScroll.fake.respond('settle', () => ({ settled: true }));
    await openHandle(modalScroll);
    const { root } = await modalScroll.handle.observe!({}, operation());
    await modalScroll.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    assertInside(modalScroll.fake.of('swipe') as { from: { x: number; y: number }; to: { x: number; y: number } }[]);

    const modalSwipe = harness({ platform: 'android', transition: 0 });
    modalSwipe.fake.respond('snapshot', () => overBackground(false));
    modalSwipe.fake.respond('settle', () => ({ settled: true }));
    await openHandle(modalSwipe);
    const { root: swipeRoot } = await modalSwipe.handle.observe!({}, operation());
    await modalSwipe.handle.perform!(swipeRoot.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 300 }, operation());
    assertInside(modalSwipe.fake.of('swipe') as { from: { x: number; y: number }; to: { x: number; y: number } }[]);

    const toolbar = harness({ platform: 'android', transition: 0 });
    toolbar.fake.respond('snapshot', () => overBackground(true));
    toolbar.fake.respond('settle', () => ({ settled: true }));
    await openHandle(toolbar);
    const { root: toolbarRoot } = await toolbar.handle.observe!({}, operation());
    await toolbar.handle.perform!(toolbarRoot.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 300 }, operation());
    const [toolbarSwipe] = toolbar.fake.of('swipe') as { from: { x: number; y: number } }[];
    expect(toolbarSwipe!.from.y).toBeGreaterThan(dialogRect.y + dialogRect.height);

    const resized = harness({ platform: 'android', transition: 0 });
    resized.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      unit: 'dp' as const,
      viewport: { width: 411, height: 914 },
      nodes: [
        { depth: 0, role: 'android.widget.FrameLayout', windowId: 'main', hittable: true, rect: { x: 0, y: 48, width: 411, height: 500 } },
      ],
    }));
    resized.fake.respond('settle', () => ({ settled: true }));
    await openHandle(resized);
    const { root: resizedRoot } = await resized.handle.observe!({}, operation());
    await resized.handle.perform!(resizedRoot.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 300 }, operation());
    const [resizedSwipe] = resized.fake.of('swipe') as { from: { x: number; y: number } }[];
    expect(resizedSwipe!.from.y).toBeGreaterThan(548);
  });

  it('settles and finishes at an Android stretching edge whose scroller still reports more content past it', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    let stretch = 0;
    let swipes = 0;
    h.fake.respond('swipe', async () => {
      swipes += 1;
      await sleep(80);
      stretch = 40 + (swipes % 4) * 15;
      return null;
    });
    h.fake.respond('settle', async () => {
      await sleep(50);
      stretch = 0;
      return { settled: true };
    });
    h.fake.respond('snapshot', () => list(stretch, true));
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation(5_000));
    expect(h.fake.of('settle')).toHaveLength(3);
    expect(swipes).toBe(16);
  });

  it('finishes at a stretching edge when consecutive swipes produce the same clamped stretched frame', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    let stretch = 0;
    let swipes = 0;
    h.fake.respond('swipe', async () => {
      swipes += 1;
      await sleep(80);
      stretch = 60;
      return null;
    });
    h.fake.respond('settle', async () => {
      await sleep(50);
      stretch = 0;
      return { settled: true };
    });
    h.fake.respond('snapshot', () => list(stretch, true));
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation(5_000));
    expect(h.fake.of('settle')).toHaveLength(3);
    expect(swipes).toBe(12);
  });

  it('keeps scrolling an identical-row list when two spaced probes happen to align on the same row phase', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    await openHandle(h);
    let offset = 0;
    const end = 7_200;
    const rowH = 360;
    const makePage = (): ScreenFixture => {
      const phase = offset % rowH;
      return {
        ...SETTINGS_SNAPSHOT,
        nodes: [
          { depth: 1, role: 'ScrollView', label: 'Scroller', scrollable: true, hiddenBelow: offset < end, rect: { x: 0, y: 0, width: 390, height: 800 } },
          ...[0, 1, 2].map((i) => ({
            depth: 2,
            role: 'StaticText',
            label: 'Card',
            rect: { x: 0, y: i * rowH - phase, width: 390, height: rowH },
          })),
        ],
      };
    };
    h.fake.respond('snapshot', makePage);
    h.fake.respond('swipe', async () => {
      await sleep(32);
      offset = Math.min(end, offset + 400);
      return null;
    });
    h.fake.respond('settle', () => ({ settled: true }));
    const { root } = await h.handle.observe!({}, operation());
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation(10_000));
    expect(offset).toBe(end);
  });

  it('does not stall or settle mid-scroll on a long Android list with static chrome and shared row identifiers', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    await openHandle(h);
    let rowOffset = 0;
    const end = 24;
    const makePage = (): ScreenFixture => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...Array.from({ length: 10 }, (_, i) => ({
          depth: 1,
          role: 'StaticText',
          label: `Chrome ${i}`,
          rect: { x: i * 30, y: 0, width: 30, height: 40 },
        })),
        { depth: 1, role: 'ScrollView', label: 'Scroller', scrollable: true, hiddenBelow: rowOffset < end, rect: { x: 0, y: 100, width: 390, height: 700 } },
        ...Array.from({ length: 4 }, (_, i) => ({
          depth: 2,
          role: 'StaticText',
          identifier: 'app:id/title',
          label: `Item ${rowOffset + i}`,
          rect: { x: 0, y: 100 + i * 160, width: 390, height: 140 },
        })),
      ],
    });
    h.fake.respond('snapshot', makePage);
    h.fake.respond('swipe', async () => {
      await sleep(32);
      rowOffset = Math.min(end, rowOffset + 2);
      return null;
    });
    h.fake.respond('settle', () => ({ settled: true }));
    const { root } = await h.handle.observe!({}, operation());
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation(10_000));
    expect(rowOffset).toBe(end);
    expect(h.fake.of('settle').length).toBeLessThanOrEqual(2);
  });

  it.each([
    ['top', 'FrameLayout', 'android.widget.FrameLayout', { x: 0, y: 120, width: 914, height: 267 }, { hiddenAbove: true }],
    ['top', 'non-scrolling ScrollView wrapper', 'android.widget.ScrollView', { x: 0, y: 120, width: 914, height: 267 }, { hiddenAbove: true }],
    ['bottom', 'FrameLayout with tall bottom bar', 'android.widget.FrameLayout', { x: 0, y: 20, width: 914, height: 267 }, { hiddenBelow: true }],
  ] as const)('drags inside the list on screen.scrollTo(%j) when a tall bar covers the drag start under %s', async (edge, _kind, rootRole, listRect, flags) => {
    const h = harness({ platform: 'android', transition: 0 });
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      unit: 'dp' as const,
      viewport: { width: 914, height: 411 },
      nodes: [
        { depth: 0, role: rootRole, scrollable: false, rect: { x: 0, y: 0, width: 914, height: 411 } },
        { depth: 1, role: 'androidx.recyclerview.widget.RecyclerView', scrollable: true, ...flags, rect: listRect },
        { depth: 2, role: 'android.widget.TextView', label: 'Tips & support', rect: { x: 0, y: listRect.y + 80, width: 914, height: 50 } },
      ],
    }));
    h.fake.respond('settle', () => ({ settled: true, waitedMs: 0, frames: 0 }));
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge }, operation());
    const swipes = h.fake.of('swipe') as { from: { y: number }; to: { y: number } }[];
    expect(swipes.length).toBeGreaterThan(0);
    for (const { from, to } of swipes) {
      expect(from.y).toBeGreaterThanOrEqual(listRect.y);
      expect(from.y).toBeLessThanOrEqual(listRect.y + listRect.height);
      expect(to.y).toBeGreaterThanOrEqual(listRect.y);
      expect(to.y).toBeLessThanOrEqual(listRect.y + listRect.height);
    }
  });

  it('does not shrink a screen.scrollTo() drag into a small nested scrollable field at the centre', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      unit: 'dp' as const,
      viewport: { width: 914, height: 411 },
      nodes: [
        { depth: 0, role: 'android.widget.ScrollView', scrollable: true, hiddenBelow: false, rect: { x: 0, y: 0, width: 914, height: 411 } },
        { depth: 1, role: 'android.widget.EditText', scrollable: true, hiddenBelow: true, rect: { x: 100, y: 180, width: 700, height: 60 } },
      ],
    }));
    h.fake.respond('settle', () => ({ settled: true, waitedMs: 0, frames: 0 }));
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    const [firstSwipe] = h.fake.of('swipe') as { from: { y: number } }[];
    expect(firstSwipe!.from.y).toBeGreaterThan(240);
  });

  it('drags once more when a drag moved nothing while the list still reports rows past the edge', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    screens(h, [list(0, true), list(0, true), list(0, true), list(90, false)]);
    const before = h.fake.calls.length;
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(h.fake.of('swipe', before)).toHaveLength(5);
  });

  it('reads again when the screen does not come to rest, so a tree from before the drag does not end the scroll', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    screens(h, [scrolled(0), scrolled(0), scrolled(300), scrolled(300), scrolled(300)]);
    const before = h.fake.calls.length;
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(h.fake.of('swipe', before)).toHaveLength(3);
  });

  it.each([
    ['rewrite themselves at the edge', (drags: number) => scrolled(Math.min(600, drags * 300)), () => `beat ${Math.floor(Date.now() / 100)}`],
    ['rewrite themselves in a list that says it shows its end', (drags: number) => list(Math.min(200, drags * 100), drags < 2), () => `beat ${Math.floor(Date.now() / 100)}`],
    ['rewrite themselves about once in the time that a drag takes', (drags: number) => scrolled(Math.min(600, drags * 300)), (_drags: number, ms: number) => `beat ${Math.floor(ms / 700)}`],
    ['rewrite the second of their two lines', (drags: number) => scrolled(Math.min(600, drags * 300)), () => `line one\nbeat ${Math.floor(Date.now() / 100)}`],
    ['stay in place while each drag brings the next page', () => scrolled(0), (drags: number) => `page ${Math.min(3, drags)}`],
  ] as const)('drags until a drag changes nothing but what changes without one, beside a button that pulses, with rows that %s', async (_rows, shows, says) => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    let drags = 0;
    h.fake.respond('swipe', async () => {
      await sleep(80);
      drags += 1;
      return null;
    });
    let reads = 0;
    const from = Date.now();
    h.fake.respond('snapshot', () => {
      reads += 1;
      const base = shows(drags);
      const nodes = base.nodes.map((node) => {
        if (node.label === 'Scroller') return { ...node, label: `Scroller, ${says(drags, Date.now() - from)}` };
        const grown = (reads % 3) * 0.7;
        const { rect } = node;
        if (node.label !== 'Back' || rect === undefined) return node;
        return { ...node, rect: { x: rect.x - grown / 2, y: rect.y - grown / 2, width: rect.width + grown, height: rect.height + grown } };
      });
      return { ...base, nodes };
    });
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(drags).toBe(6);
  });

  it('keeps dragging a list that a drag leaves creeping a point at a time, which adds up to a scroll and is no row that changes in place', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    let drags = 0;
    let creep: number[] = [];
    h.fake.respond('swipe', () => {
      drags += 1;
      creep = drags === 1 ? [1, 1, 2, 3, 4] : [];
      return null;
    });
    h.fake.respond('snapshot', () => scrolled(creep.shift() ?? Math.min(600, drags * 300)));
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(drags).toBe(6);
  });

  it.each([
    ['says that it loads until it is read at rest', [', loading', ', loading']],
    ['counts up as it loads over the read at rest and the next one', [', 10%', ', 10%', ', 90%']],
  ] as const)('keeps dragging a pager whose next page %s', async (_says, loading) => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    let drags = 0;
    let readsSinceDrag = 0;
    h.fake.respond('swipe', async () => {
      await sleep(80);
      drags += 1;
      readsSinceDrag = 0;
      return null;
    });
    h.fake.respond('snapshot', () => {
      const loads = drags > 0 && drags <= 3 ? (loading[readsSinceDrag] ?? '') : '';
      readsSinceDrag += 1;
      const says = `Page ${Math.min(3, drags)}${loads}`;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.label === 'Scroller' ? { ...node, label: says } : node)) };
    });
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'right' }, operation());
    expect(drags).toBe(4);
  });

  it('never reads a truncated capture as unchanged, so a capped tree does not end the scroll', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    const cut = { ...scrolled(0), truncated: true };
    screens(h, [scrolled(0), cut, cut, cut, scrolled(0), scrolled(0)]);
    const before = h.fake.calls.length;
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(h.fake.calls.slice(before).filter((call) => call.method === 'swipe')).toHaveLength(9);
  });

  it('drags inside a node\'s own box, and stops after one drag when it is at its edge already', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    const scroller = named(root, 'Scroller');
    await h.handle.perform!(scroller.ref, { kind: 'scrollTo', edge: 'top' }, operation());
    const swipes = h.fake.of('swipe');
    expect(swipes).toEqual([{ from: { x: 195, y: 420 }, to: { x: 195, y: 620 }, durationMs: 60 }]);
  });

  it('keeps dragging the box it measured when the node\'s own label changes as it scrolls', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    const scroller = named(root, 'Scroller');
    let reads = 0;
    h.fake.respond('snapshot', () => {
      reads += 1;
      const base = scrolled(0);
      const label = reads <= 1 ? 'Scroller' : 'Scroller, row 20';
      return { ...base, nodes: base.nodes.map((node) => (node.label === 'Scroller' ? { ...node, label } : node)) };
    });
    await h.handle.perform!(scroller.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    const swipes = h.fake.of('swipe');
    expect(swipes.length).toBeGreaterThan(0);
    expect(swipes).toEqual(swipes.map(() => expect.objectContaining({ from: { x: 195, y: 620 } })));
  });

  it.each([
    { edge: 'bottom', viewport: { width: 1280, height: 800 }, dialog: { x: 440, y: 200, width: 400, height: 360 }, bar: { x: 0, y: 740, width: 1280, height: 60 } },
    { edge: 'right', viewport: { width: 914, height: 411 }, dialog: { x: 257, y: 120, width: 400, height: 170 }, bar: { x: 866, y: 0, width: 48, height: 411 } },
    { edge: 'left', viewport: { width: 914, height: 411 }, dialog: { x: 257, y: 120, width: 400, height: 170 }, bar: { x: 0, y: 0, width: 48, height: 411 } },
  ])('scrolls inside an open dialog when the launcher draws a taskbar or 3-button nav bar at the $edge edge', async ({ viewport, dialog, bar }) => {
    const app = { bundleId: 'com.example.app' };
    const taskbar = { windowId: 'taskbar', bundleId: 'com.google.android.apps.nexuslauncher', hittable: true };
    const h = harness({ platform: 'android', transition: 0 });
    h.fake.respond('snapshot', () => ({
      appBundleId: app.bundleId,
      unit: 'dp' as const,
      viewport,
      nodes: [
        { depth: 0, role: 'androidx.recyclerview.widget.RecyclerView', windowId: 'main', ...app, scrollable: true, hittable: false, rect: { x: 0, y: 0, ...viewport } },
        { depth: 0, role: 'android.widget.FrameLayout', windowId: 'dialog', ...app, hittable: true, rect: dialog },
        { depth: 0, role: 'android.widget.FrameLayout', ...taskbar, rect: bar },
      ],
    }));
    h.fake.respond('settle', () => ({ settled: true, waitedMs: 0, frames: 0 }));
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    const [swipe] = h.fake.of('swipe') as { from: { y: number }; to: { y: number } }[];
    expect(swipe!.from.y).toBeGreaterThan(dialog.y);
    expect(swipe!.from.y).toBeLessThan(dialog.y + dialog.height);
    expect(swipe!.to.y).toBeGreaterThan(dialog.y);
    expect(swipe!.to.y).toBeLessThan(dialog.y + dialog.height);
  });

  it('refuses a node with no area on screen as having no bounds, not as covered by a keyboard', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    const hidden = named(root, 'Hidden');
    await expect(h.handle.perform!(hidden.ref, { kind: 'scrollTo', edge: 'bottom' }, operation())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringContaining('has no bounds on screen'),
    });
  });

  it('starts no pass the budget cannot finish, so it fails with its own reason, within the budget', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    let loaded = 0;
    h.fake.respond('swipe', async () => {
      await sleep(100);
      return null;
    });
    h.fake.respond('snapshot', async () => {
      await sleep(10);
      return scrolled(((loaded += 1) % 2) * 250);
    });
    const started = Date.now();
    const failure = await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation(900)).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'OPERATION_TIMEOUT', message: expect.stringMatching(/^the content was still moving after 3 drags when the budget ran out$/) });
    expect(Date.now() - started).toBeLessThanOrEqual(900);
  });

  it('counts every drag it sent in its timeout message, not the reads between them', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    let loaded = 0;
    h.fake.respond('snapshot', async () => {
      await sleep(60);
      return scrolled(((loaded += 1) % 2) * 250);
    });
    const before = h.fake.calls.length;
    const failure = await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation(1_500)).catch((cause: unknown) => cause);
    const drags = h.fake.of('swipe', before).length;
    expect(drags).toBeGreaterThan(3);
    expect(failure).toMatchObject({ code: 'OPERATION_TIMEOUT', message: `the content was still moving after ${drags} drags when the budget ran out` });
  });

  it('says the screen could not be read whole when every capture is truncated', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    h.fake.respond('snapshot', async () => {
      await sleep(60);
      return { ...scrolled(0), truncated: true };
    });
    const failure = await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation(600)).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'OPERATION_TIMEOUT', message: expect.stringContaining('read with nodes left out (the tree was cut)') });
  });
});
