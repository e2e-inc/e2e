import type { ToolSet } from 'ai';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { describeAction } from '@e2e-dev/core/lib/agent/actions';
import type { StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import { createGrammarTools } from '@e2e-dev/core/lib/agent/primitives';
import { fakeExecutorContext } from '../helpers/fake-executor-context.ts';
import { redacted } from '../helpers/redacted.ts';

function schemaOf(tools: ToolSet, name: string): z.ZodType {
  const tool = tools[name];
  if (tool?.inputSchema === undefined) throw new Error(`no schema on ${name}`);
  return tool.inputSchema as z.ZodType;
}

function recordingContext() {
  const fake = fakeExecutorContext({ tapModifiers: true });
  const seen: { readonly name: string; readonly args: readonly unknown[] }[] = [];
  const record =
    (name: string) =>
    async (...args: unknown[]): Promise<never> => {
      seen.push({ name, args });
      throw new Error(`${name} sentinel`);
    };
  const context: StepExecutorContext = {
    ...fake.context,
    observe: async () => {
      throw new Error('observe sentinel');
    },
    actions: {
      ...fake.context.actions,
      tap: record('tap'),
      doubleTap: record('doubleTap'),
      secondaryTap: record('secondaryTap'),
    },
  };
  return { context, seen };
}

function execute(tools: ToolSet, name: string, input: unknown): Promise<unknown> {
  const tool = tools[name] as unknown as { execute: (input: unknown) => Promise<unknown> } | undefined;
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return tool.execute(input);
}

const TAP_FAMILY = ['tap', 'double_tap', 'right_click'] as const;

describe('tap modifiers in the grammar tools', () => {
  it('offers modifiers on the tap family only when the engine declares tapModifiers', () => {
    const holding = createGrammarTools(fakeExecutorContext({ tapModifiers: true }).context);
    for (const name of TAP_FAMILY) {
      const schema = schemaOf(holding, name);
      expect(schema.safeParse({ target: 'n1', modifiers: ['Shift'] }).success, `${name} accepts modifiers`).toBe(true);
      expect(schema.safeParse({ target: 'n1', modifiers: ['Shift', 'ControlOrMeta'] }).success, `${name} accepts several`).toBe(true);
      expect(schema.safeParse({ target: 'n1', modifiers: ['shift'] }).success, `${name} refuses a lowercase modifier`).toBe(false);
      expect(schema.safeParse({ target: 'n1', modifiers: ['Bogus'] }).success, `${name} refuses an unknown modifier`).toBe(false);
      expect(schema.safeParse({ target: 'n1', modifiers: 'Shift' }).success, `${name} refuses a non-array`).toBe(false);
    }
    for (const name of ['hover', 'long_press']) {
      expect(schemaOf(holding, name).safeParse({ target: 'n1', modifiers: ['Shift'] }).success, `${name} refuses modifiers`).toBe(false);
    }
  });

  it('keeps modifiers out of the vocabulary when the engine does not declare actions.modifiers', () => {
    const plain = createGrammarTools(fakeExecutorContext().context);
    for (const name of TAP_FAMILY) {
      const schema = schemaOf(plain, name);
      expect(schema.safeParse({ target: 'n1' }).success, `${name} still takes a bare tap`).toBe(true);
      const decorated = schema.safeParse({ target: 'n1', modifiers: ['Shift'] });
      expect(decorated, `${name} refuses the undeclared field`).toMatchObject({ success: false, error: { issues: [{ code: 'unrecognized_keys' }] } });
    }
  });

  it('threads modifiers through to the tap-family actions', async () => {
    const { context, seen } = recordingContext();
    const tools = createGrammarTools(context);
    await expect(execute(tools, 'tap', { target: 'n1', modifiers: ['Shift'] })).rejects.toThrow('observe sentinel');
    await expect(execute(tools, 'double_tap', { target: 'n2', modifiers: ['Control'] })).rejects.toThrow('observe sentinel');
    await expect(execute(tools, 'right_click', { target: 'n3' })).rejects.toThrow('observe sentinel');
    expect(seen).toEqual([
      { name: 'tap', args: [{ id: 'n1' }, { modifiers: ['Shift'] }] },
      { name: 'doubleTap', args: [{ id: 'n2' }, { modifiers: ['Control'] }] },
      { name: 'secondaryTap', args: [{ id: 'n3' }] },
    ]);
  });

  it('says what keys a tap held in its prose', () => {
    const node = redacted({ ref: { id: 'n1', revision: 'r1' }, role: 'button', name: 'Save' });
    const said = describeAction({ name: 'tap', node, modifiers: ['Shift', 'Control'] }, (text) => text);
    expect(said).toContain('with Shift+Control held');
    const plain = describeAction({ name: 'tap', node }, (text) => text);
    expect(plain).not.toContain('held');
  });
});
