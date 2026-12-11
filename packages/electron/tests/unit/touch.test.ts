import { describe, expect, it } from 'vitest';
import type { EngineCall, PointerAction } from '@e2e-dev/core/engine';
import { performAtPoint, swipeWindow, type ActionContext } from '../../src/actions.ts';
import { withBudget } from '../../src/budget.ts';
import { Connection, type Session } from '../../src/cdp/connection.ts';
import { HeldInput, Keyboard, Mouse, Touchscreen } from '../../src/cdp/input.ts';
import { followOtherRenderers } from '../../src/devtools.ts';
import { viewportSize } from '../../src/in-page/node-ops.ts';
import type { PageTarget } from '../../src/page.ts';
import type { AppWindow } from '../../src/windows.ts';

const VIEWPORT = { width: 400, height: 300 };

type Sent = { readonly method: string; readonly type?: string; readonly touchPoints?: readonly { readonly x: number; readonly y: number }[] };

/**
 * A 400x300 window that records the input it is sent. `failAt` fails the
 * send of that touch event type, as a window that closes under the gesture.
 */
function windowOf(failAt?: string): { readonly window: AppWindow; readonly sent: Sent[] } {
  const sent: Sent[] = [];
  const session = {
    send: (method: string, params: Record<string, unknown> = {}) => {
      sent.push({ method, ...params });
      if (params['type'] === failAt) return Promise.reject(new Error('Target closed'));
      return Promise.resolve({});
    },
  } as unknown as Session;
  const target = { session };
  const held = new HeldInput();
  const keyboard = new Keyboard(target, held);
  const page = {
    keyboard,
    mouse: new Mouse(target, keyboard, held),
    touchscreen: new Touchscreen(target, keyboard),
    evaluate: (fn: unknown) => Promise.resolve(fn === viewportSize ? VIEWPORT : undefined),
  };
  return { window: { page } as unknown as AppWindow, sent };
}

function call(timeoutMs = 5_000, signal = new AbortController().signal): EngineCall {
  return { signal, timeoutMs, origin: 'test' };
}

function context(touchscreen: boolean): ActionContext {
  return { touchscreen } as ActionContext;
}

/** Runs one pointer action at a point the way the engine does: within one operation's budget. */
function at(window: AppWindow, action: PointerAction, touchscreen = true, operation = call()): Promise<void> {
  return withBudget(operation, action.kind, (budget) => performAtPoint(context(touchscreen), window, { x: 100, y: 150 }, action, budget));
}

type Command = { readonly id: number; readonly method: string; readonly params: Record<string, unknown>; readonly sessionId?: string };

/**
 * A page's session whose browser the test plays: the commands sent, and a way
 * to send an event or an answer back. A frame of another site attaches as `F1`.
 */
