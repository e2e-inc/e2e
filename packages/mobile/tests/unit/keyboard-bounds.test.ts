/** Soft keyboard geometry through a mobile screen over a scripted device. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from 'agent-device';
import { launch } from '@e2e-dev/core';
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
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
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
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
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
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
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
    const h = harness({ platform: 'android', device: 'emulator-5554' });
    await using context = await launch(h.engine, { app: { bundleId: ANDROID_APP_PACKAGE } });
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
    for (const accessory of [
      { rect: { x: 100, y: 200, width: 180, height: 44 } },
      { rect: { x: 0, y: 256, width: 100, height: 44 } },
      { rect: { x: 280, y: 256, width: 100, height: 44 } },
      { rect: { x: 80, y: 300, width: 220, height: 44 } },
      { rect: { x: 100, y: 256, width: 180, height: 44 }, visibleToUser: false },
    ]) {
      const nodes = [...SETTINGS_NODES, { ...strip, ...accessory }];
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes, keyboard: { kind: 'visible', frame: floating } }));
      expect(await keys.bounds()).toEqual(floating);
    }
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'visible', frame: { ...floating, x: 300 } } }));
    expect(await keys.bounds()).toEqual({ ...floating, x: 300, width: 90 });
  });

  it('refuses to guess a frame when the keyboard is shown but cannot be placed', async () => {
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
    const h = harness({ platform: 'android', device: 'emulator-5554' });
    await using context = await launch(h.engine, { app: { bundleId: ANDROID_APP_PACKAGE } });
    await context.app.open();
    const { screen } = context;
    const reply = screen.aboveKeyboard(screen.getByTestId('greeting'));
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      // The first and third keyboard tops are level with the second reply's bottom.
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
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
    await context.app.open();
    const { screen } = context;
    const row = screen.aboveKeyboard(screen.getByTestId('ABOUT'));
    // The row ends at 164. XCTest can put the suggestion strip outside the frame derived from the keys.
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

  it('checks Send again when tapping after a visibility check', async () => {
    autoAdvanceTimers();
    const h = harness({ device: 'iPhone', transition: 0 });
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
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
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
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
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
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
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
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
      // The strip covers the last point of the row until the keyboard moves down.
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
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
    await context.app.open();
    const { screen } = context;
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      // The first resolve is clear. The transition then moves the keyboard up half a point.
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

  // A capture may omit its generation, so two captures without one must not pass for the same capture.
  it.each([
    ['numbered', true],
    ['unnumbered', false],
  ])('rechecks a drag source when a %s capture for the drop target moves the keyboard over it', async (_captures, numbered) => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
    await context.app.open();
    const { screen } = context;
    let reads = 0;
    let covering = true;
    h.fake.respond('capture.snapshot', () => {
      // The source resolves clear. Later captures put the keyboard a point over it until it settles back.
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

  it('keeps a drop target from the newest unnumbered capture as it was located', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
    await context.app.open();
    const { screen } = context;
    // A device tree echoes a label up to the parent, so finding the target again by its looks would pick the parent.
    const drop = { type: 'static-text', label: 'Drop', rect: { x: 0, y: 70, width: 390, height: 44 }, depth: 1 };
    const nodes = [...SETTINGS_NODES, { ...drop, ref: '@e20', index: 11, parentIndex: 0 }, { ...drop, ref: '@e21', index: 12, parentIndex: 11, depth: 2 }];
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, nodes, keyboard: { kind: 'visible', frame: { x: 0, y: 164, width: 390, height: 680 } } }));
    await screen.getByTestId('ABOUT').dragTo(screen.aboveKeyboard(screen.getByText('Drop')), { timeout: 1_000 });
    expect(h.fake.methods().filter((name) => name === 'interactions.drag')).toHaveLength(1);
  });

  const hiddenKeyboard = { kind: 'absent' };
  // A hardware keyboard keeps the iOS soft keyboard off screen, which the device reports as a keyboard that is still moving.
  const movingKeyboard = { kind: 'tree-rejected', derivation: 'docked-tree' };
  const shownKeyboard = { kind: 'visible', frame: { x: 0, y: 164, width: 390, height: 680 } };
  /** How long a lookup waits for a keyboard to open and settle. */
  const settleMs = 1_750;

  it.each([
    ['hidden', hiddenKeyboard, 'no soft keyboard is shown'],
    ['never settling', movingKeyboard, 'the soft keyboard never settled on screen'],
  ])('refuses a %s keyboard with the reason, long before the timeout', async (_state, keyboard, reason) => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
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
      // Another branch that matches does not answer for the keyboard.
      () => row.or(back).count(),
      () => back.filter({ hasNot: row }).count(),
    ];
    for (const use of uses) {
      const startedAt = Date.now();
      await expect(use()).rejects.toMatchObject(refused);
      // The keyboard gets the time it takes to open and settle, not the lookup's timeout.
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(settleMs);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      // A pause lets the next lookup wait afresh.
      await sleep(5_000);
    }
    expect(h.fake.methods()).not.toContain('interactions.press');
    // A timeout shorter than the wait ends first.
    await expect(row.tap({ timeout: 1_000 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
  });

  it('waits for a keyboard that is still opening, and again once it was read open', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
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
    // A lookup right after the refusal still belongs to the same wait, so one capture answers it.
    const captures = () => h.fake.methods().filter((name) => name === 'capture.snapshot').length;
    const before = captures();
    await expect(row.count()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(captures() - before).toBe(1);
  });

  it('waits afresh for the keyboard an action can open', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
    await context.app.open();
    const { screen } = context;
    const row = screen.aboveKeyboard(screen.getByTestId('ABOUT'));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, keyboard: hiddenKeyboard }));
    await expect(row.count()).rejects.toMatchObject({ code: 'ACTION_FAILED' });

    // The tap focuses a field, and its keyboard is still sliding in at the next lookup.
    await screen.getByRole('textbox', { name: 'Search' }).tap();
    let reads = 0;
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, keyboard: reads++ === 0 ? movingKeyboard : shownKeyboard }));
    expect(await row.count()).toBe(1);
  });

  it('does not count a slow capture as time the keyboard had to open', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
    await context.app.open();
    const { screen } = context;
    const row = screen.aboveKeyboard(screen.getByTestId('ABOUT'));
    const captureMs = 2_000;
    let reads = 0;
    /** Captures that each take longer than a keyboard takes to open. */
    const slowly = (keyboards: readonly object[], last: object) => {
      reads = 0;
      h.fake.respond('capture.snapshot', async () => {
        await sleep(captureMs);
        return { ...SETTINGS_SNAPSHOT, viewport, keyboard: keyboards[reads++] ?? last };
      });
    };
    slowly([hiddenKeyboard, movingKeyboard], shownKeyboard);
    expect(await row.count()).toBe(1);

    // A keyboard that stays away is refused on the first capture that starts after the wait.
    await sleep(5_000);
    slowly([], hiddenKeyboard);
    await expect(row.count()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(reads).toBe(3);
  });

  it('waits out the timeout while an incomplete tree cannot tell whether the keyboard is shown', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
    await context.app.open();
    const { screen } = context;
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, truncated: true }));
    const timeout = 5_000;
    const startedAt = Date.now();
    await expect(screen.aboveKeyboard(screen.getByTestId('ABOUT')).tap({ timeout })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(timeout);
  });

  /** Screens the device cannot read yet, by the reason it gives and the detail the engine knows it by. */
  const UNREADABLE_SCREENS = [
    { screen: 'an Android screen with too little content to read', platform: 'android', reason: 'Android snapshot helper returned insufficient foreground app content', detail: { androidSnapshotHelperFailureReason: 'content-poor-app-window' } },
    { screen: 'an iOS app not reported running yet after a link opened it', platform: 'ios', reason: "app 'com.foo' is not running", detail: { runnerErrorCode: 'APP_NOT_RUNNING' } },
  ] as const;
  /** How long each capture of such a screen takes, in ms: no time, as long as a device takes, unevenly, and one the timeout cuts off. */
  const CAPTURE_TIMES = [
    { times: [0], cutOff: 0 },
    { times: [600], cutOff: 0 },
    { times: [60, 80], cutOff: 0 },
    { times: [50, 5_000], cutOff: 1 },
  ] as const;
  const STAYED_UNREADABLE = "screen.aboveKeyboard waited for the app's screen, but it stayed unreadable: snapshot failed:";
  const LINK = 'myapp://orders/42';

  it.each(UNREADABLE_SCREENS.flatMap((unreadable) => CAPTURE_TIMES.map((capture) => ({ ...unreadable, ...capture }))))(
    'waits for $screen and says why it stayed unreadable, with captures taking $times ms',
    async ({ platform, reason, detail, times, cutOff }) => {
      autoAdvanceTimers();
      const h = harness({ platform, transition: 0 });
      await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
      await context.app.open();
      const { screen } = context;
      if (platform === 'ios') await screen.navigate(LINK);
      const about = screen.getByTestId('ABOUT');
      const row = screen.aboveKeyboard(about);
      const back = screen.getByTestId('BackButton');
      let reads = 0;
      /** Captures the device has not answered yet. */
      let pending = 0;
      /** Captures that fail as unreadable, the first `count` of them or all. */
      const unreadableFor = (count = Infinity) => {
        reads = 0;
        h.fake.respond('capture.snapshot', () => {
          const takes = times[reads % times.length] ?? 0;
          if (reads++ >= count) return { ...SETTINGS_SNAPSHOT, viewport, keyboard: shownKeyboard };
          const failure = new AppError('COMMAND_FAILED', reason, detail);
          if (takes === 0) throw failure;
          pending += 1;
          return new Promise((_, reject) => setTimeout(() => {
            pending -= 1;
            reject(failure);
          }, takes));
        });
      };
      unreadableFor();
      // Any other locator matches nothing on a screen that is still arriving, and so does a filter whose source is empty.
      expect(await about.count()).toBe(0);
      expect(await back.filter({ hasNot: row }).count()).toBe(0);
      const timeout = 2_000;
      // One ending however long a capture takes: the reason, not the text of a read that was retried or cut off.
      const stayedUnreadable = { code: 'ENGINE_FAILURE', message: `${STAYED_UNREADABLE} ${reason}` };
      const startedAt = Date.now();
      await expect(row.waitFor({ state: 'hidden', timeout })).rejects.toMatchObject(stayedUnreadable);
      const waited = Date.now() - startedAt;
      // It answers inside the timeout and not before most of it has passed, and starts no capture the timeout would cut off.
      expect(waited).toBeLessThanOrEqual(timeout);
      expect(waited).toBeGreaterThan(timeout / 2);
      expect(pending).toBe(cutOff);
      await expect(row.tap({ timeout })).rejects.toMatchObject(stayedUnreadable);
      const uses = [
        () => row.count(),
        () => row.isVisible(),
        () => row.or(back).count(),
        () => check(row).toHaveCount(0, { timeout }),
        () => check(row).toBeHidden({ timeout }),
      ];
      for (const use of uses) await expect(use()).rejects.toMatchObject(stayedUnreadable);
      // Any other locator ends as it did, and the same matchers pass on it while the screen is unreadable.
      await expect(about.tap({ timeout })).rejects.toMatchObject({ message: expect.not.stringContaining(STAYED_UNREADABLE) });
      await check(about).toBeHidden({ timeout });
      expect(h.fake.methods()).not.toContain('interactions.press');

      // The screen renders with the keyboard up, and the lookup that was waiting answers.
      unreadableFor(2);
      expect(await row.count()).toBe(1);
      expect(reads).toBe(3);
    },
  );

  it.each([
    { when: 'in the pause after a capture', captureMs: 0, cancelAt: 50 },
    { when: 'during a capture', captureMs: 100, cancelAt: 50 },
  ])('stops waiting for a readable screen when the lookup is cancelled $when', async ({ captureMs, cancelAt }) => {
    autoAdvanceTimers();
    const [{ platform, reason, detail }] = UNREADABLE_SCREENS;
    const h = harness({ platform });
    await openHandle(h);
    const cancel = new AbortController();
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      if (++reads === 1) setTimeout(() => cancel.abort(), cancelAt);
      const failure = new AppError('COMMAND_FAILED', reason, detail);
      if (captureMs === 0) throw failure;
      return new Promise((_, reject) => setTimeout(() => reject(failure), captureMs));
    });
    const about = { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'About', exact: true } } } as const;
    const aboveKeyboard = { kind: 'custom', type: 'aboveKeyboard', value: null, scope: about } as const;
    const startedAt = Date.now();
    // Well inside the timeout, so only the cancellation can end it: at once, with no further capture, and not as a screen that stayed unreadable.
    await expect(h.handle.locate!(aboveKeyboard, operation(cancel.signal, 2_000))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(Date.now() - startedAt).toBe(cancelAt);
    expect(reads).toBe(1);
  });

  it('leaves a keyboard that closed before the press to the next lookup', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 150 });
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
    await context.app.open();
    const { screen } = context;
    let reads = 0;
    // The keyboard is closed in the capture that refreshes the target after the transition, and back in the next.
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport, keyboard: ++reads === 2 ? hiddenKeyboard : shownKeyboard }));
    await screen.aboveKeyboard(screen.getByTestId('ABOUT')).tap();
    expect(h.fake.methods().filter((name) => name === 'interactions.press')).toHaveLength(1);
  });

  it('requires a measurable keyboard and positive target area', async () => {
    const h = harness();
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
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
    await using first = await launch(harness().engine, { app: { bundleId: 'Settings' } });
    await using other = await launch(harness().engine, { app: { bundleId: 'Settings' } });
    const invalid = expect.objectContaining({ code: 'INVALID_LOCATOR', message: expect.stringContaining('screen.aboveKeyboard') });
    expect(() => Reflect.apply(first.screen.aboveKeyboard, first.screen, [])).toThrowError(invalid);
    expect(() => first.screen.aboveKeyboard(other.screen.getByText('About'))).toThrowError(invalid);
  });

  it('keeps the target selector valid and scoped even while the keyboard is hidden', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
    await context.app.open();
    const { screen } = context;
    const bad = screen.aboveKeyboard(screen.locator('@e3'));
    const label = screen.aboveKeyboard(screen.getByText('About'));
    const cell = screen.getByTestId('ABOUT').filter({ has: label });
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' } }));
    // The selector fails for its own reason before the hidden keyboard is reported.
    await expect(bad.count()).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(cell.count()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT, viewport, keyboard: { kind: 'visible', frame: { x: 0, y: 164, width: 390, height: 680 } },
    }));
    expect(await cell.count()).toBe(1);
    expect(await label.or(screen.aboveKeyboard(screen.getByTestId('BackButton'))).count()).toBe(2);
  });
});
