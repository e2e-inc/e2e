import { describe, expect, it, vi } from 'vitest';
import { AppError } from 'agent-device';
import { mobile } from '../../src/index.ts';
import type { DeviceProvider } from '../../src/index.ts';
import { contextOn, harness, keyboardOn, openHandle, operation, type Harness } from '../helpers/harness.ts';
import { autoAdvanceTimers, observed, screenRootOf } from '../helpers/engine.ts';

const APP = 'com.example.tv.main';
const DEVICE = { platform: 'vega', target: 'tv', id: 'VirtualDevice', name: 'Vega Virtual Device (VirtualDevice)', kind: 'emulator', booted: true };
const WINDOW = { x: 0, y: 0, width: 1920, height: 1080 };

const HUB = [
  { ref: '@e1', index: 0, depth: 0, type: 'view', kind: 'group', rect: WINDOW },
  { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type: 'edit', label: 'Name', identifier: 'name', editable: true, focused: true, rect: { x: 54, y: 340, width: 434, height: 148 } },
  { ref: '@e3', index: 2, parentIndex: 0, depth: 1, type: 'text', label: 'Below the fold', rect: { x: 54, y: 1090, width: 434, height: 64 } },
];
const KEYBOARD = [
  { ref: '@e4', index: 3, depth: 0, type: 'view', kind: 'group', rect: WINDOW },
  { ref: '@e5', index: 4, parentIndex: 3, depth: 1, type: 'view', label: 'Done', identifier: 'key_Done', rect: { x: 1500, y: 900, width: 120, height: 80 } },
];

function vega(device?: string, snapshot: 'full' | 'interactive' = 'full'): Harness {
  const h = harness({ platform: 'vega', bundleId: APP, snapshot, ...(device === undefined ? {} : { device }) });
  h.fake.respond('devices.list', () => [DEVICE]);
  h.fake.respond('devices.boot', () => {
    throw new AppError('UNSUPPORTED_OPERATION', 'boot is not supported on this device');
  });
  h.fake.respond('capture.screenshot', () => {
    throw new AppError('UNSUPPORTED_OPERATION', 'screenshot is not supported on this device');
  });
  h.fake.respond('capture.snapshot', () => ({ nodes: HUB, appName: APP, truncated: false }));
  return h;
}

