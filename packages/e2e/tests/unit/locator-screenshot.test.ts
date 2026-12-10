/**
 * `locator.screenshot()` cuts the engine's screenshot of the screen to the
 * one match's box, at the screenshot's own pixel density, and never keeps a
 * capture the match moved during.
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EngineError, resolveExpression, type SemanticNode } from '@e2e-dev/core/lib/engine/index';
import { encodeSync } from '@swc/anyfiles-image';
import { decodePng, type RgbaImage } from '@e2e-dev/core/lib/internal/image';
import type { Locator } from '@e2e-dev/core/lib/types';
import { useFakeTime } from '../helpers/fake-time.ts';
import { screenOver } from '../helpers/screen-over.ts';
import { snapshot } from '../helpers/snapshot.ts';

/** PNG bytes of a fixture image, encoded synchronously so a fake engine's screenshot can write them. */
function pngOf(image: RgbaImage): Uint8Array {
  return encodeSync(image, { format: 'png' });
}

// A slow runner can only stall these synchronous fake engines, and on fake time a stall uses up no test's timeout.
useFakeTime();

const VIEWPORT = { width: 100, height: 50 };
const RED = [255, 0, 0, 255] as const;
const WHITE = [255, 255, 255, 255] as const;

let artifactsDir: string;
beforeEach(() => {
  artifactsDir = mkdtempSync(path.join(tmpdir(), 'e2e-locator-screenshot-'));
  mkdirSync(path.join(artifactsDir, 'screenshots'));
});
afterEach(() => {
  rmSync(artifactsDir, { recursive: true, force: true });
});

function card(rect: NonNullable<SemanticNode['rect']>): SemanticNode {
  return { ref: { id: 'card', revision: '' }, role: 'group', name: 'Card', testId: 'card', rect };
}

