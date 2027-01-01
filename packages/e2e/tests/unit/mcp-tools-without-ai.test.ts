import type { ToolSet } from 'ai';
import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import { loadAiSdk } from '@e2e-dev/core/lib/agent/ai-sdk';
import { catalogLine, ensureToolSchemasLoaded, invokeTool, toolJsonSchema } from '../../src/session-tools/tools.ts';

const aiImport = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("Cannot find package 'ai'");
  }),
);

vi.mock('ai', () => aiImport());

const extra = { signal: new AbortController().signal };

const tap: ToolSet[string] = {
  description: 'Tap or click one node. The result waits for the effect and reports what changed.',
  inputSchema: z.object({ target: z.string().min(1).describe('Node id'), times: z.number().int().optional() }),
  execute: async (input: { target: string }) => `Tapped #${input.target}.`,
};

describe('the MCP catalog without the ai package', () => {
  it('validates and runs a zod tool without attempting to load ai', async () => {
    await ensureToolSchemasLoaded({ tap });
    const result = await invokeTool('tap', tap, { target: 'n1' }, extra);
    expect(result.content).toEqual([{ type: 'text', text: 'Tapped #n1.' }]);
    await expect(invokeTool('tap', tap, { target: '' }, extra)).rejects.toThrow(/call tap: target: .+tools \{tool: "tap"\}/);
    expect(aiImport).not.toHaveBeenCalled();
  });

  it('runs a rejecting async zod refinement once with no unhandled rejection and without loading ai', async () => {
    let calls = 0;
    const unhandled: unknown[] = [];
    const onUnhandled = (cause: unknown): void => {
      unhandled.push(cause);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const asyncTool: ToolSet[string] = {
        ...tap,
        inputSchema: z.object({ target: z.string() }).superRefine(async () => {
          calls += 1;
          await Promise.resolve();
          throw new Error('refinement unavailable');
        }),
      };
      await expect(invokeTool('tap', asyncTool, { target: 'n1' }, extra)).rejects.toThrow('refinement unavailable');
      await new Promise((resolve) => setImmediate(resolve));
      expect(calls).toBe(1);
      expect(unhandled).toEqual([]);
      expect(aiImport).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('is the precondition: the SDK cannot load', async () => {
    await expect(loadAiSdk()).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    expect(aiImport).toHaveBeenCalledTimes(1);
  });

  it('renders a zod tool from its Standard Schema', () => {
    expect(catalogLine('tap', tap, false)).toBe('- tap {target, times?}: Tap or click one node.');
    expect(toolJsonSchema(tap)).toMatchObject({
      type: 'object',
      required: ['target'],
      properties: { target: { type: 'string', description: 'Node id' }, times: { type: 'integer' } },
    });
    expect(toolJsonSchema(tap)).not.toHaveProperty('$schema');
  });
});
