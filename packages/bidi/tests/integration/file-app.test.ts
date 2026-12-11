/**
 * Local `file:` apps in real browsers (Chromium and Firefox):
 * - strict file origin isolation (including Firefox `security.fileuri.strict_origin_policy`),
 * - sibling-file and out-of-directory iframe omission in `observe`, while `srcdoc` is admitted
 *   and `frameLocator` still enters sibling-file frames in locate mode,
 * - in-directory navigation, out-of-directory `POLICY_DENIED`, and no automatic screenshot retained
 *   through the `e2e` runner.
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { EngineCall, LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';
import { run } from 'e2e/runner';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { bidi } from '../../src/engine.ts';
import { resolveOptions } from '../../src/options.ts';
import type { BidiSurface } from '../../src/surface.ts';
import { BidiWorker } from '../../src/worker.ts';

const SECRET = 'OUTSIDE-APP-DIR-SECRET';
const signal = new AbortController().signal;
const call = (): EngineCall => ({ signal, timeoutMs: 15_000, origin: 'test' });

const bidiEntry = pathToFileURL(path.resolve(fileURLToPath(import.meta.url), '../../../src/index.ts')).href;
const e2eEntry = import.meta.resolve('e2e');

/** Flattens every name and text in a snapshot tree so containment assertions check the whole tree. */
function treeText(node: SemanticNode): string {
  const parts = [node.name, node.text, ...(node.children ?? []).map(treeText)];
  return parts.filter((part): part is string => part !== undefined && part !== '').join('\n');
}

/** Reads every file under `dir` (recursively) as latin1 text, returning empty when `dir` does not exist. */
function contentsUnder(dir: string): [string, string][] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries.flatMap((name) => {
    const file = path.join(dir, name);
    return statSync(file).isDirectory() ? contentsUnder(file) : [[file, readFileSync(file).toString('latin1')]];
  });
}

let root: string;
let appDir: string;
let indexUrl: string;
let secretTxtUrl: string;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-file-app-'));
  appDir = path.join(root, 'site');
  mkdirSync(path.join(appDir, 'pages'), { recursive: true });
  writeFileSync(path.join(root, 'secret.txt'), SECRET, 'utf8');
  writeFileSync(path.join(root, 'secret.html'), `<!doctype html><title>Secret</title><h1>${SECRET}</h1>`, 'utf8');
  writeFileSync(
    path.join(appDir, 'pages', 'about.html'),
    '<!doctype html><title>About</title><h1>About</h1><a href="../index.html">Home</a>',
    'utf8',
  );
  writeFileSync(
    path.join(appDir, 'pages', 'frame.html'),
    '<!doctype html><title>Frame</title><button type="button">Inside sibling</button>',
    'utf8',
  );
  writeFileSync(
    path.join(appDir, 'index.html'),
    [
      '<!doctype html><title>Home</title><h1>Home</h1>',
      '<a href="pages/about.html">About</a>',
      '<a href="../secret.html">Notes</a>',
      '<iframe id="sibling" src="pages/frame.html"></iframe>',
      '<iframe id="outside" src="../secret.html"></iframe>',
      '<iframe id="srcdoc" srcdoc="<p>inline-srcdoc</p>"></iframe>',
    ].join(''),
    'utf8',
  );
  indexUrl = pathToFileURL(path.join(appDir, 'index.html')).href;
  secretTxtUrl = pathToFileURL(path.join(root, 'secret.txt')).href;
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

