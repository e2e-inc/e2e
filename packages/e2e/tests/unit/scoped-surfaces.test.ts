/**
 * A locator and a frame scope carry the queries and nothing that acts on the
 * whole screen. A viewport tap on one would land outside the node or frame it
 * names, so `tapAt`, `doubleTapAt`, the tree, a pause, and the keyboard exist
 * only on `screen`, in TypeScript and at runtime. A point inside a node goes
 * through `locator.tap({ position })`, relative to the resolved node.
 */

import { describe, expect, it } from 'vitest';
import { resolveExpression, scopeScreen, type LocatorExpression } from '@e2e-dev/core/lib/engine/index';
import { screenOver } from '../helpers/screen-over.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { useFakeTime } from '../helpers/fake-time.ts';

useFakeTime();

const QUERIES = ['getByDisplayValue', 'getByLabel', 'getByPlaceholder', 'getByRole', 'getByTestId', 'getByText'];
const SCREEN_ONLY = ['tapAt', 'doubleTapAt', 'tree', 'debug', 'pause', 'keyboard', 'navigate', 'back', 'startRecording', 'stopRecording'];
const BOX = { ref: { id: 'agree', revision: '' }, role: 'checkbox' as const, name: 'Agree', rect: { x: 10, y: 20, width: 100, height: 40 } };

/** The nodes an expression matches, a frame's from inside it. */
const inFrame = (expression: LocatorExpression) => resolveExpression(expression.kind === 'custom' && expression.source !== undefined ? expression.source : expression, [BOX]);

/** A screen over one box that logs every pointer action, and a frame scope on it. */
async function boxScreen(timeoutMs = 1_000) {
  const at: string[] = [];
  const { screen, steps } = await screenOver({
    locate: async (expression) => inFrame(expression),
    observe: () => snapshot([BOX]),
    perform: () => undefined,
    performAt: (point, action) => {
      at.push(`${action.kind} @ ${point.x},${point.y}`);
    },
    timeoutMs,
  });
  const frame = scopeScreen(screen, (source) => ({ kind: 'custom', type: 'frame', value: '#pay', source }));
  return { screen, frame, steps, at };
}

describe('scoped surfaces', () => {
  it('keeps viewport input, the tree, a pause, and the keyboard on the screen', async () => {
    const { screen } = await boxScreen();
    for (const member of ['tapAt', 'doubleTapAt', 'swipe', 'scrollTo', 'scrollUntilVisible', 'tree', 'debug', 'pause', 'keyboard', ...QUERIES]) {
      expect(screen, member).toHaveProperty(member);
    }
  });

  it('gives a locator no member that acts on the whole screen', async () => {
    const { screen, at, steps } = await boxScreen();
    const locator = screen.getByLabel('Agree');
    for (const member of SCREEN_ONLY) expect(member in locator, member).toBe(false);
    // The scoped gestures are the locator's own.
    for (const member of ['tap', 'swipe', 'scrollTo', 'scrollUntilVisible', 'scrollIntoView', ...QUERIES]) {
      expect(locator, member).toHaveProperty(member);
    }
    expect(() => (locator as unknown as { tapAt(point: object): unknown }).tapAt({ x: 5, y: 5 })).toThrow(TypeError);
    expect(at).toEqual([]);
    expect(steps.all()).toEqual([]);
  });

  it('gives a frame scope the queries only', async () => {
    const { frame, at } = await boxScreen();
    expect(Object.keys(frame).toSorted()).toEqual(QUERIES);
    for (const member of [...SCREEN_ONLY, 'swipe', 'scrollTo', 'scrollUntilVisible']) expect(member in frame, member).toBe(false);
    expect(at).toEqual([]);
  });

  it('taps a position relative to the node the locator resolves, on a screen and in a frame', async () => {
    const { screen, frame, steps, at } = await boxScreen();
    await screen.getByLabel('Agree').tap({ position: { x: 3, y: 4 } });
    await frame.getByLabel('Agree').click({ position: { x: 0, y: 0 } });
    expect(at).toEqual(['tap @ 13,24', 'tap @ 10,20']);
    expect(steps.all().map((step) => [step.api, step.status])).toEqual([
      ['locator.tap', 'passed'],
      ['locator.click', 'passed'],
    ]);
  });

  it('sends no tap for a position on a locator that matches nothing', async () => {
    const { screen, frame, at } = await boxScreen(50);
    for (const scope of [screen, frame]) {
      await expect(scope.getByLabel('Missing').tap({ position: { x: 3, y: 4 } })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    }
    expect(at).toEqual([]);
  });
});
