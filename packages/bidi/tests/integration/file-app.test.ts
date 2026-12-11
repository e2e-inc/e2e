/**
 * Local `file:` apps in real browsers: strict file origin isolation on Firefox
 * prevents a page in the app directory from reading parent or unrelated local
 * files through `fetch` or cross-directory `iframe.contentDocument`.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EngineCall } from '@e2e-dev/core/engine';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { resolveOptions } from '../../src/options.ts';
import type { BidiSurface } from '../../src/surface.ts';
import { BidiWorker } from '../../src/worker.ts';

const SECRET = 'OUTSIDE-APP-DIR-SECRET';
const signal = new AbortController().signal;
const call = (): EngineCall => ({ signal, timeoutMs: 15_000, origin: 'test' });

let root: string;
let appDir: string;
let indexUrl: string;
let secretTxtUrl: string;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-file-app-'));
  appDir = path.join(root, 'site');
  mkdirSync(appDir, { recursive: true });
  writeFileSync(path.join(root, 'secret.txt'), SECRET, 'utf8');
  writeFileSync(path.join(root, 'secret.html'), `<!doctype html><title>Secret</title><h1>${SECRET}</h1>`, 'utf8');
  writeFileSync(
    path.join(appDir, 'index.html'),
    '<!doctype html><title>Home</title><h1>Home</h1><iframe id="outside" src="../secret.html"></iframe>',
    'utf8',
  );
  indexUrl = pathToFileURL(path.join(appDir, 'index.html')).href;
  secretTxtUrl = pathToFileURL(path.join(root, 'secret.txt')).href;
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

describe('file: app strict origin isolation on Firefox', () => {
  const workers: BidiWorker[] = [];

  afterEach(async () => {
    for (const worker of workers.splice(0)) await worker.dispose({ signal });
  }, 60_000);

  it('blocks a file: page from fetching or reading a parent-directory file through an iframe', async () => {
    const worker = await BidiWorker.start(resolveOptions({ browser: 'firefox' }), {
      app: { baseUrl: indexUrl },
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
});
