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
import type { EngineCall } from '@e2e-dev/core/engine';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserDownload } from '../../src/downloads.ts';
import { resolveOptions } from '../../src/options.ts';
import type { BidiSurface } from '../../src/surface.ts';
import { BidiWorker } from '../../src/worker.ts';

let server: Server;
let origin: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://x').pathname;
    if (pathname === '/report.csv') {
      response.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="report.csv"' });
      response.end('a,b\n');
    } else if (pathname === '/slow.png') {
      // Holds the page's load back, so the download below starts before it.
      setTimeout(() => {
        response.writeHead(404);
        response.end();
      }, 500);
    } else if (pathname === '/to-report') {
      response.writeHead(302, { location: '/report.csv' });
      response.end();
    } else if (pathname === '/hang-up') {
      // Fails the connection after the page below started its download, as a server that went away does.
      setTimeout(() => request.socket.destroy(), 800);
      return;
    } else if (pathname === '/exporter') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><title>Exporter</title><a id="file" href="/report.csv" download>report</a><script>setTimeout(() => document.getElementById("file").click(), 300)</script>');
    } else if (pathname === '/export') {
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
const call = (): EngineCall => ({ signal, timeoutMs: 15_000, origin: 'test' });

/** Runs `expression` in the shown tab's page and answers its value as JSON text. */
async function inPage(worker: BidiWorker, surface: BidiSurface, expression: string): Promise<unknown> {
  const answer = await worker.connection().send('script.evaluate', {
    expression: `JSON.stringify(${expression})`,
    target: { context: surface.shownTab()!.context },
    awaitPromise: false,
    resultOwnership: 'none',
  });
  if (answer.type !== 'success' || answer.result.type !== 'string') throw new Error(`the page call failed: ${JSON.stringify(answer)}`);
  return JSON.parse(answer.result.value) as unknown;
}

describe.each(['chromium', 'firefox'] as const)('%s', (browser) => {
  const workers: BidiWorker[] = [];

  /** A worker and open handle on `browser` for the app at the server's origin. */
  async function started(): Promise<{ worker: BidiWorker; surface: BidiSurface }> {
    const worker = await BidiWorker.start(resolveOptions({ browser }), {
      projectRoot: process.cwd(),
      app: { declared: { url: origin }, origin },
      headed: false,
      signal,
      onEvent: () => undefined,
    });
    workers.push(worker);
    const surface = await worker.openSurface({ signal, onEvent: () => undefined });
    return { worker, surface };
  }

  afterEach(async () => {
    for (const worker of workers.splice(0)) await worker.dispose({ signal });
  }, 60_000);

  it('fails a navigation to a URL that answers with an attachment, as Playwright does', async () => {
    const { surface } = await started();
    await surface.navigate(`${origin}/`, 'complete', call(), 'navigation');
    await expect(surface.navigate(`${origin}/report.csv`, 'complete', call(), 'navigation')).rejects.toThrow(`navigation to ${origin}/report.csv failed: Download is starting`);
    await expect(surface.navigate(`${origin}/report.csv`, 'complete', call(), 'context.goto')).rejects.toThrow('Download is starting');
    await expect(surface.navigate(`${origin}/to-report#top`, 'complete', call(), 'context.goto')).rejects.toThrow('Download is starting');
  });

  it('fails a navigation whose connection fails as unreachable, though the page it leaves starts a download meanwhile', async () => {
    const { surface } = await started();
    for (const navigate of [
      () => surface.navigate(`${origin}/hang-up`, 'complete', call(), 'navigation'),
      () => surface.navigate(`${origin}/hang-up?again`, 'complete', call(), 'context.goto'),
    ]) {
      await surface.navigate(`${origin}/exporter`, 'complete', call(), 'navigation');
      const downloads: BrowserDownload[] = [];
      const stop = surface.downloads.watch((download) => downloads.push(download));
      try {
        const failure = await navigate().then(
          () => undefined,
          (cause: unknown) => cause,
        );
        expect(downloads.map((download) => download.suggestedFilename)).toEqual([expect.stringMatching(/^report(\(1\))?\.csv$/)]);
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).not.toContain('Download is starting');
      } finally {
        stop();
      }
    }
  });

  it('loads a page that starts a download of its own while it loads, and reports the download', async () => {
    const { worker, surface } = await started();
    await surface.navigate(`${origin}/`, 'complete', call(), 'navigation');
    for (const navigate of [
      () => surface.navigate(`${origin}/export`, 'complete', call(), 'navigation'),
      () => surface.navigate(`${origin}/export?again`, 'complete', call(), 'context.goto'),
    ]) {
      const downloads: BrowserDownload[] = [];
      const stop = surface.downloads.watch((download) => downloads.push(download));
      try {
        await navigate();
        expect(await inPage(worker, surface, 'document.body.innerText')).toContain('Export complete');
        // Firefox names a second file of the same name `report(1).csv`.
        expect(downloads.map((download) => download.suggestedFilename)).toEqual([expect.stringMatching(/^report(\(1\))?\.csv$/)]);
        expect(await readFile(await downloads[0]!.finished, 'utf8')).toBe('a,b\n');
      } finally {
        stop();
      }
    }
  });
});
