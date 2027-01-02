import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError, formatPinnedRef } from 'agent-device';
import { launch } from '@e2e-dev/core';
import type { LocatorExpression } from '@e2e-dev/core/engine';
import { expect as check } from 'e2e';
import { ORIGIN_WARNING } from '../../src/errors.ts';
import { autoAdvanceTimers, sleep } from '../helpers/engine.ts';
import { ANDROID_APP_PACKAGE, ANDROID_ID_SNAPSHOT, SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { harness, keyboardOn, openHandle, operation } from '../helpers/harness.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('screen.keyboard.bounds', () => {
  const frame = { x: 0, y: 583, width: 390, height: 261 };

  it('requires an open app and reads only the capture that settled', async () => {
    autoAdvanceTimers();
    const h = harness();
    await using context = await launch(h.engine);
    const keys = context.screen.keyboard;
    await expect(keys.bounds()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
    await context.app.open();
    let captures = 0;
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      keyboard: ++captures === 1 ? { kind: 'tree-rejected', derivation: 'docked-tree' } : { kind: 'visible', frame },
    }));
    expect(await keys.bounds()).toEqual(frame);
    expect(captures).toBe(2);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, truncated: true }));
    await expect(keys.bounds()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: false });
  });

  it('waits for a rejected frame even when iOS can already see the keyboard', async () => {
    autoAdvanceTimers();
    const h = harness({ device: 'iPhone', transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const rejected = { kind: 'tree-rejected', derivation: 'docked-tree' } as const;
    const moving = { ...SETTINGS_SNAPSHOT, keyboard: { ...rejected, visible: true } };
    h.fake.respond('capture.snapshot', () => moving);
    expect(await screen.keyboard.isShown()).toBe(true);
    await expect(screen.keyboard.bounds()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: false });

    let reads = 0;
    h.fake.respond('capture.snapshot', () => ++reads === 1 ? moving : { ...SETTINGS_SNAPSHOT, keyboard: { kind: 'visible', frame } });
    expect(await screen.keyboard.bounds()).toEqual(frame);
    expect(reads).toBe(2);

    const nodes = [...SETTINGS_NODES, { type: 'Key', rect: { x: 10, y: 710, width: 30, height: 50 } }];
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes, keyboard: { ...rejected, visible: false } }));
    expect(await screen.keyboard.bounds()).toBeNull();
  });

  it('names the keyboard read that exceeded its action timeout', async () => {
    vi.useFakeTimers();
    const h = harness();
    const keys = keyboardOn(await openHandle(h));
    h.fake.respond('capture.snapshot', async () => {
      await sleep(30_001);
      return SETTINGS_SNAPSHOT;
    });
    const pending = expect(keys.bounds()).rejects.toMatchObject({
      code: 'OPERATION_TIMEOUT', message: expect.stringContaining('screen.keyboard.bounds'),
    });
    await vi.runAllTimersAsync();
    await pending;
  });

  it('includes the iOS suggestion strip and reads again after dismissal', async () => {
    const h = harness({ device: 'iPhone' });
    await using context = await launch(h.engine);
    await context.app.open();
    const keys = context.screen.keyboard;
    const strip = { type: 'Other', identifier: 'SystemInputAssistantView', rect: { x: 0, y: 546, width: 402, height: 44 } };
    const capture = { ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, strip], viewport: { width: 402, height: 874 } };
    const docked = { x: 12, y: 590, width: 378, height: 284 };
    const before = h.fake.calls.length;
    h.fake.respond('capture.snapshot', () => ({ ...capture, keyboard: { kind: 'derived', derivation: 'docked-tree', frame: docked } }));
    expect(await keys.bounds()).toEqual({ x: 0, y: 546, width: 402, height: 328 });
    h.fake.respond('capture.snapshot', () => ({ ...capture, keyboard: { kind: 'absent' } }));
    expect(await keys.bounds()).toBeNull();
    expect(h.fake.methods().slice(before)).toEqual(['capture.snapshot', 'capture.snapshot']);
  });

  it('preserves Android coordinates when the keyboard covers half a dp of a reply', async () => {
    const h = harness({ platform: 'android', device: 'emulator-5554', bundleId: ANDROID_APP_PACKAGE });
    await using context = await launch(h.engine);
    await context.app.open();
    const ime = { x: 0, y: 523.5, width: 390, height: 320.5 };
    h.fake.respond('capture.snapshot', () => ({
      ...ANDROID_ID_SNAPSHOT, viewport: { width: 390, height: 844 }, truncated: true,
      coordinates: { unit: 'dp', pixelDensity: 2 }, keyboard: { kind: 'visible', frame: ime },
    }));
    const { screen } = context;
    const box = await screen.getByTestId('greeting').boundingBox();
    const keyboard = await screen.keyboard.bounds();
    expect(keyboard).toEqual(ime);
    expect(await screen.aboveKeyboard(screen.getByTestId('greet')).count()).toBe(1);
    expect(box!.y + box!.height - keyboard!.y).toBe(0.5);
  });

  it('clips a floating keyboard without spanning a gap to a detached strip', async () => {
    const h = harness();
    const keys = keyboardOn(await openHandle(h));
    const strip = { type: 'Other', identifier: 'SystemInputAssistantView' };
    const floating = { x: 100, y: 300, width: 180, height: 200 };
    const roundingError = 1e-9;
    for (const accessory of [
      { rect: { x: 100, y: 200, width: 180, height: 44 } },
      { rect: { x: 0, y: 256, width: 100, height: 44 } },
      { rect: { x: 280, y: 256, width: 100, height: 44 } },
      { rect: { x: 80, y: 300, width: 220, height: 44 } },
      { rect: { x: 0, y: 256, width: 100 + roundingError, height: 44 } },
      { rect: { x: 280 - roundingError, y: 256, width: 100, height: 44 } },
      { rect: { x: 80, y: 300 - roundingError, width: 220, height: 44 } },
      { rect: { x: 100, y: 256, width: 180, height: 44 }, visibleToUser: false },
    ]) {
      const nodes = [...SETTINGS_NODES, { ...strip, ...accessory }];
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes, keyboard: { kind: 'visible', frame: floating } }));
      expect(await keys.bounds()).toEqual(floating);
    }
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'visible', frame: { ...floating, x: 300 } } }));
    expect(await keys.bounds()).toEqual({ ...floating, x: 300, width: 90 });
  });

  it('waits for a keyboard still below the screen to slide in', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    const keys = keyboardOn(await openHandle(h));
    const belowScreen = { ...frame, y: 844 };
    const slidingReads = 2;
    let reads = 0;
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'visible', frame: ++reads <= slidingReads ? belowScreen : frame } }));
    expect(await keys.bounds()).toEqual(frame);
    expect(reads).toBe(slidingReads + 1);
  });

  it('refuses to guess a frame when the keyboard is shown but cannot be placed', async () => {
    autoAdvanceTimers();
    const h = harness();
    await openHandle(h);
    const keys = keyboardOn(h.handle);
    for (const [capture, reason] of [
      [{ keyboard: { kind: 'visibility-only', visible: true } }, 'screen coordinates'],
      [{ nodes: [...SETTINGS_NODES, { type: 'Key', rect: frame }] }, 'screen coordinates'],
      [{ nodes: ANDROID_ID_SNAPSHOT.nodes, keyboard: { kind: 'visible', frame } }, 'screen coordinates'],
      [{ keyboard: { kind: 'visible', frame: { ...frame, x: 390 } } }, 'outside the screen'],
      [{ keyboard: { kind: 'visible', frame: { ...frame, y: 4583 } } }, 'outside the screen'],
      [{ keyboard: { kind: 'visible', frame }, warnings: [ORIGIN_WARNING] }, 'window has no known position'],
    ] as const) {
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, ...capture }));
      expect(await keys.isShown()).toBe(true);
      await expect(keys.bounds()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining(reason) });
    }
  });
});