/** The viewport at `scale` image pixels per viewport pixel, white, with `box` (in viewport pixels) red. */
function screenImage(scale: number, box: NonNullable<SemanticNode['rect']>): RgbaImage {
  const width = VIEWPORT.width * scale;
  const height = VIEWPORT.height * scale;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inside = x >= box.x * scale && x < (box.x + box.width) * scale && y >= box.y * scale && y < (box.y + box.height) * scale;
      data.set(inside ? RED : WHITE, (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

/** A screen whose engine answers every screenshot with `image`, and whose one node is whatever `node` answers at each read, given the captures so far. */
async function screenWith(
  image: RgbaImage,
  node: (captures: number) => SemanticNode,
  timeoutMs = 2_000,
  observed: (captures: number) => void = () => undefined,
  registered: (relativePath: string) => void = () => undefined,
): Promise<{ card: Locator; captures: () => number }> {
  let captures = 0;
  const { screen } = await screenOver({
    locate: (expression) => resolveExpression(expression, [node(captures)]),
    observe: () => {
      observed(captures);
      return snapshot([node(captures)], { viewport: VIEWPORT });
    },
    perform: () => undefined,
    screenshot: () => {
      captures += 1;
      return pngOf(image);
    },
    artifactsDir,
    registered,
    timeoutMs,
  });
  return { card: screen.getByTestId('card'), captures: () => captures };
}

/** Whether every pixel of the image is `color`. */
function isAll(image: RgbaImage, color: readonly number[]): boolean {
  for (let at = 0; at < image.data.length; at += 4) {
    if (color.some((channel, index) => image.data[at + index] !== channel)) return false;
  }
  return true;
}

/** A white `width` by `height` pixel screen with `box`, in dp at `density` pixels per dp, red. */
function androidScreen(width: number, height: number, density: number, box: NonNullable<SemanticNode['rect']>): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inside = x >= box.x * density && x < (box.x + box.width) * density && y >= box.y * density && y < (box.y + box.height) * density;
      data.set(inside ? RED : WHITE, (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

/** How many rows of the image are red at column `x`, the middle one by default. */
function redRows(image: RgbaImage, x = Math.floor(image.width / 2)): number {
  let red = 0;
  for (let row = 0; row < image.height; row += 1) {
    const at = (row * image.width + x) * 4;
    if (RED.every((channel, index) => image.data[at + index] === channel)) red += 1;
  }
  return red;
}

describe('locator.screenshot', () => {
  it('keeps the match and nothing around it, and returns the absolute path', async () => {
    const box = { x: 10, y: 20, width: 30, height: 15 };
    const { card: locator } = await screenWith(screenImage(1, box), () => card(box));
    const file = await locator.screenshot('card');
    expect(file).toBe(path.join(artifactsDir, 'screenshots', '001-card.png'));
    const image = await decodePng(readFileSync(file));
    expect({ width: image.width, height: image.height }).toEqual({ width: 30, height: 15 });
    expect(isAll(image, RED)).toBe(true);
  });

  it('cuts at the density of the screenshot, not of the box', async () => {
    const box = { x: 10, y: 20, width: 30, height: 15 };
    const { card: locator } = await screenWith(screenImage(2, box), () => card(box));
    const image = await decodePng(readFileSync(await locator.screenshot()));
    expect({ width: image.width, height: image.height }).toEqual({ width: 60, height: 30 });
    expect(isAll(image, RED)).toBe(true);
  });

  it('keeps the part inside the viewport of a match larger than it', async () => {
    const box = { x: 80, y: 40, width: 50, height: 50 };
    const { card: locator } = await screenWith(screenImage(1, box), () => card(box));
    const image = await decodePng(readFileSync(await locator.screenshot()));
    expect({ width: image.width, height: image.height }).toEqual({ width: 20, height: 10 });
  });

  it('takes the capture again when the match moved during it, and keeps one file', async () => {
    const settled = { x: 10, y: 20, width: 30, height: 15 };
    // The box moves during the first capture, then holds.
    const { card: locator, captures } = await screenWith(screenImage(1, settled), (taken) => card(taken === 0 ? { ...settled, y: 0 } : settled));
    const file = await locator.screenshot();
    expect(captures()).toBe(2);
    expect(readdirSync(path.join(artifactsDir, 'screenshots'))).toEqual([path.basename(file)]);
    expect(isAll(await decodePng(readFileSync(file)), RED)).toBe(true);
  });

  it('fails as LOCATOR_NOT_FOUND, naming why, for a match outside the viewport, and captures nothing', async () => {
    const box = { x: 500, y: 500, width: 30, height: 15 };
    const { card: locator, captures } = await screenWith(screenImage(1, box), () => card(box), 300);
    await expect(locator.screenshot()).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      message: expect.stringContaining('is outside the viewport'),
    });
    expect(captures()).toBe(0);
  });

  it('scales both axes by the width, as the engines place their masks', async () => {
    const box = { x: 10, y: 20, width: 30, height: 15 };
    // Twice the viewport across, and taller than twice: a bar the viewport does not count.
    const image = screenImage(2, box);
    const taller: RgbaImage = { width: image.width, height: image.height + 20, data: new Uint8Array([...image.data, ...new Uint8Array(image.width * 20 * 4).fill(255)]) };
    const { card: locator } = await screenWith(taller, () => card(box));
    const cut = await decodePng(readFileSync(await locator.screenshot()));
    expect({ width: cut.width, height: cut.height }).toEqual({ width: 60, height: 30 });
    expect(isAll(cut, RED)).toBe(true);
  });

  it.each([
    // 411.43x914.29 dp, reported as 411x914.
    { width: 1080, height: 2400, density: 2.625, box: { x: 40, y: 800, width: 240, height: 100 } },
    // 392.73x881.45 dp, reported as 393x881, with the box ending a dp above the bottom.
    { width: 1080, height: 2424, density: 2.75, box: { x: 40, y: 760, width: 240, height: 120 } },
    // 411.43x960 dp, reported as 411x960: the width's rounding alone moves the height by a whole dp.
    { width: 1080, height: 2520, density: 2.625, box: { x: 40, y: 840, width: 240, height: 110 } },
  ])('cuts within a pixel on a $width x $height Android screen at density $density, its viewport rounded to whole dp', async ({ width, height, density, box }) => {
    const viewport = { width: Math.round(width / density), height: Math.round(height / density) };
    const image = androidScreen(width, height, density, box);
    const { screen } = await screenOver({
      locate: (expression) => resolveExpression(expression, [card(box)]),
      observe: () => snapshot([card(box)], { viewport }),
      perform: () => undefined,
      screenshot: () => pngOf(image),
      artifactsDir,
      timeoutMs: 2_000,
    });

    const cut = await decodePng(readFileSync(await screen.getByTestId('card').screenshot()));

    // Within a pixel: at most one row of the card left out, and at most one row from around it.
    expect(redRows(cut)).toBeGreaterThanOrEqual(redRows(image, Math.floor((box.x + box.width / 2) * density)) - 1);
    expect(cut.height - redRows(cut)).toBeLessThanOrEqual(1);
  });

  it('keeps the width\'s scale for the height on an Android screen with a system bar below the viewport', async () => {
    // A 24 dp navigation bar the 411x914 viewport doesn't count.
    const density = 1080 / 411;
    const box = { x: 40, y: 800, width: 240, height: 100 };
    const viewport = { width: 411, height: 914 };
    const image = androidScreen(1080, Math.round((914 + 24) * density), density, box);
    const { screen } = await screenOver({
      locate: (expression) => resolveExpression(expression, [card(box)]),
      observe: () => snapshot([card(box)], { viewport }),
      perform: () => undefined,
      screenshot: () => pngOf(image),
      artifactsDir,
      timeoutMs: 2_000,
    });

    const cut = await decodePng(readFileSync(await screen.getByTestId('card').screenshot()));

    expect(redRows(cut)).toBeGreaterThanOrEqual(redRows(image, Math.floor((box.x + box.width / 2) * density)) - 1);
    expect(cut.height - redRows(cut)).toBeLessThanOrEqual(1);
  });

  it('leaves no file behind when the round fails after the capture', async () => {
    const box = { x: 10, y: 20, width: 30, height: 15 };
    const { card: locator, captures } = await screenWith(screenImage(1, box), (taken) => {
      if (taken > 0) throw new EngineError('ENGINE_FAILURE', 'the engine lost the screen', { retryable: false });
      return card(box);
    });
    await expect(locator.screenshot()).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(captures()).toBe(1);
    expect(readdirSync(path.join(artifactsDir, 'screenshots'))).toEqual([]);
  });

  it('takes the round again when the document was replaced during it', async () => {
    const box = { x: 10, y: 20, width: 30, height: 15 };
    let observations = 0;
    const { card: locator } = await screenWith(screenImage(1, box), () => card(box), 2_000, () => {
      observations += 1;
      if (observations === 1) throw new EngineError('NODE_STALE', 'the document was replaced', { retryable: true });
    });
    expect(isAll(await decodePng(readFileSync(await locator.screenshot())), RED)).toBe(true);
    // One that threw, then the viewport before and after the kept capture.
    expect(observations).toBe(3);
  });

  it('cuts the part inside the viewport when the screenshot shows more than the viewport', async () => {
    // A 100 by 50 viewport at 2x, with 20 more image rows below it; the card's lower 30 rows are outside the viewport.
    const box = { x: 10, y: 40, width: 20, height: 40 };
    const image = screenImage(2, box);
    const taller: RgbaImage = { width: image.width, height: image.height + 20, data: new Uint8Array([...image.data, ...new Uint8Array(image.width * 20 * 4).fill(255)]) };
    const { card: locator } = await screenWith(taller, () => card(box));
    const cut = await decodePng(readFileSync(await locator.screenshot()));
    expect({ width: cut.width, height: cut.height }).toEqual({ width: 40, height: 20 });
  });

  it('takes the capture again when the viewport changed size during it', async () => {
    const box = { x: 10, y: 20, width: 30, height: 15 };
    let captures = 0;
    // The first capture is taken as the window doubles: its pixels belong to neither size.
    const viewport = (): { width: number; height: number } => (captures === 0 ? VIEWPORT : { width: 200, height: 100 });
    const { screen } = await screenOver({
      locate: (expression) => resolveExpression(expression, [card(box)]),
      observe: () => snapshot([card(box)], { viewport: viewport() }),
      perform: () => undefined,
      screenshot: () => {
        captures += 1;
        return pngOf(screenImage(captures === 1 ? 2 : 1, captures === 1 ? box : { x: 5, y: 10, width: 15, height: 7.5 }));
      },
      artifactsDir,
      timeoutMs: 2_000,
    });
    const file = await screen.getByTestId('card').screenshot();
    expect(captures).toBe(2);
    expect(readdirSync(path.join(artifactsDir, 'screenshots'))).toEqual([path.basename(file)]);
    const cut = await decodePng(readFileSync(file));
    // The kept capture is the settled one: 100 image pixels across a 200 wide viewport, so the 30 by 15 box is 15 by 8.
    expect({ width: cut.width, height: cut.height }).toEqual({ width: 15, height: 8 });
  });

  it('scrolls the match back when the page moved it out of the viewport after the first scroll', async () => {
    const inView = { x: 10, y: 20, width: 30, height: 15 };
    let scrolls = 0;
    // The first scroll lands, then a banner pushes the card below the viewport; the second scroll brings it back.
    const box = (): typeof inView => (scrolls === 1 ? { ...inView, y: 400 } : inView);
    let captures = 0;
    const { screen } = await screenOver({
      locate: (expression) => resolveExpression(expression, [card(box())]),
      observe: () => snapshot([card(box())], { viewport: VIEWPORT }),
      perform: (_ref, action) => {
        if (action.kind === 'scrollIntoView') scrolls += 1;
      },
      screenshot: () => {
        captures += 1;
        return pngOf(screenImage(1, inView));
      },
      artifactsDir,
      timeoutMs: 2_000,
    });
    expect(isAll(await decodePng(readFileSync(await screen.getByTestId('card').screenshot())), RED)).toBe(true);
    expect(scrolls).toBe(2);
    expect(captures).toBe(1);
  });

  it('returns the path the session wrote, joined to the artifacts directory', async () => {
    const box = { x: 10, y: 20, width: 30, height: 15 };
    const registered: string[] = [];
    const { card: locator } = await screenWith(screenImage(1, box), () => card(box), 2_000, () => undefined, (relative) => registered.push(relative));
    const file = await locator.screenshot('card');
    // The report takes `/` only, whatever the platform joins with.
    expect(registered).toEqual(['screenshots/001-card.png']);
    expect(file).toBe(path.join(artifactsDir, 'screenshots', '001-card.png'));
  });

  it('says so when the engine\'s screenshot is not a PNG', async () => {
    const box = { x: 10, y: 20, width: 30, height: 15 };
    const { screen } = await screenOver({
      locate: (expression) => resolveExpression(expression, [card(box)]),
      observe: () => snapshot([card(box)], { viewport: VIEWPORT }),
      perform: () => undefined,
      screenshot: () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]),
      artifactsDir,
      timeoutMs: 2_000,
    });
    await expect(screen.getByTestId('card').screenshot()).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('cuts a PNG of the viewport'),
    });
    expect(readdirSync(path.join(artifactsDir, 'screenshots'))).toEqual([]);
  });

  it('refuses anything but a label before it captures', async () => {
    const box = { x: 10, y: 20, width: 30, height: 15 };
    const { card: locator, captures } = await screenWith(screenImage(1, box), () => card(box));
    expect(() => locator.screenshot({ path: 'card.png' } as unknown as string)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    expect(captures()).toBe(0);
  });
});
