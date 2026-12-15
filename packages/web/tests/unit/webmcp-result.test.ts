import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineCall } from '@e2e-dev/core/engine';
import type { PlaywrightSurface } from '../../src/surface.ts';
import { createWebMcp, type WebMcp } from '../../src/webmcp.ts';
import { testStep, type RecordedStep } from '../helpers/harness.ts';

const cycle: { self?: unknown } = {};
cycle.self = cycle;

/** What each tool's `execute` resolves with. */
const RESULTS: Readonly<Record<string, unknown>> = {
  object: { ok: true, detail: undefined, none: null, list: [1, undefined] },
  date: new Date(0),
  inside: { at: new Date(0), ratio: Number.NaN },
  number: 42,
  bigint: 1n,
  nan: Number.NaN,
  text: 'done',
  jsonText: '42',
  nothing: undefined,
  function: () => 1,
  bigintInside: { total: 1n },
  cycle,
};

const listed = Object.keys(RESULTS).map((name) => ({ name, description: name }));

/** Firefox's `modelContext`: a call resolves with the value the tool resolved with. */
const valueContext = {
  getTools: async () => listed,
  invokeTool: async (name: string) => RESULTS[name],
};

/** Chromium's `modelContext`: a call resolves with text, and rejects with a fixed message when the result has no JSON. */
const textContext = {
  getTools: async () => listed,
  executeTool: async (tool: { readonly name: string }) => {
    const value = RESULTS[tool.name];
    if (typeof value !== 'object' || value === null) return typeof value === 'function' ? 'undefined' : String(value);
    try {
      return JSON.stringify(value);
    } catch {
      throw new Error('Tool execution failed.');
    }
  },
};

/** `screen.webMcp` over a page that is this process, with `modelContext` as its WebMCP. */
function webmcpOver(modelContext: object, options: { readonly steps?: RecordedStep[]; readonly screenId?: string; readonly seen?: (string | undefined)[] } = {}): WebMcp {
  vi.stubGlobal('document', { modelContext });
  vi.stubGlobal('navigator', {});
  vi.stubGlobal('isSecureContext', true);
  const page = {
    evaluate: (ask: (call: unknown) => unknown, call: unknown) => ask(call),
    // The page never navigates, so the watch for a replaced document sees nothing.
    on: () => page,
    off: () => page,
  };
  const surface = {
    onTab: (operation: EngineCall, work: (tab: { readonly page: unknown }) => unknown) => {
      options.seen?.push(operation.screenId);
      return work({ page });
    },
    guard: (operation: EngineCall, _label: string, run: (operation: EngineCall) => unknown) => run(operation),
  } as unknown as PlaywrightSurface;
  return createWebMcp(surface, testStep(options.steps ?? [], { action: 1_000 }, options.screenId));
}

describe.each([
  { browser: 'a browser that answers with the value', modelContext: valueContext },
  { browser: 'a browser that answers with text', modelContext: textContext },
])('screen.webMcp.callTool on $browser', ({ modelContext }) => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads the result from its text', async () => {
    const webMcp = webmcpOver(modelContext);
    const results: Record<string, unknown> = {};
    for (const tool of ['object', 'date', 'inside', 'number', 'bigint', 'nan', 'text', 'jsonText', 'nothing', 'function']) results[tool] = await webMcp.callTool(tool);
    expect(results).toStrictEqual({
      object: { ok: true, none: null, list: [1, null] },
      date: '1970-01-01T00:00:00.000Z',
      inside: { at: '1970-01-01T00:00:00.000Z', ratio: null },
      number: 42,
      bigint: 1,
      nan: 'NaN',
      text: 'done',
      jsonText: 42,
      nothing: null,
      function: null,
    });
  });

  it('fails a call whose result JSON cannot hold', async () => {
    const webMcp = webmcpOver(modelContext);
    for (const tool of ['bigintInside', 'cycle']) {
      await expect(webMcp.callTool(tool)).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    }
  });
});

describe('screen.webMcp tab routing', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('routes tools() and callTool() through onTab with the addressed screenId and records screen.webMcp step names', async () => {
    const steps: RecordedStep[] = [];
    const seen: (string | undefined)[] = [];
    const webMcp = webmcpOver(valueContext, { steps, screenId: 'tab-background', seen });
    expect((await webMcp.tools()).length).toBeGreaterThan(0);
    expect(await webMcp.callTool('number')).toBe(42);
    expect(seen).toEqual(['tab-background', 'tab-background']);
    expect(steps.map((step) => step.name)).toEqual(['screen.webMcp.tools', 'screen.webMcp.callTool']);
  });
});
