/**
 * `context.webmcp` and `surfaceOf` in a real Chromium browser: verifies tool
 * registration, read-only listing without flipping user activation, tool
 * execution, timeout release of `tab.navigating()`, and live `surfaceOf` calls.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EngineCall, EngineEvent, EngineStepFactory } from '@e2e-dev/core/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bidi, surfaceOf } from '../../src/index.ts';

const TOOLS_PAGE = `<!doctype html>
<title>webmcp</title>
<script>
  const mc = document.modelContext ?? navigator.modelContext;
  mc?.registerTool({
    name: 'add',
    description: 'Adds two numbers',
    inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] },
    execute: async ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] }),
  });
  mc?.registerTool({
    name: 'refuse',
    description: 'Always throws',
    inputSchema: { type: 'object' },
    execute: async () => { throw new Error('not today'); },
  });
  mc?.registerTool({
    name: 'hang',
    description: 'Never resolves',
    inputSchema: { type: 'object' },
    execute: () => new Promise(() => {}),
  });
</script>`;

const AFTER_PAGE = `<!doctype html><title>after</title><p>arrived</p>`;

function makeCall(timeoutMs = 15_000): EngineCall {
  return { timeoutMs, signal: AbortSignal.timeout(timeoutMs), origin: 'test' };
}

function stepFactory(timeoutMs = 15_000): EngineStepFactory {
  return ((_meta: unknown, fn: (call: EngineCall, ...args: unknown[]) => Promise<unknown>) =>
    (...args: unknown[]) =>
      fn(makeCall(timeoutMs), ...args)) as EngineStepFactory;
}

describe('bidi({ webmcp: true }) integration', () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(req.url === '/after' ? AFTER_PAGE : TOOLS_PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    // `localhost` is a secure context in Chromium, which WebMCP requires.
    baseUrl = `http://localhost:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('registers, lists without user activation, calls tools, and releases navigation tracking after timeout', async () => {
    const engine = bidi({ webmcp: true });
    const app = { declared: { url: baseUrl } };
    const signal = new AbortController().signal;
    await engine.prepare!({ projectRoot: process.cwd(), app, headed: false, signal, runId: 'webmcp-test', targetName: 'web', maxWorkers: 1, onEvent: () => undefined });
    const worker = await engine.start!({ projectRoot: process.cwd(), app, headed: false, signal, onEvent: () => undefined });
    const events: EngineEvent[] = [];
    const handle = await worker.open({
      signal,
      onEvent: (event) => {
        events.push(event);
      },
    });
    try {
      const ctx = handle.extend!(stepFactory(), { create: () => Promise.reject(new Error('unused')) }).context!;
      await handle.navigate!({ url: `${baseUrl}/` }, makeCall());

      // Listing tools must not flip navigator.userActivation.hasBeenActive.
      // Read via BiDi script.evaluate without userActivation so the check itself does not activate the page.
      const listed = await ctx.webmcp.tools();
      expect(listed.map((tool) => tool.name)).toEqual(expect.arrayContaining(['add', 'refuse', 'hang']));
      const live = surfaceOf(engine)!;
      const activeCheck = await live.send('script.evaluate', {
        expression: 'navigator.userActivation.hasBeenActive',
        target: { context: live.context() },
        awaitPromise: false,
      });
      expect(activeCheck.type === 'success' && activeCheck.result.type === 'boolean' && activeCheck.result.value).toBe(false);

      // Calling a tool executes it and decodes its JSON result.
      await expect(ctx.webmcp.callTool('add', { a: 2, b: 40 })).resolves.toEqual({ content: [{ type: 'text', text: '42' }] });
      await expect(ctx.webmcp.callTool('refuse')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await expect(ctx.webmcp.callTool('missing')).rejects.toMatchObject({ code: 'ACTION_FAILED' });

      // A hanging tool times out with ACTION_MAY_HAVE_COMMITTED and releases tab.navigating().
      const shortCtx = handle.extend!(stepFactory(300), { create: () => Promise.reject(new Error('unused')) }).context!;
      await expect(shortCtx.webmcp.callTool('hang')).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });

      // Subsequent app-initiated navigation must still emit a navigation event.
      const beforeNav = events.filter((event) => event.type === 'navigation').length;
      await ctx.evaluate(() => {
        location.href = '/after';
        return null;
      });
      await expect
        .poll(() => events.filter((event) => event.type === 'navigation').length, { timeout: 5_000 })
        .toBeGreaterThan(beforeNav);

      // Live surfaceOf(engine) works while open, and rejects asynchronously once closed.
      const tree = await live.send('browsingContext.getTree', { root: live.context() });
      expect(tree.contexts.length).toBeGreaterThan(0);

      await handle.dispose({ signal });
      await expect(live.send('browsingContext.getTree', {})).rejects.toMatchObject({ code: 'INVALID_STATE' });
    } finally {
      await handle.dispose({ signal }).catch(() => undefined);
      await worker.dispose({ signal }).catch(() => undefined);
    }
  });
});
