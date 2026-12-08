/**
 * The attach and `browser.webmcp` against a real Chromium: the pinned
 * Chrome for Testing build when it is installed (`e2e install`, or any
 * earlier bidi run), skipped where it is not, so the suite stays offline.
 * A local Chrome started with `--remote-debugging-port` stands in for a
 * hosted browser: the engine attaches to it over its http endpoint, the
 * link drops when the mapper is killed mid-attempt, and the next command
 * reconnects to the same browser and tab.
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { BrowserProvider, EngineAttemptContext, EngineFixtureContext, EngineInitInfo, OperationContext } from '@e2e-dev/core/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { installedExecutable } from '../../src/install/index.ts';
import { attachBrowser } from '../../src/launch/attach.ts';
import { resolveOptions } from '../../src/options.ts';
import { BidiSurface } from '../../src/surface.ts';
import { createWebMcp } from '../../src/webmcp.ts';

const executable = installedExecutable('chromium', true, process.env);
const signal = new AbortController().signal;

/** A page that registers two tools when the browser has WebMCP. */
const TOOLS_PAGE = `<!doctype html>
<title>tools</title>
<script>
  const context = document.modelContext ?? navigator.modelContext;
  context?.registerTool({
    name: 'add',
    description: 'Adds two numbers',
    inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] },
    annotations: { readOnlyHint: true },
    execute: async ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] }),
  });
  context?.registerTool({
    name: 'refuse',
    description: 'Always throws',
    inputSchema: { type: 'object' },
    execute: async () => { throw new Error('not today'); },
  });
</script>`;

/** Starts Chrome with a DevTools port on a fresh profile and resolves with its http endpoint. */
async function startChrome(): Promise<{ readonly child: ChildProcess; readonly http: string; readonly profile: string }> {
  const profile = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-remote-'));
  // No keychain: on macOS the default profile's cookie store waits on it, and a hosted Chrome has none.
  const child = spawn(executable!, ['--headless', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--use-mock-keychain', '--password-store=basic', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const ws = await new Promise<string>((resolve, reject) => {
    createInterface({ input: child.stderr! }).on('line', (line) => {
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(line);
      if (match?.[1] !== undefined) resolve(match[1]);
    });
    child.once('exit', (code) => reject(new Error(`chrome exited (${String(code)})`)));
  });
  return { child, http: `http://${new URL(ws).host}`, profile };
}

