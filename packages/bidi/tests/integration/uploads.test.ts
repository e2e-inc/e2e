/**
 * In-memory files on a real page, on the engine's pinned Chromium and
 * Firefox: the page-side halves of `setInputFiles` (`src/uploads.ts`), which
 * build `File`s in the page and set them on the input.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureBrowser } from '../../src/install/index.ts';
import { launchBrowser, type LaunchedBrowser } from '../../src/launch/launch.ts';
import { installPreloadScripts } from '../../src/page-lib.ts';
import { payloadsArgument, SET_PAYLOADS } from '../../src/uploads.ts';

/** A file input, and one that takes a directory; each records the events it gets. */
const PAGE = `<!doctype html><title>uploads</title>
<input type="file" id="files"><input type="file" id="folder" webkitdirectory>
<script>
  window.events = [];
  for (const input of document.querySelectorAll('input')) for (const type of ['input', 'change']) input.addEventListener(type, () => window.events.push(input.id + ':' + type));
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

const NOTE = { name: 'note.txt', mimeType: 'text/plain', buffer: new TextEncoder().encode('hello') };

describe.each(['chromium', 'firefox'] as const)('in-memory files on %s', (name) => {
  let browser: LaunchedBrowser;
  let context: string;

  beforeAll(async () => {
    const signal = AbortSignal.timeout(300_000);
    const executable = await ensureBrowser(name, false, { env: process.env, log: (line) => console.log(line), signal });
    browser = await launchBrowser({ browser: name, executable, headed: false, args: [], env: process.env, timeoutMs: 60_000, signal });
    const { userContext } = await browser.connection.send('browser.createUserContext', {});
    await installPreloadScripts(browser.connection, userContext);
    ({ context } = await browser.connection.send('browsingContext.create', { type: 'tab', userContext }));
  }, 300_000);

  afterAll(async () => {
    await browser?.close();
  });

  /** Loads the page afresh, then runs `script` in it. */
  async function load(script = ''): Promise<void> {
    await browser.connection.send('browsingContext.navigate', { context, url: `${origin}/`, wait: 'complete' });
    if (script !== '') await evaluate(`(${script}, null)`);
  }

  /** The value of `expression` in the page, as JSON. */
  async function evaluate(expression: string): Promise<unknown> {
    const answer = await browser.connection.send('script.evaluate', { expression: `JSON.stringify(${expression})`, target: { context }, awaitPromise: true, resultOwnership: 'none' });
    if (answer.type !== 'success' || answer.result.type !== 'string') throw new Error(`the page did not answer: ${JSON.stringify(answer)}`);
    return JSON.parse(answer.result.value) as unknown;
  }

  /** Runs `SET_PAYLOADS` on the input with `id`: its refusal, or undefined once it set the files. */
  async function setPayloads(id: string): Promise<string | undefined> {
    const found = await browser.connection.send('script.evaluate', { expression: `document.getElementById(${JSON.stringify(id)})`, target: { context }, awaitPromise: false, resultOwnership: 'none' });
    if (found.type !== 'success' || found.result.type !== 'node') throw new Error(`no input ${id}`);
    const element = { sharedId: found.result.sharedId! };
    const answer = await browser.connection.send('script.callFunction', { functionDeclaration: SET_PAYLOADS, target: { context }, arguments: [element, payloadsArgument([NOTE])], awaitPromise: false, resultOwnership: 'none' });
    if (answer.type === 'exception') throw new Error(answer.exceptionDetails.text);
    return answer.result.type === 'string' ? answer.result.value : undefined;
  }

  it('sets in-memory files on a file input and fires input and change', async () => {
    await load();
    expect(await setPayloads('files')).toBeUndefined();
    expect(await evaluate(`[...document.getElementById('files').files].map((file) => file.name + ' ' + file.type + ' ' + file.size)`)).toEqual(['note.txt text/plain 5']);
    expect(await evaluate('window.events')).toEqual(['files:input', 'files:change']);
  });

  it('sets in-memory files on a page that replaced the built-ins the setter uses', async () => {
    await load(`['Event', 'DataTransfer', 'File', 'Uint8Array', 'atob', 'HTMLInputElement'].forEach((name) => { window[name] = 1; })`);
    expect(await setPayloads('files')).toBeUndefined();
    expect(await evaluate(`[...document.getElementById('files').files].map((file) => file.name + ' ' + file.type + ' ' + file.size)`)).toEqual(['note.txt text/plain 5']);
    expect(await evaluate('window.events')).toEqual(['files:input', 'files:change']);
    expect(await setPayloads('folder')).toBe('[webkitdirectory] input requires passing a path to a directory');
  });

  it('refuses in-memory files to a webkitdirectory input, which takes a directory', async () => {
    await load();
    expect(await setPayloads('folder')).toBe('[webkitdirectory] input requires passing a path to a directory');
    expect(await evaluate(`document.getElementById('folder').files.length`)).toBe(0);
    expect(await evaluate('window.events')).toEqual([]);
  });
});
