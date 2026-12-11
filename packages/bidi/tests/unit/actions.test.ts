import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { performAtPoint, performOnNode, typeText } from '../../src/actions.ts';
import { Budget } from '../../src/budget.ts';
import { LIBRARY_CALL } from '../../src/page-lib.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { Tab } from '../../src/tab.ts';

/** A tab whose browser fails every command: the checks under test run before any reaches it. */
function offlineTab(): Tab {
  let receive: (message: string) => void = () => undefined;
  const transport: BidiTransport = {
    send: (message) => {
      const { id } = JSON.parse(message) as { id: number };
      queueMicrotask(() => receive(JSON.stringify({ type: 'error', id, error: 'unknown error', message: 'no browser in a unit test' })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return new Tab(new BidiConnection(transport), 'top');
}

/** A page call's answer: what the page library returns, as its JSON string. */
type PageAnswer = { readonly value: unknown } | { readonly exception: string };

/**
 * A tab whose page answers each library call through `answer`, by the call's
 * name, arguments (a node op as `op` with the op's name first), and browsing
 * context, and every
 * other script with `script`. Input is recorded in `inputs`, and goes through
 * unless `fails` names the error the browser fails the input call at that
 * index with.
 */
function scriptedTab(answer: (name: string, args: unknown[], context: string) => PageAnswer, script: () => unknown, fails: (index: number) => string | undefined = () => undefined): { tab: Tab; inputs: unknown[] } {
  let receive: (message: string) => void = () => undefined;
  const inputs: unknown[] = [];
  const reply = (id: number, result: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result })));
  const transport: BidiTransport = {
    send: (message) => {
      const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { functionDeclaration?: string; arguments?: { value: string }[]; target?: { context: string } } };
      if (method === 'input.performActions') {
        inputs.push(params);
        const failure = fails(inputs.length - 1);
        if (failure !== undefined) {
          return queueMicrotask(() => receive(JSON.stringify({ type: 'error', id, error: 'unknown error', message: failure })));
        }
        return reply(id, {});
      }
      // A library call sends its name and its arguments as JSON; a node op's are the page id, the op, and the op's.
      const [name, json] = params.arguments ?? [];
      const library = params.functionDeclaration === LIBRARY_CALL;
      if (!library || name === undefined || json === undefined) return reply(id, { type: 'success', result: script(), realm: 'r' });
      const args = JSON.parse(json.value) as unknown[];
      const context = params.target?.context ?? '';
      const got = name.value === 'op' ? answer(String(args[1]), (args[2] as unknown[] | undefined) ?? [], context) : answer(name.value, args, context);
      if ('exception' in got) return reply(id, { type: 'exception', exceptionDetails: { text: got.exception }, realm: 'r' });
      reply(id, { type: 'success', result: { type: 'string', value: JSON.stringify(got.value ?? null) }, realm: 'r' });
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return { tab: new Tab(new BidiConnection(transport), 'top'), inputs };
}

/** A budget of one second for an action named `label`. */
function budgetFor(label: string): Budget {
  return new Budget({ signal: new AbortController().signal, timeoutMs: 1000, origin: 'test' }, label);
}

/** Runs `setInputFiles` with `paths` relative to this package. */
function setInputFiles(paths: readonly string[]): Promise<void> {
  const tab = offlineTab();
  const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 1000, origin: 'test' }, 'setInputFiles');
  const context = { projectRoot: path.resolve(import.meta.dirname, '../..'), touch: false, home: () => ({ tab, context: 'top', pageId: 'n1' }) };
  return performOnNode(context, { tab, context: 'top', pageId: 'n1' }, { kind: 'setInputFiles', paths: [...paths] }, budget);
}

describe('setInputFiles', () => {
  it('refuses a directory before the browser attaches it as a file', async () => {
    await expect(setInputFiles(['tests'])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/is a directory/) });
  });

  it('refuses a path with nothing at it', async () => {
    await expect(setInputFiles(['tests/no-such-file.txt'])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/no file at/) });
  });
});

