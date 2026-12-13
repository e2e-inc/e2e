/** New repetition episodes must receive their own notice, even when its wording is unchanged. */

import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { loadAiSdk } from '@e2e-dev/core/lib/agent/ai-sdk';
import { createProjectTools } from '@e2e-dev/core/lib/agent/default-agent';
import { createToolLoopExecutor } from '@e2e-dev/core/lib/agent/tool-loop';
import { defineTool } from '@e2e-dev/core/lib/agent/tool';
import { fakeExecutorContext } from '../helpers/fake-executor-context.ts';
import { installFakeLoopModel, loopCalls, type LoopToolCall } from '../helpers/fake-loop-model.ts';

type ExecutorOptions = Parameters<typeof createToolLoopExecutor>[0];

/** A project-tool call whose target is part of its repetition identity. */
const call = (toolName: string, target = 'a'): LoopToolCall => ({ toolName, input: { target } });

/** Drives the real executor and records notices in the requests its model receives. */
async function run(script: readonly LoopToolCall[], options: { prepareMessages?: ExecutorOptions['prepareMessages']; overflowAt?: number; reuseCallId?: boolean; failPrefix?: string } = {}) {
  const { context } = fakeExecutorContext({ secrets: [] });
  const executed: LoopToolCall[] = [];
  const tools = Object.fromEntries(['poke', 'read', 'peek', 'other'].map((toolName) => [
    toolName,
    defineTool({
      description: 'Records a successful scripted action.',
      inputSchema: z.object({ target: z.string() }),
      execute: async (input) => {
        executed.push({ toolName, input });
        if (options.failPrefix !== undefined && input.target.startsWith(options.failPrefix)) throw new Error('scripted failure');
        return 'ok';
      },
    }, { mutates: false }),
  ]));
  const executor = createToolLoopExecutor({
    name: 'repetition-repro',
    buildPrompt: () => 'Run the scripted actions, then conclude.' + (options.overflowAt === undefined ? '' : 'x'.repeat(20_000)),
    tools: (ctx) => createProjectTools(ctx, tools),
    ...(options.prepareMessages === undefined ? {} : { prepareMessages: options.prepareMessages }),
  });
  let issued = 0;
  const model = installFakeLoopModel(({ turn, toolNames }) => {
    if (turn === options.overflowAt) throw new Error('prompt is too long: 300000 tokens > 200000 maximum');
    const forced = toolNames.length === 1 && toolNames[0] === 'complete_step';
    const next = forced ? undefined : script[issued++];
    const answer: LoopToolCall = next ?? {
      toolName: 'complete_step', input: { status: forced ? 'failed' : 'passed', summary: forced ? 'guard stopped the script' : 'script finished' },
    };
    return [options.reuseCallId === true ? { ...answer, toolCallId: 'call_0' } : answer];
  });
  const result = await executor.runStep({ ...context, model });
  // A newly injected notice adds a user message. Old notices remain in later requests.
  const noticesBefore = (text: string) => loopCalls.filter((request, index) =>
    index > 0 && request.userMessages > loopCalls[index - 1]!.userMessages &&
    request.lastPrompt.includes(text),
  ).map((request) => request.turn);
  return { result, executed, warnedBefore: noticesBefore('[SYSTEM NOTICE] You appear to be going in circles:'), failureWarnedBefore: noticesBefore('the last 3 actions failed in a row') };
}

