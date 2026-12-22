import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodePng } from '@e2e-dev/core/lib/internal/image';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { resultByTitle, runProject, runProjectWithConfigFile, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';

const SUITE = `import { test } from '@e2e-dev/web';

test('captures the heading', async ({ app, screen }) => {
  await app.open();
  const heading = screen.getByRole('heading').first();
  const box = await heading.boundingBox();
  const file = await heading.screenshot('heading');
  if (!file.endsWith('heading.png')) throw new Error('unexpected file ' + file);
  if (box === null) throw new Error('the heading has no box');
});
`;

describe('locator.screenshot in a run', () => {
  let app: FixtureApp;
  let outcome: RunOutcome;
  let project: FixtureProject;

  beforeAll(async () => {
    app = await startFixtureApp();
    ({ outcome, project } = await runProject({ 'tests/shot.e2e.ts': SUITE }, { appUrl: app.url }));
  });

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('links one screenshot artifact from its step, on a path the report schema takes', () => {
    const result = resultByTitle(outcome, 'captures the heading');
    expect(result.status, JSON.stringify(result.attempts.at(-1)?.error)).toBe('passed');
    assertValidReport(outcome.report);
    const attempt = result.attempts[0]!;
    const step = attempt.steps.find((candidate) => candidate.api === 'locator.screenshot')!;
    expect(step.label).toContain('heading');
    expect(step.artifacts).toHaveLength(1);
    const artifact = attempt.artifacts.find((candidate) => candidate.id === step.artifacts[0])!;
    expect(artifact).toMatchObject({ kind: 'screenshot', mediaType: 'image/png' });
    expect(artifact.path).toMatch(/\/screenshots\/001-heading\.png$/);
    expect(artifact.path).not.toContain('\\');
  });

  it('writes the match alone: smaller than the viewport on both sides', async () => {
    const attempt = resultByTitle(outcome, 'captures the heading').attempts[0]!;
    const artifact = attempt.artifacts.find((candidate) => candidate.kind === 'screenshot')!;
    const image = await decodePng(readFileSync(path.join(project.dir, '.e2e', 'results', artifact.path!)));
    expect(image.width).toBeLessThan(1280);
    expect(image.height).toBeLessThan(720);
    expect(image.height).toBeGreaterThan(0);
  });
});

const FRACTIONAL = `import { readFileSync } from 'node:fs';
import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

const size = (file: string) => {
  const png = readFileSync(file);
  return [png.readUInt32BE(16), png.readUInt32BE(20)];
};

test('fractional boxes', async ({ app, context, screen }) => {
  await app.open();
  await screen.evaluate(() => {
    document.documentElement.innerHTML = '<head><style>body{margin:0;background:#fee1a5} #summary{position:absolute;left:36.25px;top:63.75px;width:100.5px;height:70.5px;background:#20ad77} #updated{position:absolute;left:20.4375px;top:32.4375px;width:100px;height:30px;background:#254379} #zoom{position:fixed;inset:0;margin:auto;width:60px;height:44px;background:#20ad77}</style></head><body><div id="summary"></div><div id="updated"></div><div id="zoom"></div></body>';
  });
  const clip = await screen.locator('#summary').boundingBox();
  const sizes = [size(await screen.screenshot({ clip: clip! }))];
  await expect(screen).toHaveScreenshot('masked.png', { scale: 'device', mask: [screen.locator('#updated')] });
  const zoom = screen.locator('#zoom');
  await context.setViewport({ width: 390, height: 820 });
  sizes.push(size(await zoom.screenshot()));
  await context.setViewport({ width: 391, height: 820 });
  sizes.push(size(await zoom.screenshot()));
  expect(sizes).toEqual([[125, 88], [75, 55], [76, 55]]);
  await expect(zoom).toHaveScreenshot('zoom.png', { scale: 'device' });
});
`;

describe('screenshots of fractional boxes at device scale 1.25', () => {
  let app: FixtureApp;
  let outcome: RunOutcome;
  let project: FixtureProject;

  beforeAll(async () => {
    app = await startFixtureApp();
    ({ outcome, project } = await runProjectWithConfigFile({ 'tests/fractional.e2e.ts': FRACTIONAL }, {
      appUrl: app.url,
      configSource: `import { web } from '@e2e-dev/web';
export default { targets: [{ name: 'scaled', engine: web({ deviceScaleFactor: 1.25 }), app: { url: process.env.APP_URL } }] };`,
      runOptions: { updateSnapshots: true },
    }));
  });

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('sizes clips and locator crops like Playwright, and masks every device pixel of a fractional box', async () => {
    const result = resultByTitle(outcome, 'fractional boxes');
    expect(result.status, JSON.stringify(result.attempts.at(-1)?.error)).toBe('passed');
    const snapshots = path.join(project.dir, 'tests', 'fractional.e2e.ts-snapshots');
    const snapshot = async (prefix: string) => {
      const file = readdirSync(snapshots).find((entry) => entry.startsWith(`${prefix}-`))!;
      return await decodePng(readFileSync(path.join(snapshots, file)));
    };
    const zoom = await snapshot('zoom');
    const masked = await snapshot('masked');
    const rgbAt = (x: number, y: number) => [...masked.data.subarray((y * masked.width + x) * 4, (y * masked.width + x) * 4 + 3)];
    expect({ zoom: [zoom.width, zoom.height], maskEdges: [rgbAt(25, 50), rgbAt(60, 40)] }).toEqual({ zoom: [76, 55], maskEdges: [[255, 0, 255], [255, 0, 255]] });
  });
});