describe('platform: vega', () => {
  it('opens a running device by serial, and declares only what agent-device serves there', async () => {
    const h = vega('Vega Virtual Device (VirtualDevice)');
    const handle = await openHandle(h);
    const opened = h.fake.calls.filter((call) => call.method === 'apps.open').map((call) => call.args);
    expect(opened[0]).toEqual({ platform: 'vega', serial: 'VirtualDevice', snapshot: false });
    expect(opened.at(-1)).toMatchObject({ app: APP });
    expect(handle.artifacts).toBeUndefined();
    expect(handle.pixels).toBe(false);
    expect(handle.storage).toBeUndefined();
    expect(handle.actions!.kinds).not.toContain('scrollIntoView');
    expect(handle.pointerActions!.kinds).toEqual(['tap']);
  });

  it('keeps the session a pool warmed when it opens the device again', async () => {
    const h = vega();
    let held = false;
    h.fake.respond('apps.open', (args) => {
      if ((args as { app?: string }).app !== undefined) return { session: 's', appName: APP, identifiers: {} };
      if (held) throw new AppError('INVALID_ARGS', 'Session already active. Close it first or pass a new --session name.');
      held = true;
      return { session: 's', identifiers: {} };
    });
    const prepared = await h.prepare();
    await expect(openHandle(h, { resource: prepared.resources![0]! })).resolves.toBeDefined();
  });

  it('ends the session it opened at start when the app closes before it ever opened', async () => {
    const h = vega();
    await h.start();
    const handle = await h.open();
    await handle.closeApp!(operation());
    expect(h.fake.methods()).toContain('sessions.close');
  });

  it('never opens another device whose name is the serial it was given', async () => {
    const h = vega();
    h.fake.respond('devices.list', () => [{ ...DEVICE, id: '192.168.0.11:5555', name: 'VirtualDevice' }]);
    await expect(h.start({ resource: { binding: { deviceId: 'VirtualDevice' }, session: 's', runId: 'run-1', targetName: 'ios' } })).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(h.fake.methods()).not.toContain('apps.open');
  });

  it('opens no session on a device reserved in this run while learning its id', async () => {
    const h = vega('Living room');
    h.fake.respond('devices.list', () => ['tv-1', 'tv-2'].map((id) => ({ ...DEVICE, id, name: 'Living room' })));
    await expect(h.prepare({ reservedResources: ['tv-1', 'tv-2'] })).rejects.toThrow(/reserved for a worker in this run/);
    expect(h.fake.methods()).not.toContain('apps.open');
  });

  it('names the command that starts a device when none is running', async () => {
    const h = vega('VirtualDevice');
    h.fake.respond('devices.list', () => []);
    await expect(h.start()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('vega virtual-device start') });
  });

  it('reads the screen from the window, not from content below it, and never from a screenshot', async () => {
    const h = vega();
    await openHandle(h);
    expect((await screenRootOf(h)).rect).toEqual(WINDOW);
    expect(h.fake.methods()).not.toContain('capture.screenshot');
  });

  it('tells an open system keyboard from a closed one', async () => {
    const h = vega();
    const handle = await openHandle(h);
    const keyboard = keyboardOn(handle);
    expect(await keyboard.isShown()).toBe(false);
    h.fake.respond('capture.snapshot', () => ({ nodes: [...HUB, ...KEYBOARD], appName: APP, truncated: false }));
    await contextOn(handle).pressRemote('select');
    expect(await keyboard.isShown()).toBe(true);
  });

  it('cannot tell whether the keyboard is open when the capture was cut before its keys', async () => {
    const h = vega();
    const handle = await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ nodes: HUB, appName: APP, truncated: true }));
    await expect(keyboardOn(handle).isShown()).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
  });

  it.each([
    ['full', 'its keys are listed', KEYBOARD, false],
    ['full', 'the capture was cut before its keys', KEYBOARD.slice(0, 1), true],
    ['interactive', 'no window is listed', KEYBOARD.slice(1), false],
  ] as const)("keeps the keyboard's password preview out of a %s observation when %s, without making it a password field", async (snapshot, _when, keyboard, truncated) => {
    const h = vega(undefined, snapshot);
    const rect = { x: 516, y: 229, width: 888, height: 50 };
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        ...HUB,
        ...keyboard,
        { ref: '@e6', index: 5, ...(snapshot === 'full' ? { parentIndex: 3 } : {}), depth: 1, type: 'edit', kind: 'text-field', editable: true, value: '••••••••w', rect },
        { ref: '@e8', index: 7, parentIndex: 0, depth: 1, type: 'edit', kind: 'text-field', editable: true, identifier: 'email', value: 'ada@example.com', rect },
      ],
      appName: APP,
      truncated,
    }));
    await openHandle(h);
    const seen = JSON.stringify(await screenRootOf(h));
    expect(seen).toContain('ada@example.com');
    expect(seen).not.toContain('••w');
    expect(seen).not.toContain('"inputPurpose":"password"');
  });

  it('opens no session once the boot is aborted while devices are listed', async () => {
    const h = vega();
    const abort = new AbortController();
    h.fake.respond('devices.list', () => {
      abort.abort();
      return [DEVICE];
    });
    await expect(h.start({ signal: abort.signal })).rejects.toThrow();
    expect(h.fake.methods()).not.toContain('apps.open');
  });

  it('taps twice', async () => {
    const h = vega();
    const handle = await openHandle(h);
    expect(handle.actions!.kinds).toContain('doubleTap');
    await handle.perform!((await observed(h, 'Name')).ref, { kind: 'doubleTap' }, operation());
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ count: 2 });
  });

  it('refuses a screenshot comparison at once', async () => {
    const handle = await openHandle(vega());
    await expect(handle.observe!({ pixels: true, comparable: true }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('waits out a launch whose first window is late', async () => {
    autoAdvanceTimers();
    try {
      const h = vega();
      let reads = 0;
      h.fake.respond('capture.snapshot', () => {
        reads += 1;
        if (reads === 1) throw new AppError('COMMAND_FAILED', 'The Vega app on screen reported no window to read', { reason: 'vega-app-without-window' });
        return { nodes: HUB, appName: APP, truncated: false };
      });
      await openHandle(h);
      expect((await screenRootOf(h)).rect).toEqual(WINDOW);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses keys agent-device cannot send before any device call', async () => {
    const h = vega();
    const handle = await openHandle(h);
    const before = h.fake.calls.length;
    for (const key of ['Enter', 'Backspace']) {
      await expect(handle.keyboard!.press!({ key }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    }
    expect(h.fake.calls).toHaveLength(before);
  });

  it('hands out refs from its newest snapshot on the first interactive observation', async () => {
    const h = vega(undefined, 'interactive');
    let refsGeneration = 0;
    h.fake.respond('capture.snapshot', () => {
      refsGeneration += 1;
      return { nodes: HUB, appName: APP, truncated: false, refsGeneration };
    });
    const handle = await openHandle(h);
    const field = await observed(h, 'Name');
    await handle.perform!(field.ref, { kind: 'tap' }, operation());
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: expect.stringMatching(new RegExp(`-s${refsGeneration}$`)) });
  });

  it('offers no navigation, so core refuses it and keeps the tool from the agent', async () => {
    expect((await openHandle(vega())).navigate).toBeUndefined();
  });

  it('answers an observation that asks for pixels with the tree alone', async () => {
    const h = vega();
    const handle = await openHandle(h);
    const seen = await handle.observe!({ pixels: true }, operation());
    expect(seen).not.toHaveProperty('pixels');
    expect(seen).not.toHaveProperty('maskedRegionCount');
    expect(h.fake.methods()).not.toContain('capture.screenshot');
  });

  it('presses the channel buttons', async () => {
    const h = vega();
    const context = contextOn(await openHandle(h));
    await context.pressRemote('channel-up');
    expect(h.fake.lastArgs('command.tvRemote')).toMatchObject({ platform: 'vega', button: 'channel-up' });
  });

  it.each([
    ['appPath', { appPath: './app.vpkg' }],
    ['launchArguments', { launchArguments: ['-reset'] }],
    ['permissions', { permissions: { camera: 'grant' } }],
    ['linkBase', { linkBase: 'myapp://' }],
  ])('refuses app.%s in the config', (key, extra) => {
    expect(() => mobile({ platform: 'vega', app: { bundleId: APP, ...extra } as never })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining(`app.${key}`) }),
    );
  });

  it('refuses a device provider', () => {
    const device: DeviceProvider = { name: 'farm', acquire: async () => ({ id: 'lease-1' }), release: async () => undefined };
    expect(() => mobile({ platform: 'vega', app: { bundleId: APP }, device: device as never })).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });
});