function frameHost(touchscreen: boolean): { readonly sent: Command[]; readonly failures: unknown[]; readonly frameSent: () => string[]; receive(message: object): void } {
  const sent: Command[] = [];
  const failures: unknown[] = [];
  let onMessage: (message: string) => void = () => undefined;
  const connection = new Connection({
    send: (message) => void sent.push(JSON.parse(message) as Command),
    onMessage: (handler) => {
      onMessage = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  });
  const page = { navigatedInChildFrame: () => undefined } as unknown as PageTarget;
  followOtherRenderers(page, connection.session('P1'), connection, touchscreen, (cause) => failures.push(cause));
  return {
    sent,
    failures,
    frameSent: () => sent.filter((command) => command.sessionId === 'F1').map((command) => command.method),
    receive: (message) => onMessage(JSON.stringify(message)),
  };
}

const ATTACHED_FRAME = {
  method: 'Target.attachedToTarget',
  sessionId: 'P1',
  params: { sessionId: 'F1', targetInfo: { targetId: 'T1', type: 'iframe', title: '', url: 'https://other.test/', attached: true, canAccessOpener: false }, waitingForDebugger: true },
};

const kinds = (sent: readonly Sent[]): string[] => sent.map((event) => `${event.method.replace('Input.dispatch', '')} ${event.type ?? ''}`.trim());

describe('a touchscreen', () => {
  it('taps with a finger, and never moves the mouse', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'tap' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd']);
    expect(sent[0]?.touchPoints).toEqual([{ x: 100, y: 150 }]);
  });

  it('double-taps as two finger taps', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'doubleTap' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd', 'TouchEvent touchStart', 'TouchEvent touchEnd']);
  });

  it('clicks with the mouse when the test asked for a click', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'tap', pointer: 'mouse' });
    expect(kinds(sent)).toEqual(['MouseEvent mouseMoved', 'MouseEvent mousePressed', 'MouseEvent mouseReleased']);
  });

  it('keeps hover and secondary taps on the mouse', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'hover' });
    await at(window, { kind: 'secondaryTap' });
    expect(sent.every((event) => event.method === 'Input.dispatchMouseEvent')).toBe(true);
  });

  it('sends mouse input for every tap when the target emulates no touchscreen', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'tap' }, false);
    await at(window, { kind: 'doubleTap' }, false);
    expect(sent.some((event) => event.method === 'Input.dispatchTouchEvent')).toBe(false);
  });

  it('holds a long press with the finger and lifts it at the end', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'longPress', durationMs: 50 });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd']);
  });

  it('cancels a long press the step timeout cuts short, so the app reads no tap', async () => {
    const { window, sent } = windowOf();
    await expect(at(window, { kind: 'longPress', durationMs: 5_000 }, true, call(300))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchCancel']);
  });

  it('cancels a long press that wakes up past the step timeout, so the app reads no tap', async () => {
    const { window, sent } = windowOf();
    // Blocks the event loop past the timeout while the finger is down, so the hold ends after the deadline.
    setTimeout(() => {
      const until = performance.now() + 400;
      while (performance.now() < until);
    }, 20);
    await expect(at(window, { kind: 'longPress', durationMs: 100 }, true, call(300))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchCancel']);
  });

  it('cancels a long press the test stops waiting for', async () => {
    const { window, sent } = windowOf();
    const cancel = new AbortController();
    const pressing = at(window, { kind: 'longPress', durationMs: 5_000 }, true, call(5_000, cancel.signal));
    setTimeout(() => cancel.abort(), 50);
    await expect(pressing).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await expect.poll(() => kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchCancel']);
  });

  it('drags the finger to the target and lifts it there', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'dragTo', target: { x: 200, y: 150 } });
    expect(kinds(sent).at(0)).toBe('TouchEvent touchStart');
    expect(kinds(sent).at(-1)).toBe('TouchEvent touchEnd');
    expect(sent.at(-2)?.touchPoints).toEqual([{ x: 200, y: 150 }]);
    expect(sent.some((event) => event.method === 'Input.dispatchMouseEvent')).toBe(false);
  });

  it('cancels a drag the window failed under, and reports that the drag may have landed', async () => {
    const { window, sent } = windowOf('touchMove');
    await expect(at(window, { kind: 'dragTo', target: { x: 200, y: 150 } })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchMove', 'TouchEvent touchCancel']);
  });

  it('swipes the content down by moving the finger up, and lifts it at the end of the path', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'swipe', direction: 'down' });
    const touches = sent.filter((event) => event.method === 'Input.dispatchTouchEvent');
    const [start] = touches;
    const last = touches.at(-2);
    expect(start?.touchPoints?.[0]).toEqual({ x: 100, y: 150 });
    // The finger travels 60% of the window's height, upward.
    expect(last?.touchPoints?.[0]).toEqual({ x: 100, y: 0 });
    expect(touches.at(-1)?.type).toBe('touchEnd');
  });

  it('lifts a fast swipe while the finger still moves, so the page flings on', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'swipe', direction: 'right', momentum: 'fast' });
    const touches = sent.filter((event) => event.method === 'Input.dispatchTouchEvent');
    expect(touches.at(-2)?.touchPoints?.[0]).toEqual({ x: 0, y: 150 });
    expect(touches.at(-3)?.touchPoints).not.toEqual(touches.at(-2)?.touchPoints);
  });

  it('refuses a swipe with no room on screen before the finger goes down', async () => {
    const { window, sent } = windowOf();
    await expect(
      withBudget(call(), 'swipe', (budget) => performAtPoint(context(true), window, { x: 395, y: 150 }, { kind: 'swipe', direction: 'left' }, budget)),
    ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(sent).toEqual([]);
  });

  it('swipes the window from its centre', async () => {
    const { window, sent } = windowOf();
    await withBudget(call(), 'swipe', (budget) => swipeWindow(context(true), window, { kind: 'swipe', direction: 'up' }, budget));
    const touches = sent.filter((event) => event.method === 'Input.dispatchTouchEvent');
    // 60% of the height, centred on the window's centre.
    expect(touches[0]?.touchPoints?.[0]).toEqual({ x: 200, y: 60 });
    expect(touches.at(-2)?.touchPoints?.[0]).toEqual({ x: 200, y: 240 });
  });
});

describe('a touchscreen in a frame of another site', () => {
  it('holds the frame until it reads as a touchscreen, then lets it run', async () => {
    const { sent, frameSent, receive } = frameHost(true);
    expect(sent[0]).toMatchObject({ method: 'Target.setAutoAttach', sessionId: 'P1', params: { waitForDebuggerOnStart: true } });
    receive(ATTACHED_FRAME);
    expect(frameSent()).toEqual(['Target.setAutoAttach', 'Page.enable', 'Emulation.setTouchEmulationEnabled']);
    const emulation = sent.find((command) => command.method === 'Emulation.setTouchEmulationEnabled');
    receive({ id: emulation?.id, result: {} });
    await expect.poll(frameSent).toEqual(['Target.setAutoAttach', 'Page.enable', 'Emulation.setTouchEmulationEnabled', 'Runtime.runIfWaitingForDebugger']);
  });

  it('lets a frame that closed run, and reports nothing', async () => {
    const { sent, failures, frameSent, receive } = frameHost(true);
    receive(ATTACHED_FRAME);
    const emulation = sent.find((command) => command.method === 'Emulation.setTouchEmulationEnabled');
    receive({ id: emulation?.id, error: { code: -32000, message: 'Target closed' } });
    await expect.poll(frameSent).toContain('Runtime.runIfWaitingForDebugger');
    expect(failures).toEqual([]);
  });

  it('lets the frame run when it fails to read as a touchscreen, and reports the failure', async () => {
    const { sent, failures, frameSent, receive } = frameHost(true);
    receive(ATTACHED_FRAME);
    const emulation = sent.find((command) => command.method === 'Emulation.setTouchEmulationEnabled');
    receive({ id: emulation?.id, error: { code: -32601, message: 'Method not found' } });
    await expect.poll(frameSent).toContain('Runtime.runIfWaitingForDebugger');
    expect(failures).toEqual([expect.objectContaining({ message: 'Emulation.setTouchEmulationEnabled: Method not found' })]);
  });

  it('holds no frame when the target emulates no touchscreen', () => {
    const { sent, frameSent, receive } = frameHost(false);
    expect(sent[0]).toMatchObject({ method: 'Target.setAutoAttach', params: { waitForDebuggerOnStart: false } });
    receive({ ...ATTACHED_FRAME, params: { ...ATTACHED_FRAME.params, waitingForDebugger: false } });
    expect(frameSent()).toEqual(['Target.setAutoAttach', 'Page.enable']);
  });
});
