/** Soft keyboard geometry through a mobile screen over a scripted device. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { launch } from '@e2e-dev/core';
import { ORIGIN_WARNING } from '../../src/errors.ts';
import { autoAdvanceTimers, sleep } from '../helpers/engine.ts';
import { ANDROID_APP_PACKAGE, ANDROID_ID_SNAPSHOT, SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { harness, keyboardOn, openHandle } from '../helpers/harness.ts';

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
      ...ANDROID_ID_SNAPSHOT, viewport: { width: 390, height: 844 },
      coordinates: { unit: 'dp', pixelDensity: 2 }, keyboard: { kind: 'visible', frame: ime },
    }));
    const { screen } = context;
    const box = await screen.getByTestId('greeting').boundingBox();
    const keyboard = await screen.keyboard.bounds();
    expect(keyboard).toEqual(ime);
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
