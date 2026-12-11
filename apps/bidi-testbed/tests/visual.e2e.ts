import { existsSync, readFileSync, statSync } from 'node:fs';
import { test } from '@e2e-dev/bidi';
import { expect } from 'e2e';

/** Reads width and height from a PNG IHDR header (bytes 16..24). */
function pngDimensions(filePath: string): { width: number; height: number } {
  const bytes = readFileSync(filePath);
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  };
}

test.describe('viewport, screenshots, password masking, and semantic tree', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('/visual');
  });

  test('resizes viewport with setViewport and updates responsive breakpoints', async ({ screen, context }) => {
    await context.setViewport({ width: 1000, height: 700 });
    await expect(screen.locator('#viewport-label')).toHaveText('desktop');
    await expect(screen.locator('#viewport-size')).toHaveText('1000x700');

    await context.setViewport({ width: 520, height: 640 });
    await expect(screen.locator('#viewport-label')).toHaveText('compact');
    await expect(screen.locator('#viewport-size')).toHaveText('520x640');
  });

  test('captures viewport, full-page, clipped, and locator screenshots as valid PNGs', async ({ app, screen, context }) => {
    await context.setViewport({ width: 960, height: 600 });

    const viewportShot = await app.screenshot('visual-viewport');
    expect(existsSync(viewportShot)).toBe(true);
    expect(statSync(viewportShot).size).toBeGreaterThan(100);
    const viewportSize = pngDimensions(viewportShot);

    const fullPageShot = await app.screenshot('visual-full', { fullPage: true });
    expect(existsSync(fullPageShot)).toBe(true);
    const fullSize = pngDimensions(fullPageShot);
    expect(fullSize.height).toBeGreaterThan(viewportSize.height);

    const clippedShot = await app.screenshot('visual-clip', { clip: { x: 0, y: 0, width: 200, height: 120 } });
    expect(existsSync(clippedShot)).toBe(true);
    const clipSize = pngDimensions(clippedShot);
    expect(clipSize.width).toBeGreaterThan(0);
    expect(clipSize.height).toBeGreaterThan(0);
    expect(clipSize.width).toBeLessThan(viewportSize.width);

    const bandShot = await screen.getByTestId('band-red').screenshot('band-red');
    expect(existsSync(bandShot)).toBe(true);
    expect(statSync(bandShot).size).toBeGreaterThan(100);
  });

  test('redacts password values in screen.tree and handles console/network events without failing', async ({ screen }) => {
    const tree = await screen.tree();
    expect(tree).toContain('Viewport, Screenshots & Masking');
    expect(tree).not.toContain('never-show-this');
    expect(tree).not.toContain('iframe-secret');

    await screen.getByRole('button', 'Emit console error').tap();
    await expect(screen.getByRole('status', 'Diagnostic status')).toHaveText('logged');

    await screen.getByRole('button', 'Trigger 500 fetch').tap();
    await expect(screen.getByRole('status', 'Diagnostic status')).toHaveText('status:500');
  });
});
