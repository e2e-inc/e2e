/** `context.webmcp` and `bidi({ webmcp: true })`: launch flags, tool listing, tool calls, and error handling. */

import type { EngineCall, EngineStepFactory, JsonValue } from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bidi } from '../../src/index.ts';
import { launchBrowser } from '../../src/launch/launch.ts';
import { createWebMcp, webmcpLaunch } from '../../src/webmcp.ts';
import { cleanup, fakeBrowser, operation, signal, started } from './support/fake-browser.ts';

vi.mock('../../src/launch/launch.ts', () => ({ launchBrowser: vi.fn() }));

afterEach(() => {
  vi.mocked(launchBrowser).mockReset();
});

const directStep: EngineStepFactory = ((_meta: unknown, fn: (call: ReturnType<typeof operation>, ...args: unknown[]) => Promise<unknown>) =>
  (...args: unknown[]) => fn(operation(), ...args)) as EngineStepFactory;

describe('webmcpLaunch', () => {
  it('enables WebMCP on Chromium while keeping CDPScreenshotNewSurface, and sets Firefox preferences', () => {
    expect(webmcpLaunch('chromium')).toEqual({ args: ['--enable-features=CDPScreenshotNewSurface,WebMCP'], firefoxPrefs: {} });
    expect(webmcpLaunch('firefox')).toEqual({
      args: [],
      firefoxPrefs: { 'dom.modelcontext.enabled': true, 'dom.modelcontext.testing.enabled': true },
    });
  });

  it('passes WebMCP launch args/prefs through BidiWorker.start when bidi({ webmcp: true }) is set', async () => {
    for (const browser of ['chromium', 'firefox'] as const) {
      const fake = fakeBrowser(browser);
      vi.mocked(launchBrowser).mockResolvedValueOnce(fake.browser);
      const engine = bidi({ browser, executablePath: '/opt/browser', webmcp: true, args: ['--extra'] });
      const worker = await engine.start!({ projectRoot: process.cwd(), app: { declared: {} }, headed: false, signal, onEvent: () => undefined });
      const call = vi.mocked(launchBrowser).mock.calls.at(-1)![0];
      if (browser === 'chromium') {
        expect(call.args).toEqual(['--extra', '--enable-features=CDPScreenshotNewSurface,WebMCP']);
        expect(call.firefoxPrefs).toBeUndefined();
      } else {
        expect(call.args).toEqual(['--extra']);
        expect(call.firefoxPrefs).toEqual({ 'dom.modelcontext.enabled': true, 'dom.modelcontext.testing.enabled': true });
      }
      await worker.dispose(cleanup);
    }
  });

  it('merges WebMCP into a user-supplied --enable-features switch on Chromium', async () => {
    const fake = fakeBrowser('chromium');
    vi.mocked(launchBrowser).mockResolvedValueOnce(fake.browser);
    const engine = bidi({ browser: 'chromium', executablePath: '/opt/browser', webmcp: true, args: ['--enable-features=CustomFeature'] });
    const worker = await engine.start!({ projectRoot: process.cwd(), app: { declared: {} }, headed: false, signal, onEvent: () => undefined });
    const call = vi.mocked(launchBrowser).mock.calls.at(-1)![0];
    expect(call.args).toEqual(['--enable-features=CustomFeature,CDPScreenshotNewSurface,WebMCP']);
    await worker.dispose(cleanup);
  });
});