/** Kills the chromium-bidi mapper processes this test process started: the link to the browser drops. */
function killMappers(): number {
  const pids = execFileSync('pgrep', ['-P', String(process.pid), '-f', 'mapper-process'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
  for (const pid of pids) process.kill(Number(pid), 'SIGKILL');
  return pids.length;
}

describe.skipIf(executable === undefined || process.platform === 'win32')('a real Chromium attached over CDP', () => {
  let chrome: Awaited<ReturnType<typeof startChrome>>;
  let server: Server;
  let origin: string;

  beforeAll(async () => {
    chrome = await startChrome();
    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(TOOLS_PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    chrome?.child.kill('SIGKILL');
    await new Promise((resolve) => server?.close(resolve));
    if (chrome !== undefined) rmSync(chrome.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('reattaches to the same browser after the link drops mid-attempt, keeping the tab and the session state', async () => {
    let reconnects = 0;
    const browser = await attachBrowser({
      target: { endpoint: chrome.http },
      reconnect: async () => {
        reconnects += 1;
        return { endpoint: chrome.http };
      },
      source: 'a test',
      timeoutMs: 30_000,
      signal,
    });
    try {
      expect(browser.version).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
      const { connection } = browser;
      const loads: string[] = [];
      connection.on('browsingContext.load', (event) => loads.push(event.url));
      await connection.send('session.subscribe', { events: ['browsingContext.load'] });
      const { userContext } = await connection.send('browser.createUserContext', {});
      await connection.send('script.addPreloadScript', { functionDeclaration: '() => { globalThis.preloaded = "yes"; }', userContexts: [userContext] });
      const { context } = await connection.send('browsingContext.create', { type: 'tab', userContext });
      await connection.send('browsingContext.navigate', { context, url: `${origin}/first`, wait: 'complete' });

      expect(killMappers()).toBe(1);
      await expect.poll(() => connection.send('browsingContext.getTree', {}).then(() => 'answered', () => 'failed'), { timeout: 10_000 }).toBe('answered');
      expect(reconnects).toBe(1);
      expect(browser.running).toBe(true);

      const tree = await connection.send('browsingContext.getTree', {});
      expect(tree.contexts.map((each) => each.context)).toContain(context);
      // The preload script and the subscription came back with the new link.
      await connection.send('browsingContext.navigate', { context, url: `${origin}/second`, wait: 'complete' });
      const preloaded = await connection.send('script.evaluate', { expression: 'globalThis.preloaded', target: { context }, awaitPromise: false });
      expect(preloaded).toMatchObject({ type: 'success', result: { type: 'string', value: 'yes' } });
      await expect.poll(() => loads).toContain(`${origin}/second`);
      await connection.send('browser.removeUserContext', { userContext });
    } finally {
      await browser.close();
    }
    // Detaching leaves the browser running for whoever started it.
    expect(chrome.child.exitCode).toBeNull();
  });

  it('ends the browser for the engine when the link drops and nothing reconnects', async () => {
    const browser = await attachBrowser({ target: { endpoint: chrome.http }, source: 'connect.cdpEndpoint', timeoutMs: 30_000, signal });
    try {
      expect(killMappers()).toBe(1);
      await expect.poll(() => browser.running, { timeout: 10_000 }).toBe(false);
      expect(browser.lostReason).toMatch(/attached through connect\.cdpEndpoint/);
    } finally {
      await browser.close();
    }
  });

  it("runs an attempt-scoped lease in the browser's default user context and first tab, and leaves both there", async () => {
    const seed = await attachBrowser({ target: { endpoint: chrome.http }, source: 'a test', timeoutMs: 30_000, signal });
    let firstTab: string;
    try {
      const { contexts } = await seed.connection.send('browsingContext.getTree', { maxDepth: 0 });
      firstTab = contexts.find((each) => each.userContext === 'default')!.context;
      const cookie = { name: 'profile', value: { type: 'string', value: 'kept' }, domain: '127.0.0.1' } as const;
      await seed.connection.send('storage.setCookie', { cookie, partition: { type: 'storageKey', userContext: 'default' } });
    } finally {
      await seed.close();
    }
    const leased: BrowserProvider = { name: 'local', scope: 'attempt', acquire: () => Promise.resolve({ id: 'chrome', cdpEndpoint: chrome.http }), release: () => Promise.resolve() };
    const info = { runId: 'run', targetName: 'web', projectRoot: process.cwd(), app: {}, env: {}, headed: false, signal, log: () => undefined };
    const prepared = (await new BidiSurface(resolveOptions({ browser: leased })).prepare({ ...info, slots: 1 } as never)) as { env: Record<string, string> };
    const surface = new BidiSurface(resolveOptions({ browser: leased }));
    await surface.init({ ...info, env: prepared.env, workerSlot: 0 });
    const operation: OperationContext = { signal, timeoutMs: 10_000, runId: 'run', attemptId: 'a', origin: 'test' };
    await surface.startAttempt({ attemptId: 'a', artifactsDir: tmpdir(), resolveSecret: () => Promise.reject(new Error('no secrets here')), signal, appLog: () => undefined, navigation: () => undefined, environment: () => undefined });
    try {
      expect(surface.shownTab().context).toBe(firstTab);
      expect(surface.openTabs()).toHaveLength(1);
      await surface.open(`${origin}/page`, operation);
      expect(await surface.cookies(operation)).toContainEqual(expect.objectContaining({ name: 'profile', value: 'kept' }));
    } finally {
      await surface.dispose({ signal, timeoutMs: 5_000 });
    }
    const after = await attachBrowser({ target: { endpoint: chrome.http }, source: 'a test', timeoutMs: 30_000, signal });
    try {
      const { contexts } = await after.connection.send('browsingContext.getTree', { maxDepth: 0 });
      expect(contexts.map((each) => each.context)).toContain(firstTab);
      const { cookies } = await after.connection.send('storage.getCookies', { partition: { type: 'storageKey', userContext: 'default' } });
      expect(cookies.map((each) => each.name)).toContain('profile');
    } finally {
      await after.close();
    }
  });

  describe('browser.webmcp', () => {
    const attempt: EngineAttemptContext = {
      attemptId: 'a',
      artifactsDir: tmpdir(),
      resolveSecret: () => Promise.reject(new Error('no secrets here')),
      signal,
      appLog: () => undefined,
      navigation: () => undefined,
      environment: () => undefined,
    };
    const initInfo: EngineInitInfo = { runId: 'run', targetName: 'web', projectRoot: process.cwd(), app: {}, env: process.env, headed: false, workerSlot: 0, signal, log: () => undefined };
    const operation = (): OperationContext => ({ signal, timeoutMs: 10_000, runId: 'run', attemptId: 'a', origin: 'test' });
    const fixtureContext = { operation } as unknown as EngineFixtureContext;

    async function surfaceWith(webmcp: boolean): Promise<BidiSurface> {
      const surface = new BidiSurface(resolveOptions({ executablePath: executable!, webmcp }));
      await surface.init(initInfo);
      await surface.startAttempt(attempt);
      await surface.open(`${origin}/tools`, operation());
      return surface;
    }

    it('lists and calls the tools a page registers on a browser launched with webmcp', async () => {
      const surface = await surfaceWith(true);
      try {
        const webmcp = createWebMcp(surface, fixtureContext);
        const tools = await webmcp.tools();
        expect(tools.map((tool) => tool.name)).toEqual(['add', 'refuse']);
        expect(tools[0]).toMatchObject({ description: 'Adds two numbers', annotations: { readOnly: true } });
        await expect(webmcp.callTool('add', { a: 2, b: 3 })).resolves.toEqual({ content: [{ type: 'text', text: '5' }] });
        // Chromium hands a caller its own words for a tool that threw.
        await expect(webmcp.callTool('refuse')).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'browser.webmcp.callTool: the tool "refuse" failed: Tool execution failed.' });
        await expect(webmcp.callTool('missing')).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('Available tools: add, refuse.') });
      } finally {
        await surface.dispose({ signal, timeoutMs: 5_000 });
      }
    });

    it('says how to turn WebMCP on when the browser runs without it', async () => {
      const surface = await surfaceWith(false);
      try {
        await expect(createWebMcp(surface, fixtureContext).tools()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('bidi({ webmcp: true })') });
      } finally {
        await surface.dispose({ signal, timeoutMs: 5_000 });
      }
    });
  });
});