describe.each(['chromium', 'firefox'] as const)('file: app containment on %s', (browser) => {
  const workers: BidiWorker[] = [];

  afterEach(async () => {
    for (const worker of workers.splice(0)) await worker.dispose({ signal });
  }, 60_000);

  it('blocks a file: page from fetching or reading a parent-directory file through an iframe', async () => {
    const worker = await BidiWorker.start(resolveOptions({ browser }), {
      app: { declared: { url: indexUrl } },
      projectRoot: root,
      headed: false,
      signal,
      onEvent: () => undefined,
    });
    workers.push(worker);
    const surface: BidiSurface = await worker.openSurface({ onEvent: () => undefined, traced: false, signal });
    await surface.navigate(indexUrl, 'complete', call(), 'app.open');

    const answer = await worker.connection().send('script.evaluate', {
      expression: `(async () => {
        const secretTxtUrl = ${JSON.stringify(secretTxtUrl)};
        let fetched = null;
        try {
          const response = await fetch(secretTxtUrl);
          fetched = await response.text();
        } catch (error) {
          fetched = 'BLOCKED:' + String(error);
        }
        let frameText = null;
        try {
          const frame = document.getElementById('outside');
          frameText = frame?.contentDocument?.body?.textContent ?? null;
        } catch (error) {
          frameText = 'BLOCKED:' + String(error);
        }
        let directHref = null;
        try {
          const frame = document.getElementById('outside');
          directHref = frame?.contentWindow?.location?.href ?? null;
        } catch (error) {
          directHref = 'BLOCKED:' + String(error);
        }
        return JSON.stringify({ fetched, frameText, directHref });
      })()`,
      target: { context: surface.shownTab()!.context },
      awaitPromise: true,
    });
    if (answer.type !== 'success' || answer.result.type !== 'string') throw new Error(`page evaluation failed: ${JSON.stringify(answer)}`);
    const result = JSON.parse(answer.result.value) as { fetched: string | null; frameText: string | null; directHref: string | null };

    expect(result.fetched).toMatch(/^BLOCKED:/);
    expect(result.fetched).not.toContain(SECRET);
    expect(result.frameText).toBeNull();
    expect(result.directHref).toMatch(/^BLOCKED:/);
  }, 60_000);

  it('omits sibling-file and outside iframes in observe while admitting srcdoc and resolving frameLocator in locate', async () => {
    const worker = await BidiWorker.start(resolveOptions({ browser }), {
      app: { declared: { url: indexUrl } },
      projectRoot: root,
      headed: false,
      signal,
      onEvent: () => undefined,
    });
    workers.push(worker);
    const surface: BidiSurface = await worker.openSurface({ onEvent: () => undefined, traced: false, signal });
    await surface.navigate(indexUrl, 'complete', call(), 'app.open');

    const observed = await surface.observe({}, call());
    expect(observed.location).toBe(indexUrl);
    const text = treeText(observed.root);
    expect(text).toContain('Home');
    expect(text).toContain('inline-srcdoc');
    expect(text).not.toContain('Inside sibling');
    expect(text).not.toContain(SECRET);

    const siblingButton: LocatorExpression = {
      kind: 'custom',
      type: 'frame',
      value: '#sibling',
      source: { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } },
    };
    const located = await surface.locate(siblingButton, call());
    expect(located.map((node) => node.name)).toEqual(['Inside sibling']);
  }, 60_000);

  it('enforces in-directory navigation, out-of-directory POLICY_DENIED, and retains no automatic screenshot through the runner', async () => {
    const projectDir = mkdtempSync(path.join(tmpdir(), `e2e-bidi-file-runner-${browser}-`));
    try {
      const suiteDir = path.join(projectDir, 'tests');
      mkdirSync(suiteDir, { recursive: true });
      writeFileSync(
        path.join(suiteDir, 'file-app.e2e.ts'),
        `import { test } from ${JSON.stringify(bidiEntry)};
import { expect } from ${JSON.stringify(e2eEntry)};

test('opens the file, pages beside it, and sibling frame locators', async ({ app, context, screen }) => {
  await app.open();
  await expect(screen.getByRole('heading', 'Home')).toBeVisible();
  await expect(screen.frameLocator('#sibling').getByRole('button', 'Inside sibling')).toBeVisible();
  await app.open('pages/about.html');
  await expect(screen.getByRole('heading', 'About')).toBeVisible();
  await screen.getByRole('link', 'Home').tap();
  await expect(screen.getByRole('heading', 'Home')).toBeVisible();
  expect(await context.url()).toMatch(/^file:.*\\/site\\/index\\.html$/);
});

for (const target of ['../secret.html', '/etc/hosts', 'file:///etc/hosts', '..%2fsecret.html', 'pages']) {
  test('app.open refuses ' + JSON.stringify(target), async ({ app }) => {
    await app.open();
    await app.open(target);
  });
}

test('context.goto refuses a file outside the directory', async ({ app, context }) => {
  await app.open();
  await context.goto('../secret.html');
});

test('a failure after the page left the directory', async ({ app, context, screen }) => {
  await app.open();
  await screen.getByRole('link', 'Notes').tap();
  await context.waitForURL(/secret\\.html$/);
  throw new Error('failed on the page outside');
});
`,
        'utf8',
      );

      const result = await run({
        cwd: projectDir,
        config: {
          tests: 'tests/**/*.e2e.ts',
          targets: [{ name: browser, engine: bidi({ browser }), app: { url: indexUrl } }],
        },
      });

      const byTitle = (title: string) => {
        const entry = result.report.run.results.find((each) => each.titlePath.at(-1) === title);
        if (entry === undefined) throw new Error(`missing test result for ${JSON.stringify(title)}`);
        return entry;
      };

      expect(result.report.run.targets).toHaveLength(1);
      expect(result.report.run.targets[0]).not.toHaveProperty('baseOrigin');

      const opened = byTitle('opens the file, pages beside it, and sibling frame locators');
      expect(opened.status, JSON.stringify(opened.attempts.at(-1)?.error)).toBe('passed');

      for (const target of ['../secret.html', '/etc/hosts', 'file:///etc/hosts', '..%2fsecret.html']) {
        const error = byTitle(`app.open refuses ${JSON.stringify(target)}`).attempts[0]!.error;
        expect(error, target).toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining("stays in the directory of the app's file") });
      }
      expect(byTitle('app.open refuses "pages"').attempts[0]!.error).toMatchObject({
        code: 'POLICY_DENIED',
        message: expect.stringContaining('opens a file, not a directory'),
      });

      const gotoRefused = byTitle('context.goto refuses a file outside the directory').attempts[0]!;
      expect(gotoRefused.error).toMatchObject({ code: 'POLICY_DENIED' });
      expect(gotoRefused.failure).toMatchObject({ url: expect.stringMatching(/index\.html$/), screen: expect.anything() });
      expect(gotoRefused.failure).not.toHaveProperty('screenshot');

      const leftDir = byTitle('a failure after the page left the directory').attempts[0]!;
      expect(leftDir.error?.message).toContain('failed on the page outside');
      expect(leftDir.failure).toEqual({ url: expect.stringMatching(/secret\.html$/) });

      // No automatic screenshot is retained for any test on a file: app.
      const screenshots = result.report.run.results
        .flatMap((each) => each.attempts.flatMap((attempt) => attempt.artifacts))
        .filter((artifact) => artifact.kind === 'screenshot');
      expect(screenshots).toEqual([]);

      // Nothing of the out-of-directory page leaked into persisted report or trace files.
      const leaked = contentsUnder(path.join(projectDir, '.e2e')).filter(([, content]) => content.includes(SECRET));
      expect(leaked.map(([file]) => file)).toEqual([]);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  }, 120_000);
});
