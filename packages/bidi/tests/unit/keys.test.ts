import { describe, expect, it, vi } from 'vitest';
import { Budget } from '../../src/budget.ts';
import { hasKey, Keyboard, parseChord } from '../../src/input.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';

/** A keyboard over a connection that answers every command with success. */
function keyboard(): Keyboard {
  let receive: (message: string) => void = () => undefined;
  const transport: BidiTransport = {
    send: (message) => {
      const { id } = JSON.parse(message) as { id: number };
      queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: {} })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return new Keyboard(new BidiConnection(transport), () => 'context');
}

describe('parseChord', () => {
  it('reads a key alone and after modifiers', () => {
    expect(parseChord('Enter')).toEqual({ key: 'Enter', modifiers: [] });
    expect(parseChord('Control+Shift+ArrowLeft')).toEqual({ key: 'ArrowLeft', modifiers: ['Control', 'Shift'] });
  });

  it('reads the plus key alone and after a modifier', () => {
    expect(parseChord('+')).toEqual({ key: '+', modifiers: [] });
    expect(parseChord('Shift++')).toEqual({ key: '+', modifiers: ['Shift'] });
  });

  it('turns a code key into the character it types, shifted when Shift is held', () => {
    expect(parseChord('KeyA')).toEqual({ key: 'a', modifiers: [] });
    expect(parseChord('Shift+KeyA')).toEqual({ key: 'A', modifiers: ['Shift'] });
    expect(parseChord('Shift+Digit1')).toEqual({ key: '!', modifiers: ['Shift'] });
  });

  it('refuses an empty chord, a trailing plus, an unknown key, and a repeated modifier', () => {
    expect(parseChord('')).toBeUndefined();
    expect(parseChord('Shift+')).toBeUndefined();
    expect(parseChord('a+')).toBeUndefined();
    expect(parseChord('NoSuchKey')).toBeUndefined();
    expect(parseChord('Shift+Shift+a')).toBeUndefined();
    expect(parseChord('a+b')).toBeUndefined();
  });

  it('refuses a name every object inherits, which is no key', () => {
    for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(hasKey(key)).toBe(false);
      expect(parseChord(key)).toBeUndefined();
      expect(parseChord(`Shift+${key}`)).toBeUndefined();
    }
  });

  it('knows the numpad and the sided modifiers', () => {
    for (const key of ['NumpadEnter', 'NumpadDecimal', 'Numpad0', 'ShiftLeft', 'ControlRight', 'Meta']) expect(hasKey(key)).toBe(true);
  });

  it('refuses a control or private-use character, which the protocol would read as a raw key code', () => {
    for (const key of ['\uE008', '\uE006', '\u0007', '\u200B']) expect(hasKey(key)).toBe(false);
    for (const key of ['a', '+', '\n', '\r']) expect(hasKey(key)).toBe(true);
    expect(parseChord('Shift+\uE008')).toBeUndefined();
  });

  it('refuses a character a US keyboard does not type, as the web engine does', () => {
    for (const key of ['é', 'ё', '😊']) expect(hasKey(key)).toBe(false);
    expect(parseChord('ё')).toBeUndefined();
  });

  it("takes any character for a node's press, but never a raw key code", () => {
    expect(parseChord('ё', true)).toEqual({ key: 'ё', modifiers: [] });
    expect(parseChord('Shift+😊', true)).toEqual({ key: '😊', modifiers: ['Shift'] });
    for (const key of ['\uE008', '\u0007', '\uD800']) expect(parseChord(key, true)).toBeUndefined();
  });

  it('knows the keys only Chromium presses', () => {
    for (const key of ['CapsLock', 'F13', 'F24', 'ContextMenu', 'AudioVolumeMute', 'MediaPlayPause']) expect(hasKey(key)).toBe(true);
  });
});

/**
 * A keyboard over a connection that answers every command with success, or,
 * with `devtools: false`, answers the DevTools passthrough as Firefox does.
 * Each command sent is recorded in `sent`.
 */
