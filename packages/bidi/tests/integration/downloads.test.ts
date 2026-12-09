/**
 * Downloads a navigation meets, on each pinned browser: a URL that answers
 * with an attachment turns the navigation into a download, which fails it as
 * Playwright's does, while a page that starts a download of its own as it
 * loads still loads. The browsers tell the two apart differently, which a
 * fake connection cannot answer for.
 */

import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EngineAttemptContext, OperationContext } from '@e2e-dev/core/engine';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserDownload } from '../../src/downloads.ts';
import { resolveOptions } from '../../src/options.ts';
import { BidiSurface } from '../../src/surface.ts';

let server: Server;
let origin: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://x').pathname;
    if (path === '/report.csv') {
      response.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="report.csv"' });
      response.end('a,b\n');
    } else if (path === '/slow.png') {
      // Holds the page's load back, so the download below starts before it.
      setTimeout(() => {
        response.writeHead(404);
        response.end();
      }, 500);
    } else if (path === '/to-report') {
      response.writeHead(302, { location: '/report.csv' });
      response.end();
    } else if (path === '/hang-up') {
      // Fails the connection after the page below started its download, as a server that went away does.
      setTimeout(() => request.socket.destroy(), 800);
      return;
    } else if (path === '/exporter') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><title>Exporter</title><a id="file" href="/report.csv" download>report</a><script>setTimeout(() => document.getElementById("file").click(), 300)</script>');
    } else if (path === '/export') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><title>Export</title><p>Export complete</p><a id="file" href="/report.csv" download>report</a><script>document.getElementById("file").click()</script><img src="/slow.png">');
    } else {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><title>home</title><p>home</p>');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
});

const signal = new AbortController().signal;
const operation = (): OperationContext => ({ signal, timeoutMs: 15_000, runId: 'run', attemptId: 'a', origin: 'test' });
const attempt: EngineAttemptContext = {
  attemptId: 'a',
  artifactsDir: process.cwd(),
  resolveSecret: () => Promise.reject(new Error('no secrets here')),
  signal,
  appLog: () => undefined,
  navigation: () => undefined,
  environment: () => undefined,
};

/** Runs `expression` in the shown tab's page and answers its value as JSON text. */
async function inPage(surface: BidiSurface, expression: string): Promise<unknown> {
  const answer = await surface.liveConnection().send('script.evaluate', { expression: `JSON.stringify(${expression})`, target: { context: surface.shownTab().context }, awaitPromise: false, resultOwnership: 'none' });
  if (answer.type !== 'success' || answer.result.type !== 'string') throw new Error(`the page call failed: ${JSON.stringify(answer)}`);
  return JSON.parse(answer.result.value) as unknown;
}

describe.each(['chromium', 'firefox'] as const)('%s', (browser) => {
  const surfaces: BidiSurface[] = [];

  /** A surface on `browser` for the app at the server's origin, in a running attempt. */
  async function started(): Promise<BidiSurface> {
    const surface = new BidiSurface(resolveOptions({ browser }));
    surfaces.push(surface);
    await surface.init({ runId: 'run', targetName: browser, projectRoot: process.cwd(), app: { origin }, env: process.env, headed: false, workerSlot: 0, signal, log: () => undefined });
    await surface.startAttempt(attempt);
    return surface;
  }

  afterEach(async () => {
    for (const surface of surfaces.splice(0)) await surface.dispose({ signal, timeoutMs: 5_000 });
  }, 60_000);

  it('fails a navigation to a URL that answers with an attachment, as Playwright does', async () => {
    const surface = await started();
    await surface.open(`${origin}/`, operation());
    await expect(surface.open(`${origin}/report.csv`, operation())).rejects.toThrow(`navigation to ${origin}/report.csv failed: Download is starting`);
    await expect(surface.navigate(`${origin}/report.csv`, 'complete', operation(), 'browser.goto')).rejects.toThrow('Download is starting');
    await expect(surface.navigate(`${origin}/to-report#top`, 'complete', operation(), 'browser.goto')).rejects.toThrow('Download is starting');
  });

  it('fails a navigation whose connection fails as unreachable, though the page it leaves starts a download meanwhile', async () => {
    const surface = await started();
    for (const navigate of [() => surface.open(`${origin}/hang-up`, operation()), () => surface.navigate(`${origin}/hang-up?again`, 'complete', operation(), 'browser.goto')]) {
      await surface.open(`${origin}/exporter`, operation());
      const downloads: BrowserDownload[] = [];
      const stop = surface.downloads.watch((download) => downloads.push(download));
      try {
        const failure = await navigate().then(() => undefined, (cause: unknown) => cause);
        expect(downloads.map((download) => download.suggestedFilename)).toEqual([expect.stringMatching(/^report(\(1\))?\.csv$/)]);
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).not.toContain('Download is starting');
      } finally {
        stop();
      }
    }
  });

  it('loads a page that starts a download of its own while it loads, and reports the download', async () => {
    const surface = await started();
    await surface.open(`${origin}/`, operation());
    for (const navigate of [
      () => surface.open(`${origin}/export`, operation()),
      () => surface.navigate(`${origin}/export?again`, 'complete', operation(), 'browser.goto'),
    ]) {
      const downloads: BrowserDownload[] = [];
      const stop = surface.downloads.watch((download) => downloads.push(download));
      try {
        await navigate();
        expect(await inPage(surface, 'document.body.innerText')).toContain('Export complete');
        // Firefox names a second file of the same name `report(1).csv`.
        expect(downloads.map((download) => download.suggestedFilename)).toEqual([expect.stringMatching(/^report(\(1\))?\.csv$/)]);
        expect(await readFile(await downloads[0]!.finished, 'utf8')).toBe('a,b\n');
      } finally {
        stop();
      }
    }
  });
});