/** The answers of a page whose node is an unchecked checkbox, ready for a click at its centre, that the click replaces. */
function replacedCheckbox(): (name: string) => PageAnswer {
  let clicked = false;
  return (name) => {
    if (clicked && name === 'readChecked') return { exception: 'Node is detached: it is no longer in the document' };
    if (name === 'readChecked') {
      clicked = true;
      return { value: false };
    }
    const answers: Record<string, unknown> = {
      isNativeRadio: false,
      checkEnabled: { ok: true },
      box: { x: 10, y: 10, width: 20, height: 20 },
      metrics: { width: 800, height: 600 },
      hitTest: { ok: true },
    };
    return { value: answers[name] ?? null };
  };
}

describe('check', () => {
  const home = (tab: Tab) => ({ tab, context: 'top', pageId: 'n1' });

  it('fails when the click replaced the box and the one that left was still unchecked', async () => {
    const { tab, inputs } = scriptedTab(replacedCheckbox(), () => ({ type: 'boolean', value: false }));
    const context = { projectRoot: '.', touch: false, home: () => home(tab) };
    await expect(performOnNode(context, home(tab), { kind: 'check' }, budgetFor('check'))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/left the page unchecked/) });
    expect(inputs).toHaveLength(1);
  });

  it('passes when the box that left was checked, as a row removed once done is', async () => {
    const { tab } = scriptedTab(replacedCheckbox(), () => ({ type: 'boolean', value: true }));
    const context = { projectRoot: '.', touch: false, home: () => home(tab) };
    await expect(performOnNode(context, home(tab), { kind: 'check' }, budgetFor('check'))).resolves.toBeUndefined();
  });
});

describe('dragTo', () => {
  it('refuses a drop target in another tab before any input', async () => {
    const source = scriptedTab(() => ({ value: null }), () => ({ type: 'null' }));
    const other = offlineTab();
    const context = { projectRoot: '.', touch: false, home: () => ({ tab: other, context: 'top', pageId: 'n2' }) };
    await expect(performOnNode(context, { tab: source.tab, context: 'top', pageId: 'n1' }, { kind: 'dragTo', target: { id: 'n2', revision: 'r1' } }, budgetFor('dragTo'))).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/another tab/),
    });
    expect(source.inputs).toEqual([]);
  });

  /** What the pointer did during a drag, in order: each button press and release, and each move with where it went. */
  const pointer = (inputs: unknown[]): string[] =>
    (inputs as { actions: { actions: { type: string; x?: number; y?: number }[] }[] }[])
      .flatMap((input) => input.actions.flatMap((source) => source.actions))
      .filter((each) => each.type.startsWith('pointer'))
      .map((each) => (each.type === 'pointerMove' ? `move ${each.x},${each.y}` : each.type));
  const buttons = (inputs: unknown[]): string[] => pointer(inputs).filter((each) => !each.startsWith('move'));

  it.each(['none', 'cancelled'] as const)('drags with the pointer when the HTML drag answers %s', async (answer) => {
    const { tab, inputs } = scriptedTab((name) => ({ value: name === 'htmlDrag' ? answer : null }), () => ({ type: 'null' }));
    await performAtPoint(tab, { x: 10, y: 10 }, { kind: 'dragTo', target: { x: 50, y: 50 } }, budgetFor('dragTo'), false);
    expect(pointer(inputs)).toEqual(['move 10,10', 'pointerDown', 'move 30,30', 'move 50,50', 'move 50,50', 'pointerUp']);
  });

  it.each(['dropped', 'refused'] as const)('presses no button when the HTML drag answers %s', async (answer) => {
    const { tab, inputs } = scriptedTab((name) => ({ value: name === 'htmlDrag' ? answer : null }), () => ({ type: 'null' }));
    await performAtPoint(tab, { x: 10, y: 10 }, { kind: 'dragTo', target: { x: 50, y: 50 } }, budgetFor('dragTo'), false);
    expect(buttons(inputs)).toEqual([]);
  });
});