describe('each repetition episode gets a loop notice', () => {
  beforeAll(() => loadAiSdk());

  it('warns again for the same tool repeated on a different target', async () => {
    const script = [call('poke'), call('poke'), call('poke'), call('peek'), call('poke', 'b'), call('poke', 'b'), call('poke', 'b')];
    const actual = await run(script);
    expect(actual.result.status).toBe('passed');
    expect(actual.executed).toEqual(script);
    expect(actual.warnedBefore).toEqual([4, 8]);
  });

  it('warns again for a short cycle repeated on a different target', async () => {
    const script = [call('poke'), call('read'), call('poke'), call('read'), call('peek'), call('poke', 'b'), call('read', 'b'), call('poke', 'b'), call('read', 'b')];
    const actual = await run(script);
    expect(actual.result.status).toBe('passed');
    expect(actual.executed).toEqual(script);
    expect(actual.warnedBefore).toEqual([5, 10]);
  });

  it('control: warns for both episodes when the tool name changes', async () => {
    const script = [call('poke'), call('poke'), call('poke'), call('peek'), call('other', 'b'), call('other', 'b'), call('other', 'b')];
    const actual = await run(script);
    expect(actual.result.status).toBe('passed');
    expect(actual.executed).toEqual(script);
    expect(actual.warnedBefore).toEqual([4, 8]);
  });

  it('control: does not warn for three calls with different inputs', async () => {
    const script = [call('poke', 'a'), call('poke', 'b'), call('poke', 'c')];
    const actual = await run(script);
    expect(actual.result.status).toBe('passed');
    expect(actual.executed).toEqual(script);
    expect(actual.warnedBefore).toEqual([]);
  });

  it('warns a new episode on the original target after another action', async () => {
    const script = [call('poke'), call('poke'), call('poke'), call('peek'), call('poke'), call('poke'), call('poke')];
    const actual = await run(script);
    expect(actual.executed).toEqual(script);
    expect(actual.warnedBefore).toEqual([4, 8]);
  });

  it('still warns as a repetition grows, then forces a verdict at five calls', async () => {
    const script = Array.from({ length: 8 }, () => call('poke'));
    const actual = await run(script);
    expect(actual.result.status).toBe('failed');
    expect(actual.executed).toEqual(script.slice(0, 5));
    expect(actual.warnedBefore).toEqual([4, 5]);
  });

  it('still forces a verdict after three short cycles', async () => {
    const script = Array.from({ length: 4 }, () => [call('poke'), call('read')]).flat();
    const actual = await run(script);
    expect(actual.result.status).toBe('failed');
    expect(actual.executed).toEqual(script.slice(0, 6));
    expect(actual.warnedBefore).toEqual([5, 6]);
  });

  /** Keeps a bounded call window, while preserving notices so the model request records them. */
  const lastThreeCalls: NonNullable<ExecutorOptions['prepareMessages']> = (messages) => {
    const starts = messages.flatMap((message, index) => message.role === 'assistant' ? [index] : []);
    const start = starts.at(-3) ?? 0;
    return messages.filter((message, index) => message.role === 'user' || index >= start);
  };

  it('does not warn the same repetition twice when its beginning is trimmed', async () => {
    const script = [call('poke'), call('poke'), call('poke'), call('poke'), call('peek')];
    const actual = await run(script, { prepareMessages: lastThreeCalls });
    expect(actual.executed).toEqual(script);
    expect(actual.warnedBefore).toEqual([4]);
  });

  it('warns a new episode at the same window position after history is trimmed', async () => {
    const script = [call('poke'), call('poke'), call('poke'), call('peek'), call('poke'), call('poke'), call('poke')];
    const actual = await run(script, { prepareMessages: lastThreeCalls });
    expect(actual.executed).toEqual(script);
    expect(actual.warnedBefore).toEqual([4, 8]);
  });

  it('does not duplicate a warning when an overflow resends its request', async () => {
    const script = [call('poke'), call('poke'), call('poke'), call('peek'), call('poke', 'b'), call('poke', 'b'), call('poke', 'b')];
    const actual = await run(script, { overflowAt: 4 });
    expect(actual.result.status).toBe('passed');
    expect(actual.executed).toEqual(script);
    expect(loopCalls[4]!.userMessages).toBe(loopCalls[3]!.userMessages);
    expect(actual.warnedBefore).toEqual([4, 9]);
  });

  it('recognizes a new episode even when the provider reuses tool call IDs', async () => {
    const script = [call('poke'), call('poke'), call('poke'), call('peek'), call('poke'), call('poke'), call('poke')];
    const actual = await run(script, { reuseCallId: true });
    expect(actual.executed).toEqual(script);
    expect(actual.warnedBefore).toEqual([4, 8]);
  });

  it('preserves failure-streak notices separated by a repetition warning', async () => {
    const script = [call('read', 'fail-a1'), call('read', 'fail-a2'), call('read', 'fail-a3'), call('poke'), call('poke'), call('poke'), call('read', 'fail-b1'), call('read', 'fail-b2'), call('read', 'fail-b3')];
    const actual = await run(script, { failPrefix: 'fail-' });
    expect(actual.executed).toEqual(script);
    expect(actual.warnedBefore).toEqual([7]);
    expect(actual.failureWarnedBefore).toEqual([4, 10]);
  });
});