function recordingKeyboard(devtools = true): { keys: Keyboard; sent: { method: string; params: Record<string, unknown> }[] } {
  let receive: (message: string) => void = () => undefined;
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const transport: BidiTransport = {
    send: (message) => {
      const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: Record<string, unknown> };
      sent.push({ method, params });
      const answer = !devtools && method.startsWith('goog:cdp.') ? { type: 'error', id, error: 'unknown command', message: method } : { type: 'success', id, result: method === 'goog:cdp.getSession' ? { session: 's1' } : {} };
      queueMicrotask(() => receive(JSON.stringify(answer)));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return { keys: new Keyboard(new BidiConnection(transport), () => 'context'), sent };
}

/** The key values the WebDriver key actions sent, in order. */
const keyValues = (sent: ReturnType<typeof recordingKeyboard>['sent']): string[] =>
  sent.filter((each) => each.method === 'input.performActions').flatMap((each) => (each.params.actions as { actions: { type: string; value: string }[] }[]).flatMap((source) => source.actions.map((action) => `${action.type} ${action.value}`)));

describe('Keyboard keys', () => {
  it('presses a numpad key as its navigation key, and as its digit under Shift', async () => {
    const { keys, sent } = recordingKeyboard();
    await keys.press('NumpadDecimal');
    await keys.press('Numpad1');
    await keys.down('Shift');
    await keys.press('Numpad1');
    await keys.press('NumpadDecimal');
    expect(keyValues(sent)).toEqual(['keyDown \uE05D', 'keyUp \uE05D', 'keyDown \uE056', 'keyUp \uE056', 'keyDown \uE008', 'keyDown \uE01B', 'keyUp \uE01B', 'keyDown \uE028', 'keyUp \uE028']);
  });

  it('releases a numpad key as it went down, whatever Shift did since', async () => {
    const { keys, sent } = recordingKeyboard();
    await keys.down('Numpad1');
    await keys.down('Shift');
    await keys.up('Numpad1');
    expect(keyValues(sent)).toEqual(['keyDown \uE056', 'keyDown \uE008', 'keyUp \uE056']);
  });

  it('repeats a numpad key that is down as it went down, so its release clears it, whatever Shift did since', async () => {
    const { keys, sent } = recordingKeyboard();
    await keys.down('Numpad1');
    await keys.down('Shift');
    await keys.down('Numpad1');
    await keys.up('Numpad1');
    await keys.up('Shift');
    expect(keyValues(sent)).toEqual(['keyDown \uE056', 'keyDown \uE008', 'keyDown \uE056', 'keyUp \uE056', 'keyUp \uE008']);
  });

  it('presses a key with no WebDriver key code through the DevTools protocol', async () => {
    const { keys, sent } = recordingKeyboard();
    await keys.press('AudioVolumeMute');
    const events = sent.filter((each) => each.method === 'goog:cdp.sendCommand').map((each) => each.params);
    expect(events).toEqual([
      { method: 'Input.dispatchKeyEvent', params: { type: 'rawKeyDown', key: 'AudioVolumeMute', code: 'AudioVolumeMute', windowsVirtualKeyCode: 173, modifiers: 0 }, session: 's1' },
      { method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', key: 'AudioVolumeMute', code: 'AudioVolumeMute', windowsVirtualKeyCode: 173, modifiers: 0 }, session: 's1' },
    ]);
  });

  it('fails a key with no WebDriver key code where the browser has no DevTools protocol', async () => {
    const { keys } = recordingKeyboard(false);
    await expect(keys.press('CapsLock')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/only Chromium/) });
  });

  it.runIf(process.platform === 'darwin')('runs the macOS editing command of a chord, and sends it as keys where there is no DevTools protocol', async () => {
    const chromium = recordingKeyboard();
    await chromium.keys.down('Shift');
    await chromium.keys.down('Control');
    await chromium.keys.down('Alt');
    await chromium.keys.press('B');
    const command = chromium.sent.find((each) => each.method === 'goog:cdp.sendCommand');
    expect(command?.params).toMatchObject({ params: { type: 'rawKeyDown', code: 'KeyB', modifiers: 11, commands: ['moveWordBackwardAndModifySelection'] } });

    const firefox = recordingKeyboard(false);
    await firefox.keys.down('Alt');
    await firefox.keys.press('ArrowLeft');
    expect(keyValues(firefox.sent)).toEqual(['keyDown \uE00A', 'keyDown \uE012', 'keyUp \uE012']);
  });

  it.runIf(process.platform === 'darwin')('sends a code key of an editing chord as the character it types, with its code', async () => {
    const { keys, sent } = recordingKeyboard();
    await keys.down('Control');
    await keys.down('KeyA');
    await keys.up('KeyA');
    await keys.down('Shift');
    await keys.press('KeyA');
    await keys.up('Shift');
    await keys.up('Control');
    await keys.down('Meta');
    await keys.press('NumpadSubtract');
    const events = sent.filter((each) => each.method === 'goog:cdp.sendCommand').map((each) => each.params.params as { type: string; key: string; code: string });
    expect(events.map(({ type, key, code }) => `${type} ${key} ${code}`)).toEqual([
      'rawKeyDown a KeyA',
      'keyUp a KeyA',
      'rawKeyDown A KeyA',
      'keyUp A KeyA',
      'rawKeyDown - NumpadSubtract',
      'keyUp - NumpadSubtract',
    ]);
  });

  it('dispatches no CDP key when the budget expires while getSession is pending', async () => {
    let receive: (message: string) => void = () => undefined;
    let resolveSession: () => void = () => undefined;
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    const transport: BidiTransport = {
      send: (message) => {
        const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: Record<string, unknown> };
        sent.push({ method, params });
        if (method === 'goog:cdp.getSession') {
          resolveSession = () => receive(JSON.stringify({ type: 'success', id, result: { session: 's1' } }));
          return;
        }
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: {} })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const keys = new Keyboard(new BidiConnection(transport), () => 'context');
    const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 25, origin: 'test' }, 'keyboard.press');
    await expect(budget.run(() => budget.send(() => keys.press('F13')))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    resolveSession();
    for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
    expect(sent.map((each) => each.method)).toEqual(['goog:cdp.getSession']);
  });

  it('still releases a CDP key that went down when the budget expires before its keyUp', async () => {
    let receive: (message: string) => void = () => undefined;
    let releaseUpSession: () => void = () => undefined;
    let sessionCalls = 0;
    const dispatched: string[] = [];
    const transport: BidiTransport = {
      send: (message) => {
        const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: Record<string, unknown> };
        if (method === 'goog:cdp.getSession') {
          sessionCalls += 1;
          if (sessionCalls === 2) {
            releaseUpSession = () => receive(JSON.stringify({ type: 'success', id, result: { session: 's1' } }));
            return;
          }
          queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { session: 's1' } })));
          return;
        }
        if (method === 'goog:cdp.sendCommand') {
          const inner = params.params as { type: string; key: string };
          dispatched.push(`${inner.type} ${inner.key}`);
        }
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: {} })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const keys = new Keyboard(new BidiConnection(transport), () => 'context');
    const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 30, origin: 'test' }, 'keyboard.press');
    await expect(budget.run(() => budget.send(() => keys.press('F13')))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(dispatched).toEqual(['rawKeyDown F13']);
    releaseUpSession();
    await vi.waitFor(() => expect(dispatched).toEqual(['rawKeyDown F13', 'keyUp F13']));
  });

  it('keeps CDP ownership when an explicit up times out during getSession so a retry still releases over CDP', async () => {
    let receive: (message: string) => void = () => undefined;
    let holdSecondSession = true;
    let releaseHeldSession: () => void = () => undefined;
    let sessionCalls = 0;
    const sent: { method: string; type?: string }[] = [];
    const transport: BidiTransport = {
      send: (message) => {
        const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: Record<string, unknown> };
        const inner = method === 'goog:cdp.sendCommand' ? (params.params as { type?: string }) : undefined;
        sent.push({ method, ...(inner?.type === undefined ? {} : { type: inner.type }) });
        if (method === 'goog:cdp.getSession') {
          sessionCalls += 1;
          if (sessionCalls === 2 && holdSecondSession) {
            holdSecondSession = false;
            releaseHeldSession = () => receive(JSON.stringify({ type: 'success', id, result: { session: 's1' } }));
            return;
          }
          queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { session: 's1' } })));
          return;
        }
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: {} })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const keys = new Keyboard(new BidiConnection(transport), () => 'context');
    await keys.down('F13');
    const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 25, origin: 'test' }, 'keyboard.up');
    await expect(budget.run(() => budget.send(() => keys.up('F13')))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    releaseHeldSession();
    for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
    await keys.up('F13');
    expect(sent.filter((each) => each.method === 'goog:cdp.sendCommand').map((each) => each.type)).toEqual(['rawKeyDown', 'keyUp']);
    expect(sent.filter((each) => each.method === 'input.performActions')).toEqual([]);
  });
});

describe('Keyboard', () => {
  it('holds a plain modifier while either side of it is down', async () => {
    const keys = keyboard();
    await keys.down('ShiftRight');
    expect(keys.holds('Shift')).toBe(true);
    expect(keys.holds('ShiftLeft')).toBe(false);
    await keys.up('ShiftRight');
    expect(keys.holds('Shift')).toBe(false);
  });

  it('forgets a held key once a press released it', async () => {
    const keys = keyboard();
    await keys.down('Shift');
    await keys.press('Shift');
    expect(keys.holds('Shift')).toBe(false);
  });

  it('forgets a held key once typing it released it', async () => {
    const keys = keyboard();
    await keys.down('a');
    await keys.type('ab');
    expect(keys.holds('a')).toBe(false);
  });
});