describe('type', () => {
  it('asks the frame that holds focus whether it takes text', async () => {
    let receive: (message: string) => void = () => undefined;
    const inputs: unknown[] = [];
    const transport: BidiTransport = {
      send: (message) => {
        const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { target?: { context: string }; arguments?: { value: string }[] } };
        const reply = (result: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result })));
        if (method === 'input.performActions') {
          inputs.push(params);
          return reply({});
        }
        const inFrame = params.target?.context === 'frame';
        // The document of the tab holds focus in an iframe, and only the frame's own document has a field.
        const result = params.arguments?.[0]?.value !== 'focusedFrame' ? { type: 'string', value: String(inFrame) } : inFrame ? { type: 'null' } : { type: 'window', value: { context: 'frame' } };
        reply({ type: 'success', result, realm: 'r' });
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const tab = new Tab(new BidiConnection(transport), 'top');
    tab.addFrame('frame');
    await typeText(tab, 'a', false, budgetFor('type'));
    expect(inputs).toHaveLength(1);
  });
});

describe('type with replace', () => {
  const focusedOp = (selected: boolean) => (name: string, args: unknown[]) => ({ value: name !== 'focused' ? null : args[0] === 'takesText' ? true : selected ? true : null });

  it('sends no key when focus left before the content was selected', async () => {
    const { tab, inputs } = scriptedTab(focusedOp(false), () => ({ type: 'null' }));
    await expect(typeText(tab, 'new', true, budgetFor('type'))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/did not keep keyboard focus/) });
    expect(inputs).toEqual([]);
  });

  it('deletes the selection, then types', async () => {
    const { tab, inputs } = scriptedTab(focusedOp(true), () => ({ type: 'null' }));
    await typeText(tab, 'new', true, budgetFor('type'));
    const keys = (inputs as { actions: { actions: { type: string; value: string }[] }[] }[]).map((input) => input.actions.flatMap((source) => source.actions.map((each) => `${each.type} ${each.value}`)));
    // U+E017 is the protocol's Delete key.
    expect(keys).toEqual([
      ['keyDown \uE017', 'keyUp \uE017'],
      ['keyDown n', 'keyUp n', 'keyDown e', 'keyUp e', 'keyDown w', 'keyUp w'],
    ]);
  });
});

/** A tab whose page library install is answered only once `release` runs; each library call after it is recorded by its op. */
function heldInstall(): { tab: Tab; calls: string[]; release: () => void } {
  let receive: (message: string) => void = () => undefined;
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: string[] = [];
  const transport: BidiTransport = {
    send: (message) => {
      const { id, params } = JSON.parse(message) as { id: number; params: { arguments?: { value: string }[] } };
      const reply = (result: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result } })));
      if (params.arguments === undefined) return void held.then(() => reply({ type: 'object', handle: 'library' }));
      calls.push(String((JSON.parse(params.arguments[1]!.value) as unknown[])[1]));
      reply({ type: 'string', value: 'true' });
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return { tab: new Tab(new BidiConnection(transport), 'top'), calls, release };
}

/** Runs `scrollIntoView` on a node of `tab` within `timeoutMs`. */
function scrollIntoViewOn(tab: Tab, timeoutMs: number): Promise<void> {
  const budget = new Budget({ signal: new AbortController().signal, timeoutMs, origin: 'test' }, 'locator.scrollIntoView');
  const home = { tab, context: 'top', pageId: 'n1' };
  return budget.run(() => performOnNode({ projectRoot: '.', touch: false, home: () => home }, home, { kind: 'scrollIntoView' }, budget));
}