describe('context.webmcp', () => {
  function answerScript(fake: ReturnType<typeof fakeBrowser>, respond: (callArg: { name: string; input: unknown } | null) => unknown): void {
    fake.answers.set('script.callFunction', (params) => {
      const args = params.arguments as { type: string; value: string }[];
      const parsed = JSON.parse(args[0]!.value) as { name: string; input: unknown } | null;
      return { result: { type: 'success', result: { type: 'string', value: JSON.stringify(respond(parsed)) } } };
    });
  }

  it('lists tools and calls one, decoding JSON text or returning plain text / null', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const webmcp = createWebMcp(surface, directStep);
    const tools = [{ name: 'add', description: 'Adds numbers' }, { name: 'empty', description: 'Returns nothing' }, { name: 'plain', description: 'Returns text' }];
    answerScript(fake, (call) => {
      if (call === null) return { state: 'ready', tools };
      if (call.name === 'add') return { state: 'ready', tools, outcome: { text: JSON.stringify({ sum: 42, input: call.input }) } };
      if (call.name === 'empty') return { state: 'ready', tools, outcome: { text: 'undefined' } };
      return { state: 'ready', tools, outcome: { text: 'hello' } };
    });

    await expect(webmcp.tools()).resolves.toEqual(tools);
    expect(fake.calls('script.callFunction').at(-1)?.params.userActivation).toBeUndefined();
    await expect(webmcp.callTool('add', { a: 2, b: 40 })).resolves.toEqual({ sum: 42, input: { a: 2, b: 40 } });
    const calls = fake.calls('script.callFunction');
    expect(calls.at(-2)?.params.userActivation).toBeUndefined();
    expect(calls.at(-1)?.params.userActivation).toBe(true);
    await expect(webmcp.callTool('empty')).resolves.toBeNull();
    await expect(webmcp.callTool('plain', null)).resolves.toBe('hello');
    await surface.dispose(cleanup);
  });

  it('reports UNSUPPORTED_CAPABILITY when WebMCP is absent or the context is insecure', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const webmcp = createWebMcp(surface, directStep);

    answerScript(fake, () => ({ state: 'absent' }));
    await expect(webmcp.tools()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('bidi({ webmcp: true })') });

    answerScript(fake, () => ({ state: 'insecure' }));
    await expect(webmcp.tools()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('secure context') });
    await surface.dispose(cleanup);
  });

  it('validates callTool arguments and translates missing, thrown, and unserializable tool outcomes', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const webmcp = createWebMcp(surface, directStep);

    await expect(webmcp.callTool('')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(webmcp.callTool('add', [1, 2] as unknown as Record<string, JsonValue>)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    const tools = [{ name: 'boom', description: '' }, { name: 'cycle', description: '' }];
    answerScript(fake, (call) => {
      if (call === null) return { state: 'ready', tools };
      if (call.name === 'boom') return { state: 'ready', tools, outcome: { threw: 'bad input' } };
      return { state: 'ready', tools, outcome: { unserializable: 'circular structure' } };
    });

    await expect(webmcp.callTool('missing')).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('Available tools: boom, cycle') });
    await expect(webmcp.callTool('boom')).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('bad input') });
    await expect(webmcp.callTool('cycle')).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('circular structure') });
    await surface.dispose(cleanup);
  });

  it('reports ACTION_MAY_HAVE_COMMITTED when the page navigates during a tool call', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const webmcp = createWebMcp(surface, directStep);
    const tools = [{ name: 'go', description: 'Navigates' }];
    fake.answers.set('script.callFunction', (params) => {
      const args = params.arguments as { type: string; value: string }[];
      const parsed = JSON.parse(args[0]!.value) as { name: string } | null;
      if (parsed === null) return { result: { type: 'success', result: { type: 'string', value: JSON.stringify({ state: 'ready', tools }) } } };
      return { error: 'no such node' };
    });
    fake.answers.set('script.evaluate', () => ({ result: { type: 'success', result: { type: 'string', value: 'complete' } } }));

    await expect(webmcp.callTool('go')).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await surface.dispose(cleanup);
  });

  it('releases tab.navigating() when a hanging tool call times out', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const shortStep: EngineStepFactory = ((_meta: unknown, fn: (call: EngineCall, ...args: unknown[]) => Promise<unknown>) =>
      (...args: unknown[]) => fn(operation(50), ...args)) as EngineStepFactory;
    const webmcp = createWebMcp(surface, shortStep);
    const tools = [{ name: 'hang', description: 'Never resolves' }];
    fake.answers.set('script.callFunction', (params) => {
      const args = params.arguments as { type: string; value: string }[];
      const parsed = JSON.parse(args[0]!.value) as { name: string } | null;
      if (parsed === null) return { result: { type: 'success', result: { type: 'string', value: JSON.stringify({ state: 'ready', tools }) } } };
      return new Promise(() => undefined);
    });

    await expect(webmcp.callTool('hang')).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(surface.shownTab()!.loaded('nav-after', 'http://localhost/after')).toBe(true);
    await surface.dispose(cleanup);
  });
});
