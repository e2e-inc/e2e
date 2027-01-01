import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { launch } from '@e2e-dev/core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { web } from '../../src/engine.ts';
import { decodePng } from '../helpers/png.ts';

let server: Server;
let port: number;

beforeAll(async () => {
  server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    if (request.url === '/frame') {
      response.end('<!doctype html><body style="margin: 0; background: #008080">');
      return;
    }
    response.end(`<!doctype html><body style="margin: 0">
      <div style="height: 1500px"></div>
      <iframe style="display: block; width: 300px; height: 200px; border: 0"></iframe>
      <div style="height: 1500px">End of the page</div>
      <script>document.querySelector('iframe').src = 'http://localhost:${port}/frame';</script>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

it('captures a frame that navigated cross-origin as soon as it scrolls back into view', async () => {
  await using client = await launch(web({ browser: 'chromium', app: { url: `http://127.0.0.1:${port}` } }));
  const { screen } = client;
  await screen.navigate('/', { waitUntil: 'load' });
  const centers: string[] = [];
  for (let shot = 0; shot < 3; shot += 1) {
    await screen.evaluate(() => new Promise<null>((resolve) => {
      scrollTo(0, 3000);
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(null)));
    }));
    const box = await screen.evaluate(() => {
      const frame = document.querySelector('iframe')!;
      frame.scrollIntoView({ block: 'center' });
      const { x, y, width, height } = frame.getBoundingClientRect();
      return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
    });
    const image = decodePng(await readFile(await screen.screenshot()));
    centers.push(image.pixelAt(box.x, box.y).join());
  }
  expect(centers).toEqual(Array(3).fill('0,128,128,255'));
}, 60_000);