describe('a wait whose page call waits for the library', () => {
  // The first call into a document waits for the page library's install; a reply after the wait ended must send no scroll.
  it('sends no scroll of scrollIntoView once its operation ended during the install', async () => {
    const { tab, calls, release } = heldInstall();
    await expect(scrollIntoViewOn(tab, 50)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toEqual([]);
  });

  // A wait gives up a little before its operation does: an install answered in between ends the wait as its own timeout, not as an engine failure.
  it('ends the wait as its own timeout when the install comes after the wait gave up but before the operation did', async () => {
    const { tab, calls, release } = heldInstall();
    // 400 ms: the wait gives up 40 ms before the operation.
    const scrolled = scrollIntoViewOn(tab, 400);
    setTimeout(release, 375);
    await expect(scrolled).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(calls).toEqual([]);
  });
});

describe('with a touchscreen', () => {
  /** The answers of a page whose node is a 100 by 40 box at 10,20, visible and ready for input. */
  const readyNode = (name: string): PageAnswer => {
    const answers: Record<string, unknown> = {
      checkEnabled: { ok: true },
      scrollIntoViewIfNeeded: true,
      box: { x: 10, y: 20, width: 100, height: 40 },
      metrics: { width: 800, height: 600 },
      hitTest: { ok: true },
    };
    return { value: answers[name] ?? null };
  };

  /** Each input call as one line per input source: its pointer type (or `key`), then its actions, a press and a release with the button's code. */
  const sources = (inputs: unknown[]): string[] =>
    (inputs as { actions: { type: string; parameters?: { pointerType: string }; actions: { type: string; x?: number; y?: number; button?: number; value?: string }[] }[] }[]).flatMap((input) =>
      input.actions.map((source) => {
        const steps = source.actions.map((each) => (each.type === 'pointerMove' ? `move ${each.x},${each.y}` : each.button !== undefined ? `${each.type} ${each.button}` : each.value === undefined ? each.type : `${each.type} ${each.value}`));
        return `${source.parameters?.pointerType ?? source.type}: ${steps.join(', ')}`;
      }),
    );

  /** Runs one locator action on the ready node, with touch emulated. */
  async function onNode(action: Parameters<typeof performOnNode>[2], answer: (name: string, args: unknown[]) => PageAnswer = readyNode): Promise<string[]> {
    const { tab, inputs } = scriptedTab(answer, () => ({ type: 'null' }));
    const home = { tab, context: 'top', pageId: 'n1' };
    await performOnNode({ projectRoot: '.', touch: true, home: () => home }, home, action, budgetFor(action.kind));
    return sources(inputs);
  }

  /** Runs one pointer action at a point, with touch emulated. */
  async function atPoint(action: Parameters<typeof performAtPoint>[2]): Promise<{ sent: string[]; calls: string[] }> {
    const calls: string[] = [];
    const { tab, inputs } = scriptedTab((name, args) => {
      calls.push(name);
      return readyNode(name === 'op' ? String(args[0]) : name);
    }, () => ({ type: 'null' }));
    await performAtPoint(tab, { x: 400, y: 300 }, action, budgetFor(action.kind), true);
    return { sent: sources(inputs), calls };
  }

  it('taps a node with a touch at its centre', async () => {
    expect(await onNode({ kind: 'tap' })).toEqual(['touch: move 60,40, pointerDown 0, pointerUp 0']);
  });

  it('holds modifiers for a touch tap', async () => {
    // U+E008 is the protocol's Shift key.
    expect(await onNode({ kind: 'tap', modifiers: ['Shift'] })).toEqual(['key: keyDown ', 'touch: move 60,40, pointerDown 0, pointerUp 0', 'key: keyUp ']);
  });

  it('taps a double and a multi-tap in one call at one point', async () => {
    expect(await onNode({ kind: 'doubleTap' })).toEqual(['touch: move 60,40, pointerDown 0, pointerUp 0, pointerDown 0, pointerUp 0']);
    expect(await onNode({ kind: 'multiTap', count: 3 })).toEqual(['touch: move 60,40, pointerDown 0, pointerUp 0, pointerDown 0, pointerUp 0, pointerDown 0, pointerUp 0']);
  });

  it('clicks with the mouse for click(), dblclick(), click({ count }), and a secondary tap', async () => {
    expect(await onNode({ kind: 'tap', pointer: 'mouse' })).toEqual(['mouse: move 60,40, pointerDown 0, pointerUp 0']);
    expect(await onNode({ kind: 'doubleTap', pointer: 'mouse' })).toEqual(['mouse: move 60,40, pointerDown 0, pointerUp 0, pointerDown 0, pointerUp 0']);
    expect(await onNode({ kind: 'multiTap', count: 3, pointer: 'mouse' })).toEqual(['mouse: move 60,40, pointerDown 0, pointerUp 0, pointerDown 0, pointerUp 0, pointerDown 0, pointerUp 0']);
    expect(await onNode({ kind: 'secondaryTap' })).toEqual(['mouse: move 60,40, pointerDown 2, pointerUp 2']);
  });

  it('hovers with the mouse', async () => {
    expect(await onNode({ kind: 'hover' })).toEqual(['mouse: move 60,40']);
  });

  it('checks a box with a touch tap', async () => {
    let checked = false;
    const sent = await onNode({ kind: 'check' }, (name) => {
      if (name === 'readChecked') {
        const now = checked;
        checked = true;
        return { value: now };
      }
      return readyNode(name);
    });
    expect(sent).toEqual(['touch: move 60,40, pointerDown 0, pointerUp 0']);
  });

  it('holds a long press with the finger down', async () => {
    expect(await onNode({ kind: 'longPress', durationMs: 10 })).toEqual(['touch: move 60,40, pointerDown 0', 'touch: pointerUp 0']);
  });

  it('swipes a node with a finger across the middle of its box, against the direction', async () => {
    const sent = await onNode({ kind: 'swipe', direction: 'down', momentum: 'fast' });
    // 85% of the box's 40 pixels for fast momentum, centred on the box, with no rest before the finger lifts.
    expect(sent[0]).toBe('touch: move 60,57, pointerDown 0');
    expect(sent.slice(-2)).toEqual(['touch: move 60,23', 'touch: pointerUp 0']);
    expect(sent).toHaveLength(10);
  });

  it('refuses a touch swipe too short for the browser to read as a pan, before any input', async () => {
    const tiny = (name: string): PageAnswer => (name === 'box' ? { value: { x: 10, y: 20, width: 100, height: 10 } } : readyNode(name));
    await expect(onNode({ kind: 'swipe', direction: 'down', momentum: 'slow' }, tiny)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/too little room on screen to swipe down/) });
  });

  it('refuses a touch swipe on a node whose start is covered, though its centre is clear, before any input', async () => {
    const covered = (name: string, args: unknown[]): PageAnswer => (name === 'hitTest' && Number(args[1]) > 50 ? { value: { ok: false, reason: 'another element covers it there' } } : readyNode(name));
    const { tab, inputs } = scriptedTab(covered, () => ({ type: 'null' }));
    const home = { tab, context: 'top', pageId: 'n1' };
    await expect(performOnNode({ projectRoot: '.', touch: true, home: () => home }, home, { kind: 'swipe', direction: 'down', momentum: 'fast' }, budgetFor('swipe'))).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/the swipe cannot start on it: another element covers it there/),
    });
    expect(inputs).toEqual([]);
  });

  it('swipes a node in a frame over the part of its box inside the frame', async () => {
    const calls: string[] = [];
    // A 300 pixel tall node in a 300 by 200 frame at 100,100 of the tab: only its top 180 pixels are in the frame.
    const framed = (name: string, args: unknown[], context: string): PageAnswer => {
      if (name === 'hitTest') calls.push(`hitTest ${args.join(',')}`);
      if (name === 'box') return { value: { x: 10, y: 20, width: 100, height: 300 } };
      if (name === 'metrics') return { value: context === 'frame' ? { width: 300, height: 200 } : { width: 800, height: 600 } };
      if (name === 'frameBox') return { value: { x: 100, y: 100, hit: true } };
      return readyNode(name);
    };
    const { tab, inputs } = scriptedTab(framed, () => ({ type: 'null' }));
    tab.linkFrame('frame', 'top', 'iframe');
    const home = { tab, context: 'frame', pageId: 'n1' };
    await performOnNode({ projectRoot: '.', touch: true, home: () => home }, home, { kind: 'swipe', direction: 'down' }, budgetFor('swipe'));
    // 60% of the 180 pixels in the frame, centred on them, so the finger stays inside the frame.
    expect(sources(inputs)[0]).toBe('touch: move 160,264, pointerDown 0');
    expect(sources(inputs).slice(-3)).toEqual(['touch: move 160,156', 'touch: move 160,156', 'touch: pointerUp 0']);
    expect(calls.at(-1)).toBe('hitTest 60,164');
  });

  it('swipes a node taller than its frame, whose centre is outside the frame, over the part the frame shows', async () => {
    // A 900 pixel tall node at the top of a 300 by 200 frame at 0,0 of the tab: a hit test past the frame's bottom finds nothing.
    const framed = (name: string, args: unknown[], context: string): PageAnswer => {
      if (name === 'hitTest') return { value: Number(args[1]) < 200 ? { ok: true } : { ok: false, reason: 'its centre is outside the window' } };
      if (name === 'box') return { value: { x: 0, y: 0, width: 300, height: 900 } };
      if (name === 'metrics') return { value: context === 'frame' ? { width: 300, height: 200 } : { width: 800, height: 600 } };
      if (name === 'frameBox') return { value: { x: 0, y: 0, hit: true } };
      return readyNode(name);
    };
    const { tab, inputs } = scriptedTab(framed, () => ({ type: 'null' }));
    tab.linkFrame('frame', 'top', 'iframe');
    const home = { tab, context: 'frame', pageId: 'n1' };
    await performOnNode({ projectRoot: '.', touch: true, home: () => home }, home, { kind: 'swipe', direction: 'down' }, budgetFor('swipe'));
    // 60% of the 200 pixels in the frame, centred on them.
    expect(sources(inputs)[0]).toBe('touch: move 150,160, pointerDown 0');
    expect(sources(inputs).at(-2)).toBe('touch: move 150,40');
  });

  it('scrolls a node whose swipe start is covered to the centre, and swipes from where it lands', async () => {
    let box = { x: 0, y: 100, width: 400, height: 200 };
    const footer = (name: string, args: unknown[]): PageAnswer => {
      if (name === 'scrollIntoView') box = { x: 0, y: 50, width: 400, height: 200 };
      if (name === 'box') return { value: box };
      if (name === 'hitTest') return { value: Number(args[1]) > 220 ? { ok: false, reason: 'another element (footer) would receive the click' } : { ok: true } };
      return readyNode(name);
    };
    const { tab, inputs } = scriptedTab(footer, () => ({ type: 'null' }));
    const home = { tab, context: 'top', pageId: 'n1' };
    await performOnNode({ projectRoot: '.', touch: true, home: () => home }, home, { kind: 'swipe', direction: 'down' }, budgetFor('swipe'));
    expect(sources(inputs)[0]).toBe('touch: move 200,210, pointerDown 0');
    expect(sources(inputs).at(-2)).toBe('touch: move 200,90');
  });

  it('refuses a touch swipe between two points too short for the browser to read as a pan, before any input', async () => {
    const { tab, inputs } = scriptedTab(readyNode, () => ({ type: 'null' }));
    await expect(performAtPoint(tab, { x: 50, y: 50 }, { kind: 'swipeTo', target: { x: 51, y: 50 } }, budgetFor('swipeTo'), true)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/too short for the browser to read as a pan/) });
    expect(inputs).toEqual([]);
  });

  it('taps and double-taps a point with a touch, and clicks it for click({ position })', async () => {
    expect((await atPoint({ kind: 'tap' })).sent).toEqual(['touch: move 400,300, pointerDown 0, pointerUp 0']);
    expect((await atPoint({ kind: 'doubleTap' })).sent).toEqual(['touch: move 400,300, pointerDown 0, pointerUp 0, pointerDown 0, pointerUp 0']);
    expect((await atPoint({ kind: 'tap', pointer: 'mouse' })).sent).toEqual(['mouse: move 400,300, pointerDown 0, pointerUp 0']);
  });

  it('drags a finger between two points with no HTML drag', async () => {
    const { sent, calls } = await atPoint({ kind: 'dragTo', target: { x: 480, y: 300 } });
    expect(calls).not.toContain('htmlDrag');
    expect(sent[0]).toBe('touch: move 400,300, pointerDown 0');
    expect(sent.slice(1, -1)).toEqual([410, 420, 430, 440, 450, 460, 470, 480].map((x) => `touch: move ${x},300`));
    expect(sent.at(-1)).toBe('touch: pointerUp 0');
  });

  it('lifts the finger when the browser fails the call that put it down', async () => {
    const { tab, inputs } = scriptedTab(readyNode, () => ({ type: 'null' }), (index) => (index === 0 ? 'the connection dropped' : undefined));
    await expect(performAtPoint(tab, { x: 400, y: 300 }, { kind: 'dragTo', target: { x: 480, y: 300 } }, budgetFor('dragTo'), true)).rejects.toThrow(/the connection dropped/);
    expect(sources(inputs)).toEqual(['touch: move 400,300, pointerDown 0', 'touch: pointerUp 0']);
  });

  it('lifts the finger when the browser fails the call that put it down for a long press', async () => {
    const { tab, inputs } = scriptedTab(readyNode, () => ({ type: 'null' }), (index) => (index === 0 ? 'the connection dropped' : undefined));
    await expect(performAtPoint(tab, { x: 400, y: 300 }, { kind: 'longPress', durationMs: 10 }, budgetFor('longPress'), true)).rejects.toThrow(/the connection dropped/);
    expect(sources(inputs)).toEqual(['touch: move 400,300, pointerDown 0', 'touch: pointerUp 0']);
  });

  it.each([
    { kind: 'longPress', durationMs: 10 },
    { kind: 'dragTo', target: { x: 480, y: 300 } },
  ] as const)('reports why a $kind failed when lifting the finger fails too', async (action) => {
    const { tab, inputs } = scriptedTab(readyNode, () => ({ type: 'null' }), (index) => (index === 0 ? 'the finger did not go down' : 'the connection dropped'));
    await expect(performAtPoint(tab, { x: 400, y: 300 }, action, budgetFor(action.kind), true)).rejects.toThrow(/the finger did not go down/);
    expect(sources(inputs)).toEqual(['touch: move 400,300, pointerDown 0', 'touch: pointerUp 0']);
  });

  it('refuses a touch long press longer than the time left, before the finger goes down', async () => {
    const { tab, inputs } = scriptedTab(readyNode, () => ({ type: 'null' }));
    await expect(performAtPoint(tab, { x: 400, y: 300 }, { kind: 'longPress', durationMs: 5000 }, budgetFor('longPress'), true)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: expect.stringMatching(/does not fit/) });
    expect(inputs).toEqual([]);
  });

  it('swipes from a point, resting at the end before the finger lifts', async () => {
    const { sent } = await atPoint({ kind: 'swipe', direction: 'up' });
    // 60% of the viewport's 600 pixels, from the point down, kept a pixel inside the viewport.
    expect(sent[0]).toBe('touch: move 400,300, pointerDown 0');
    expect(sent.slice(-3)).toEqual(['touch: move 400,599', 'touch: move 400,599', 'touch: pointerUp 0']);
  });
});
