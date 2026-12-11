/**
 * Keys on a real page, on the engine's pinned Chromium and Firefox: what a
 * page's key events report, which a fake connection cannot show.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureBrowser } from '../../src/install/index.ts';
import { Keyboard } from '../../src/input.ts';
import { launchBrowser, type LaunchedBrowser } from '../../src/launch/launch.ts';

/** A page that records each key event's type, key, and code. */
const PAGE = `<!doctype html><title>keys</title><input id="field" autofocus>
<script>
  window.keys = [];
  for (const type of ['keydown', 'keyup']) addEventListener(type, (event) => window.keys.push(type + ' ' + event.key + ' ' + event.code), true);
</script>`;

let server: Server;
let origin: string;

beforeAll(async () => {
  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
});

describe.each(['chromium', 'firefox'] as const)('keyboard on %s', (name) => {
  let browser: LaunchedBrowser;
  let context: string;

  beforeAll(async () => {
    const signal = AbortSignal.timeout(300_000);
    const executable = await ensureBrowser(name, false, { env: process.env, log: (line) => console.log(line), signal });
    browser = await launchBrowser({ browser: name, executable, headed: false, args: [], env: process.env, timeoutMs: 60_000, signal });
    const { userContext } = await browser.connection.send('browser.createUserContext', {});
    ({ context } = await browser.connection.send('browsingContext.create', { type: 'tab', userContext }));
    await browser.connection.send('browsingContext.navigate', { context, url: `${origin}/`, wait: 'complete' });
  }, 300_000);

  afterAll(async () => {
    await browser?.close();
  });

  /** The key events the page recorded, without the modifiers'. */
  async function recorded(): Promise<string[]> {
    const answer = await browser.connection.send('script.evaluate', { expression: 'JSON.stringify(window.keys)', target: { context }, awaitPromise: false });
    const value = answer.type === 'success' && answer.result.type === 'string' ? answer.result.value : '[]';
    // oxlint-disable-next-line e2e/no-unchecked-json -- the test page's own JSON
    return (JSON.parse(String(value)) as string[]).filter((event) => !/ (Control|Shift|Alt|Meta)(Left|Right)?$/.test(event));
  }

  it('gives a code key held under Control the character it types as its key, as @e2e-dev/web does', async () => {
    const keys = new Keyboard(browser.connection, () => context);
    await keys.down('Control');
    await keys.down('KeyA');
    await keys.up('KeyA');
    await keys.up('Control');
    expect(await recorded()).toEqual(['keydown a KeyA', 'keyup a KeyA']);
  });
});