describe('screen.aboveKeyboard', () => {
  const viewport = { width: 390, height: 844 };

  it('compares the reply and keyboard in one capture even when their edges move together', async () => {
    const h = harness({ platform: 'android', device: 'emulator-5554', bundleId: ANDROID_APP_PACKAGE });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const reply = screen.aboveKeyboard(screen.getByTestId('greeting'));
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      const [top, bottom] = ([[524, 525], [523.5, 524], [524, 525], [524, 524]] as const)[reads++]!;
      return {
        ...ANDROID_ID_SNAPSHOT,
        viewport,
        keyboard: { kind: 'visible', frame: { x: 0, y: top, width: 390, height: 844 - top } },
        nodes: ANDROID_ID_SNAPSHOT.nodes.map((node) =>
          node.identifier === 'greeting' ? { ...node, rect: { x: 10, y: bottom - 44, width: 200, height: 44 } } : node,
        ),
      };
    });
    for (const count of [0, 0, 0, 1]) expect(await reply.count()).toBe(count);
    expect(reads).toBe(4);
  });

  it('rejects a one-point overlap with an iOS suggestion strip identified only by role', async () => {
    const h = harness();
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const row = screen.aboveKeyboard(screen.getByTestId('ABOUT'));
    const frame = { x: 0, y: 207, width: 390, height: 637 };
    for (const [role, top, matches] of [
      ['UIToolbar', 207, 1],
      ['TUISystemInputAssistantView', 163, 0],
      ['TUISystemInputAssistantPageView', 163, 0],
      ['TUIPredictionView', 163, 0],
      ['TUIPredictionViewCell', 163, 0],
    ] as const) {
      const strip = { type: 'Other', role, rect: { x: 0, y: 163, width: 390, height: 44 } };
      h.fake.respond('capture.snapshot', () => ({
        ...SETTINGS_SNAPSHOT, viewport, nodes: [...SETTINGS_NODES, strip], keyboard: { kind: 'derived', derivation: 'docked-tree', frame },
      }));
      expect(await row.count(), role).toBe(matches);
      expect((await screen.keyboard.bounds())?.y, role).toBe(top);
    }
  });

  it('matches a control and joins a strip whose edges meet the keyboard only after rounding', async () => {
    const h = harness({ device: 'iPhone', transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const keyboardY = 500.6666666666667;
    const flush = { x: 0, y: 460.3333333333333, width: 390, height: 40.333333333333336 };
    expect(flush.y + flush.height).toBeLessThan(keyboardY);
    const keyboard = { kind: 'visible', frame: { x: 0, y: keyboardY, width: 390, height: 844 - keyboardY } };
    const strip = { type: 'Other', identifier: 'SystemInputAssistantView', rect: flush };
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, keyboard, nodes: [...SETTINGS_NODES, strip] }));
    expect((await screen.keyboard.bounds())?.y).toBe(flush.y);

    const roundedUp = { ...flush, y: 300.6666666666667, height: 20.666666666666668 };
    const top = 321.3333333333333;
    expect(roundedUp.y + roundedUp.height).toBeGreaterThan(top);
    const row = screen.aboveKeyboard(screen.getByTestId('ABOUT'));
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT, viewport,
      keyboard: { kind: 'visible', frame: { x: 0, y: top, width: 390, height: 844 - top } },
      nodes: SETTINGS_NODES.map((node) => node.identifier === 'ABOUT' ? { ...node, rect: roundedUp } : node),
    }));
    expect(await row.count()).toBe(1);
    await row.tap();
    expect(h.fake.methods()).toContain('interactions.press');
  });

  it('checks Send again when tapping after a visibility check', async () => {
    autoAdvanceTimers();
    const h = harness({ device: 'iPhone', transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const send = screen.aboveKeyboard(screen.locator('role=button id=send enabled=true hittable=true'));
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      const stale = ++reads === 2;
      const currentRef = reads === 1 ? '@e2' : '@e4';
      const button = {
        index: 1, parentIndex: 0, depth: 1, ref: stale ? '@e3' : currentRef,
        type: 'button', identifier: 'send', enabled: true, hittable: true,
        rect: { x: 320, y: stale ? 788 : 502, width: 44, height: 44 },
      };
      return {
        ...SETTINGS_SNAPSHOT,
        viewport,
        nodes: [SETTINGS_NODES[0], button, { type: 'Other', identifier: 'SystemInputAssistantView', rect: { x: 0, y: 546, width: 390, height: 44 } }],
        keyboard: reads === 3
          ? { kind: 'tree-rejected', derivation: 'docked-tree' }
          : { kind: 'derived', derivation: 'docked-tree', frame: { x: 0, y: 590, width: 390, height: 254 } },
      };
    });
    expect(await send.isVisible()).toBe(true);
    await expect(send.tap()).resolves.toBeUndefined();
    expect(reads).toBe(4);
    expect(h.fake.methods().filter((name) => name === 'interactions.press')).toHaveLength(1);
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e4' });
  });

  it('waits for a docked frame before pressing even when a key is already on screen', async () => {
    autoAdvanceTimers();
    const h = harness({ device: 'iPhone', transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const row = screen.aboveKeyboard(screen.getByTestId('ABOUT'));
    const moving = {
      ...SETTINGS_SNAPSHOT, viewport,
      nodes: [...SETTINGS_NODES, { type: 'Key', rect: { x: 10, y: 710, width: 30, height: 50 } }],
      keyboard: { kind: 'tree-rejected', derivation: 'docked-tree' },
    };
    h.fake.respond('capture.snapshot', () => moving);
    expect(await screen.keyboard.isShown()).toBe(true);
    await expect(row.tap({ timeout: 400 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(h.fake.methods()).not.toContain('interactions.press');

    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      if (++reads === 1) return moving;
      const nodes = SETTINGS_NODES.map((node) => node.identifier === 'ABOUT' ? { ...node, ref: '@e42' } : node);
      return {
        ...SETTINGS_SNAPSHOT, viewport, nodes,
        keyboard: { kind: 'derived', derivation: 'docked-tree', frame: { x: 0, y: 590, width: 390, height: 254 } },
      };
    });
    await row.tap();
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e42' });
  });

  it('retries a cut tree before pressing and never presses while the keyboard state is unknown', async () => {
    autoAdvanceTimers();
    const h = harness({ device: 'iPhone', transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const row = screen.aboveKeyboard(screen.getByTestId('ABOUT'));
    const cut = { ...SETTINGS_SNAPSHOT, truncated: true };
    h.fake.respond('capture.snapshot', () => cut);
    await expect(row.tap({ timeout: 400 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(h.fake.methods()).not.toContain('interactions.press');

    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      if (++reads === 1) return cut;
      const y = reads === 2 ? 163 : 164;
      return {
        ...SETTINGS_SNAPSHOT, viewport,
        nodes: SETTINGS_NODES.map((node) => node.identifier === 'ABOUT' ? { ...node, ref: `@e${40 + reads}` } : node),
        keyboard: { kind: 'visible', frame: { x: 0, y, width: 390, height: 844 - y } },
      };
    });
    await row.tap();
    expect(h.fake.methods().filter((name) => name === 'interactions.press')).toHaveLength(1);
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e43' });
  });

  it('waits for a complete tree when the keys alone could miss a suggestion strip', async () => {
    autoAdvanceTimers();
    const h = harness({ device: 'iPhone', transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const row = screen.aboveKeyboard(screen.getByTestId('ABOUT'));
    const frame = { x: 0, y: 207, width: 390, height: 637 };
    const keys = { type: 'Keyboard', rect: frame };
    const keyboard = { kind: 'derived', derivation: 'docked-tree', frame };
    const cut = { ...SETTINGS_SNAPSHOT, viewport, keyboard, nodes: [...SETTINGS_NODES, keys], truncated: true };
    h.fake.respond('capture.snapshot', () => cut);
    expect(await screen.keyboard.isShown()).toBe(true);
    await expect(screen.keyboard.bounds()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: false });
    await expect(row.tap({ timeout: 400 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(h.fake.methods()).not.toContain('interactions.press');

    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      if (++reads === 1) return cut;
      const y = reads === 2 ? 163 : 164;
      const strip = { type: 'Other', role: 'TUIPredictionView', rect: { x: 0, y, width: 390, height: 44 } };
      const nodes = SETTINGS_NODES.map((node) => node.identifier === 'ABOUT' ? { ...node, ref: `@e${40 + reads}` } : node);
      return { ...SETTINGS_SNAPSHOT, viewport, keyboard, nodes: [...nodes, keys, strip] };
    });
    await row.tap();
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e43' });
  });

  it('rechecks clearance when a transition refreshes the target before the press', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 150 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      const y = ++reads === 2 ? 163.5 : 164;
      return {
        ...SETTINGS_SNAPSHOT, viewport,
        nodes: SETTINGS_NODES.map((node) => node.identifier === 'ABOUT' ? { ...node, ref: `@e${40 + reads}` } : node),
        keyboard: { kind: 'visible', frame: { x: 0, y, width: 390, height: 844 - y } },
      };
    });
    await screen.aboveKeyboard(screen.getByTestId('ABOUT')).tap();
    expect(h.fake.methods().filter((name) => name === 'interactions.press')).toHaveLength(1);
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e43' });
  });

  it.each([
    ['numbered', true],
    ['unnumbered', false],
  ])('rechecks a drag source when a %s capture for the drop target moves the keyboard over it', async (_captures, numbered) => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    let reads = 0;
    let covering = true;
    h.fake.respond('capture.snapshot', () => {
      const y = ++reads > 1 && covering ? 163 : 164;
      const generation = numbered ? { refsGeneration: reads } : {};
      return { ...SETTINGS_SNAPSHOT, viewport, ...generation, keyboard: { kind: 'visible', frame: { x: 0, y, width: 390, height: 844 - y } } };
    });
    const source = screen.aboveKeyboard(screen.getByTestId('ABOUT'));
    const back = screen.getByRole('button', { name: 'Back' });
    const drags = () => h.fake.methods().filter((name) => name === 'interactions.drag');
    await expect(source.dragTo(back, { timeout: 1_000 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(drags()).toHaveLength(0);

    covering = false;
    await source.dragTo(back);
    expect(drags()).toHaveLength(1);
  });

  it.each(['dragTo', 'fill'] as const)('sends %s to a control nested in a lookalike that every capture renumbers', async (action) => {
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const twin = { type: 'TextField', label: 'Note', enabled: true, hittable: true, rect: { x: 0, y: 70, width: 390, height: 44 } };
    const nodes = [...SETTINGS_NODES, { ...twin, ref: '@e20', index: 11, parentIndex: 0, depth: 1 }, { ...twin, ref: '@e21', index: 12, parentIndex: 11, depth: 2 }];
    let refsGeneration = 0;
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, nodes, refsGeneration: ++refsGeneration, keyboard: { kind: 'visible', frame: { x: 0, y: 164, width: 390, height: 680 } } }));
    const note = screen.aboveKeyboard(screen.getByLabel('Note'));
    if (action === 'fill') await note.fill('hi', { timeout: 500 });
    else await note.dragTo(screen.getByRole('button', { name: 'Back' }), { timeout: 500 });
    const newest = formatPinnedRef('e21', refsGeneration);
    const sent = action === 'fill' ? h.fake.lastArgs('interactions.fill') : h.fake.lastArgs('interactions.drag');
    expect(sent).toMatchObject(action === 'fill' ? { ref: newest } : { source: newest });
  });

  it.each([
    ['closes', { kind: 'absent' }],
    ['covers the control', { kind: 'visible', frame: { x: 0, y: 163, width: 390, height: 681 } }],
  ])('sends no scrollTo when the keyboard %s after the lookup', async (_change, changed) => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const open = { kind: 'visible', frame: { x: 0, y: 164, width: 390, height: 680 } };
    const row = screen.aboveKeyboard(screen.getByTestId('ABOUT'));
    let reads = 0;
    let after: object = changed;
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, keyboard: ++reads === 1 ? open : after }));
    const swipes = () => h.fake.methods().filter((name) => name === 'interactions.swipe').length;
    await expect(row.scrollTo('bottom', { timeout: 1_000 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(swipes()).toBe(0);

    after = open;
    await row.scrollTo('bottom');
    expect(swipes()).toBeGreaterThan(0);
  });

  const cutRow = (y: number) => [
    ...SETTINGS_NODES.slice(0, 1),
    { ref: '@e30', index: 1, parentIndex: 0, depth: 1, type: 'ScrollView', rect: { x: 0, y: 100, width: 390, height: 600 } },
    { ref: '@e31', index: 2, parentIndex: 1, depth: 2, type: 'button', label: 'Row', enabled: true, hittable: true, rect: { x: 0, y, width: 390, height: 44 } },
  ];

  it.each([
    ['scrollIntoView', 'the keyboard closes', 80, { kind: 'absent' }],
    ['scrollIntoView', 'the control slides behind the keyboard', 480, undefined],
    ['tap', 'the keyboard closes', 80, { kind: 'absent' }],
    ['tap', 'the control slides behind the keyboard', 480, undefined],
    ['screenshot', 'the keyboard closes', 80, { kind: 'absent' }],
    ['screenshot', 'the control slides behind the keyboard', 480, undefined],
  ] as const)('sends no input for %s when %s before the control is scrolled into view', async (action, _change, movedTo, changed) => {
    autoAdvanceTimers();
    const h = harness({ transition: 0, snapshot: 'interactive' });
    await using context = await launch(h.engine);
    await context.app.open();
    const open = { kind: 'visible', frame: { x: 0, y: 500, width: 390, height: 344 } };
    const row = context.screen.aboveKeyboard(context.screen.getByRole('button', { name: 'Row' }));
    const inputs = () => h.fake.methods().filter((name) => name === 'interactions.pan' || name === 'interactions.press');
    const act = { scrollIntoView: () => row.scrollIntoView({ timeout: 1_000 }), tap: () => row.tap({ position: { x: 5, y: 30 }, timeout: 1_000 }), screenshot: () => row.screenshot() }[action];
    let reads = 0;
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, nodes: cutRow(++reads === 1 ? 80 : movedTo), keyboard: reads === 1 ? open : changed ?? open }));
    await expect(act()).rejects.toMatchObject({ code: expect.stringMatching(/^(LOCATOR_NOT_FOUND|ACTION_FAILED)$/) });
    expect(reads).toBeGreaterThan(1);
    expect(inputs()).toEqual([]);

    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, nodes: cutRow(80), keyboard: open }));
    await row.scrollIntoView();
    expect(inputs()).toEqual(['interactions.pan']);
  });

  it('keeps a drop target from the newest unnumbered capture as it was located', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const drop = { type: 'static-text', label: 'Drop', rect: { x: 0, y: 70, width: 390, height: 44 }, depth: 1 };
    const nodes = [...SETTINGS_NODES, { ...drop, ref: '@e20', index: 11, parentIndex: 0 }, { ...drop, ref: '@e21', index: 12, parentIndex: 11, depth: 2 }];
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, nodes, keyboard: { kind: 'visible', frame: { x: 0, y: 164, width: 390, height: 680 } } }));
    await screen.getByTestId('ABOUT').dragTo(screen.aboveKeyboard(screen.getByText('Drop')), { timeout: 1_000 });
    expect(h.fake.methods().filter((name) => name === 'interactions.drag')).toHaveLength(1);
  });

  const hiddenKeyboard = { kind: 'absent' };
  const movingKeyboard = { kind: 'tree-rejected', derivation: 'docked-tree' };
  const shownKeyboard = { kind: 'visible', frame: { x: 0, y: 164, width: 390, height: 680 } };
  const offScreenKeyboard = { kind: 'visible', frame: { x: 0, y: 844, width: 390, height: 260 } };
  const settleMs = 1_750;

  it.each([
    ['hidden', hiddenKeyboard, 'no soft keyboard is shown'],
    ['never settling', movingKeyboard, 'the soft keyboard never settled on screen'],
    ['never arriving', offScreenKeyboard, 'the soft keyboard never settled on screen'],
  ])('refuses a %s keyboard with the reason, long before the timeout', async (_state, keyboard, reason) => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const row = screen.aboveKeyboard(screen.getByTestId('ABOUT'));
    const back = screen.getByTestId('BackButton');
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, keyboard }));
    const refused = { code: 'ACTION_FAILED', message: expect.stringContaining(reason) };
    const timeout = 30_000;
    const uses = [
      () => row.tap({ timeout }),
      () => row.count(),
      () => row.isVisible(),
      () => row.waitFor({ state: 'hidden', timeout }),
      () => row.or(back).count(),
      () => back.filter({ hasNot: row }).count(),
    ];
    for (const use of uses) {
      const startedAt = Date.now();
      await expect(use()).rejects.toMatchObject(refused);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(settleMs);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      await sleep(5_000);
    }
    expect(h.fake.methods()).not.toContain('interactions.press');
    await expect(row.tap({ timeout: 1_000 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
  });

  it('waits for a keyboard still below the screen to slide in', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    let reads = 0;
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, keyboard: ++reads <= 2 ? offScreenKeyboard : shownKeyboard }));
    expect(await screen.aboveKeyboard(screen.getByTestId('ABOUT')).count()).toBe(1);
    expect(reads).toBe(3);
  });

  it('waits for a keyboard that is still opening, and again once it was read open', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const row = screen.aboveKeyboard(screen.getByTestId('ABOUT'));
    let reads = 0;
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, keyboard: [hiddenKeyboard, movingKeyboard][reads++] ?? shownKeyboard }));
    expect(await row.count()).toBe(1);
    expect(reads).toBe(3);

    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, keyboard: hiddenKeyboard }));
    const closedAt = Date.now();
    await expect(row.count()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(Date.now() - closedAt).toBeGreaterThanOrEqual(settleMs);
    const captures = () => h.fake.methods().filter((name) => name === 'capture.snapshot').length;
    const before = captures();
    await expect(row.count()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(captures() - before).toBe(1);
  });

  it('waits afresh for the keyboard an action can open', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const row = screen.aboveKeyboard(screen.getByTestId('ABOUT'));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, keyboard: hiddenKeyboard }));
    await expect(row.count()).rejects.toMatchObject({ code: 'ACTION_FAILED' });

    await screen.getByRole('textbox', { name: 'Search' }).tap();
    let reads = 0;
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, keyboard: reads++ === 0 ? movingKeyboard : shownKeyboard }));
    expect(await row.count()).toBe(1);
  });

  it('does not count a slow capture as time the keyboard had to open', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const row = screen.aboveKeyboard(screen.getByTestId('ABOUT'));
    const captureMs = 2_000;
    let reads = 0;
    const slowly = (keyboards: readonly object[], last: object) => {
      reads = 0;
      h.fake.respond('capture.snapshot', async () => {
        await sleep(captureMs);
        return { ...SETTINGS_SNAPSHOT, viewport, keyboard: keyboards[reads++] ?? last };
      });
    };
    slowly([hiddenKeyboard, movingKeyboard], shownKeyboard);
    expect(await row.count()).toBe(1);

    await sleep(5_000);
    slowly([], hiddenKeyboard);
    await expect(row.count()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(reads).toBe(3);
  });

  it('waits out the timeout while an incomplete tree cannot tell whether the keyboard is shown', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, truncated: true }));
    const timeout = 5_000;
    const startedAt = Date.now();
    await expect(screen.aboveKeyboard(screen.getByTestId('ABOUT')).tap({ timeout })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(timeout);
  });

  it.each([
    ['an Android screen with too little content to read', 'android' as const, () => new AppError('COMMAND_FAILED', 'Android snapshot helper returned insufficient foreground app content', { androidSnapshotHelperFailureReason: 'content-poor-app-window' })],
    ['an iOS app not reported running yet after a link opened it', 'ios' as const, () => new AppError('COMMAND_FAILED', "app 'com.foo' is not running", { runnerErrorCode: 'APP_NOT_RUNNING' })],
  ])('reads again on %s, where an empty match would pass for a hidden control', async (_screen, platform, unreadable) => {
    autoAdvanceTimers();
    const h = harness({ platform, transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    if (platform === 'ios') await screen.navigate('myapp://orders/42');
    const about = screen.getByTestId('ABOUT');
    const row = screen.aboveKeyboard(about);
    const back = screen.getByTestId('BackButton');
    let reads = 0;
    const unreadableFor = (count = Infinity) => {
      reads = 0;
      h.fake.respond('capture.snapshot', () => {
        if (reads++ < count) throw unreadable();
        return { ...SETTINGS_SNAPSHOT, viewport, keyboard: shownKeyboard };
      });
    };
    unreadableFor();
    expect(await about.count()).toBe(0);
    expect(await back.filter({ hasNot: row }).count()).toBe(0);
    const timeout = 2_000;
    const stillUnread = { code: 'LOCATOR_NOT_FOUND' };
    const startedAt = Date.now();
    await expect(row.waitFor({ state: 'hidden', timeout })).rejects.toMatchObject(stillUnread);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(timeout);
    await expect(row.tap({ timeout })).rejects.toMatchObject(stillUnread);
    const uses = [
      () => row.count(),
      () => row.isVisible(),
      () => row.or(back).count(),
      () => check(row).toHaveCount(0, { timeout }),
      () => check(row).toBeHidden({ timeout }),
    ];
    for (const use of uses) await expect(use()).rejects.toMatchObject(stillUnread);
    await check(about).toBeHidden({ timeout });
    expect(h.fake.methods()).not.toContain('interactions.press');

    unreadableFor(2);
    expect(await row.count()).toBe(1);
    expect(reads).toBe(3);
  });

  const CAPTURE_FAILED = 'COMMAND_FAILED';
  const UNREADABLE_REASON = 'Android snapshot helper returned insufficient foreground app content';
  const UNREADABLE_DETAIL = { androidSnapshotHelperFailureReason: 'content-poor-app-window' };
  const APP = 'Settings';
  const ROW_ID = 'ABOUT';
  const ABSENT_ID = 'NO_SUCH_ROW';
  const UNREADABLE_ENDINGS = ['LOCATOR_NOT_FOUND', 'ENGINE_FAILURE', 'ACTION_FAILED'];

  const scriptUnreadable = (h: ReturnType<typeof harness>, captureMs: number, unreadableAt: (elapsedMs: number) => boolean): void => {
    const startedAt = Date.now();
    h.fake.respond('capture.snapshot', async () => {
      const unreadable = unreadableAt(Date.now() - startedAt);
      await sleep(captureMs);
      if (unreadable) throw new AppError(CAPTURE_FAILED, UNREADABLE_REASON, UNREADABLE_DETAIL);
      return { ...SETTINGS_SNAPSHOT, viewport, keyboard: shownKeyboard };
    });
  };

  it.each([
    { captureMs: 2_000, readableAt: 4_100 },
    { captureMs: 600, readableAt: 4_900 },
  ])('lets a $captureMs ms read finish that sees the screen readable from $readableAt ms', async ({ captureMs, readableAt }) => {
    autoAdvanceTimers();
    const h = harness({ platform: 'android', transition: 0, bundleId: APP });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    scriptUnreadable(h, captureMs, (at) => at < readableAt);
    await screen.aboveKeyboard(screen.getByTestId(ROW_ID)).waitFor({ state: 'visible', timeout: 5_000 });
  });

  it.each([[1_500], [3_000], [4_000]])('ends at its timeout after the screen was unreadable for %i ms and turns unreadable again', async (unreadableFor) => {
    autoAdvanceTimers();
    const h = harness({ platform: 'android', transition: 0, bundleId: APP });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const timeout = 5_000;
    const captureMs = 50;
    const unreadableAgainAt = 4_800;
    scriptUnreadable(h, captureMs, (at) => at < unreadableFor || at >= unreadableAgainAt);
    const startedAt = Date.now();
    const ending: { code?: string } = await screen.aboveKeyboard(screen.getByTestId(ABSENT_ID)).waitFor({ state: 'visible', timeout }).then(() => ({}), (cause: { code?: string }) => cause);
    expect(UNREADABLE_ENDINGS).toContain(ending.code);
    expect(Date.now() - startedAt).toBeLessThanOrEqual(timeout + captureMs);
  });

  it('leaves a keyboard that closed before the press to the next lookup', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 150 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    let reads = 0;
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, keyboard: ++reads === 2 ? hiddenKeyboard : shownKeyboard }));
    await screen.aboveKeyboard(screen.getByTestId('ABOUT')).tap();
    expect(h.fake.methods().filter((name) => name === 'interactions.press')).toHaveLength(1);
  });

  it.each([
    ['still fits above the keyboard', 164, undefined, 2],
    ['ended up behind the keyboard', 163, 'LOCATOR_NOT_FOUND', 1],
  ] as const)('looks a covered control up against the keyboard again when it %s', async (_state, top, code, presses) => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    let refsGeneration = 0;
    let covered = false;
    h.fake.respond('capture.snapshot', () => {
      const y = covered ? top : 164;
      return { ...SETTINGS_SNAPSHOT, viewport, refsGeneration: ++refsGeneration, keyboard: { kind: 'visible', frame: { x: 0, y, width: 390, height: 844 - y } } };
    });
    h.fake.respond('interactions.press', () => {
      if (covered) return {};
      covered = true;
      throw new AppError('COMMAND_FAILED', '@e4 is covered by another visible element', { reason: 'target_covered', dispatched: 'no' });
    });
    const ending = await screen.aboveKeyboard(screen.getByTestId('ABOUT')).tap({ timeout: 1_000 }).then(() => undefined, (cause: { code?: string }) => cause.code);
    expect(ending).toBe(code);
    expect(h.fake.methods().filter((name) => name === 'interactions.press')).toHaveLength(presses);
  });

  it('requires a measurable keyboard and positive target area', async () => {
    const h = harness();
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const reply = screen.aboveKeyboard(screen.getByTestId('ABOUT'));
    const capture = { ...SETTINGS_SNAPSHOT, viewport, keyboard: { kind: 'visible', frame: { x: 0, y: 164, width: 390, height: 680 } } };
    for (const rect of [undefined, { x: 0, y: 120, width: 0, height: 44 }, { x: 0, y: 120, width: 390, height: 0 }]) {
      const nodes = SETTINGS_NODES.map((node) => node.identifier === 'ABOUT' ? { ...node, rect } : node);
      h.fake.respond('capture.snapshot', () => ({ ...capture, nodes }));
      expect(await reply.count()).toBe(0);
    }
    for (const invalid of [{ warnings: [ORIGIN_WARNING] }, { keyboard: { kind: 'visibility-only', visible: true } }]) {
      h.fake.respond('capture.snapshot', () => ({ ...capture, ...invalid }));
      await expect(reply.count()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    }
    h.fake.respond('capture.snapshot', () => capture);
    expect(await reply.getByText('About').count()).toBe(1);
    expect(await screen.aboveKeyboard(screen.getByRole('button')).first().count()).toBe(1);
  });

  it('rejects a missing target or a locator from another session', async () => {
    await using first = await launch(harness().engine);
    await using other = await launch(harness().engine);
    const invalid = expect.objectContaining({ code: 'INVALID_LOCATOR', message: expect.stringContaining('screen.aboveKeyboard') });
    expect(() => Reflect.apply(first.screen.aboveKeyboard, first.screen, [])).toThrowError(invalid);
    expect(() => first.screen.aboveKeyboard(other.screen.getByText('About'))).toThrowError(invalid);
  });

  it('reads again before it judges an invalid target selector while the screen is unreadable', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    const invalid: LocatorExpression = { kind: 'custom', type: 'aboveKeyboard', value: null, scope: { kind: 'custom', type: 'selector', value: '@e3' } };
    h.fake.respond('capture.snapshot', () => {
      throw new AppError('COMMAND_FAILED', 'content-poor window', { androidSnapshotHelperFailureReason: 'content-poor-app-window' });
    });
    await expect(h.handle.locate!(invalid, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
  });

  it('keeps the target selector valid and scoped even while the keyboard is hidden', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const bad = screen.aboveKeyboard(screen.locator('@e3'));
    const label = screen.aboveKeyboard(screen.getByText('About'));
    const cell = screen.getByTestId('ABOUT').filter({ has: label });
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' } }));
    await expect(bad.count()).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(cell.count()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT, viewport, keyboard: { kind: 'visible', frame: { x: 0, y: 164, width: 390, height: 680 } },
    }));
    expect(await cell.count()).toBe(1);
    const back = screen.aboveKeyboard(screen.getByTestId('BackButton'));
    expect(await screen.getByTestId('ABOUT').filter({ has: back }).count()).toBe(0);
    expect(await back.filter({ hasText: 'Back' }).count()).toBe(1);
    expect(await label.or(back).count()).toBe(2);
  });
});
