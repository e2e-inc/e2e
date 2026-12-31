import type { ModelInstance } from '@e2e-dev/core/lib/types';
import type { ReplayCheck } from '../../src/index.ts';
import { createScriptedInstance, scriptedResult } from './scripted-model.ts';

export interface StepCall {
  readonly instruction: string;
  readonly tools: readonly string[];
  readonly prompt: string;
  readonly results: readonly string[];
}

export interface ToolUse {
  readonly tool: string;
  readonly on?: RegExp;
  readonly input?: Record<string, unknown>;
}

export type StepScript =
  | { readonly turns: readonly (readonly ToolUse[])[]; readonly verify?: readonly ReplayCheck[]; readonly summary?: string }
  | { readonly answer: unknown }
  | ((call: StepCall) => readonly ToolUse[]);

interface Message {
  readonly role: string;
  readonly content: string | readonly { readonly type: string; readonly text?: string; readonly output?: { readonly value?: unknown } }[];
}

interface Request {
  readonly prompt: readonly Message[];
  readonly tools?: readonly { readonly name: string; readonly inputSchema: { readonly properties?: Readonly<Record<string, unknown>> } }[];
}

export const tap = (on: RegExp): ToolUse => ({ tool: 'tap', on });

export const type = (on: RegExp, value: string): ToolUse => ({ tool: 'type', on, input: { value } });

export const typeParam = (on: RegExp, param: string): ToolUse => ({ tool: 'type_param', on, input: { param } });

export const use = (tool: string, input: Record<string, unknown> = {}): ToolUse => ({ tool, input });

export const conclude = (status: 'passed' | 'failed', summary: string, verify?: readonly ReplayCheck[]): ToolUse =>
  use('complete_step', { status, summary, ...(verify === undefined ? {} : { verify }) });

function textOf(messages: readonly Message[], role: string): string {
  return messages.filter((message) => message.role === role)
    .flatMap(({ content }) => (typeof content === 'string' ? [content] : content.map((part) => part.text ?? '')))
    .join('\n');
}

function resultsOf(messages: readonly Message[]): string[] {
  return messages.flatMap(({ role, content }) =>
    role !== 'tool' || typeof content === 'string' ? [] : content.map(({ output }) => (typeof output?.value === 'string' ? output.value : JSON.stringify(output?.value))));
}

function instructionOf(prompt: string): string {
  const found = /^(?:Execute this test step|Judge, without acting, whether this test step took effect|Judge whether this assertion holds): (.*)$/mu.exec(prompt)?.[1] ?? /<instruction[^>]*>\n([\s\S]*?)\n<\/instruction>/u.exec(prompt)?.[1];
  if (found === undefined) throw new Error(`no instruction in the model prompt:\n${prompt.slice(0, 500)}`);
  return found.split('\nParameters: ')[0]!.trim();
}

function nodeId({ prompt, results }: StepCall, pattern: RegExp): string {
  for (const text of [...results.toReversed(), prompt]) {
    const line = text.split(/\\n|\n/u).find((candidate) => pattern.test(candidate) && !candidate.includes('removed'));
    const id = line === undefined ? undefined : /#(\S+)/u.exec(line)?.[1];
    if (id !== undefined) return id;
  }
  throw new Error(`no node matches ${String(pattern)} in:\n${[prompt, ...results].join('\n---\n')}`);
}

function turnOf(script: Exclude<StepScript, { readonly answer: unknown }>, call: StepCall): readonly ToolUse[] {
  if (typeof script === 'function') return script(call);
  const last = call.results.at(-1) ?? '';
  if (/ failed: |^Rejected:/u.test(last)) return [conclude('failed', last)];
  let sent = 0;
  for (const turn of script.turns) {
    if (call.results.length === sent) return turn;
    sent += turn.length;
  }
  return [conclude('passed', script.summary ?? 'the step is done', script.verify)];
}

function answerOf(answer: unknown): unknown {
  return typeof answer === 'boolean'
    ? { protocolVersion: 'agent-judgment-2', verdict: answer ? 'holds' : 'fails', explanation: 'read from the screen' }
    : { found: true, value: answer, missing: null };
}

export function stepModel(scripts: Readonly<Record<string, StepScript>>, modelId = 'steps'): { readonly model: ModelInstance; readonly calls: StepCall[] } {
  const calls: StepCall[] = [];
  let used = 0;
  const model = createScriptedInstance('scripted', modelId, async (request: Request) => {
    const prompt = textOf(request.prompt, 'user');
    const call: StepCall = {
      instruction: instructionOf(prompt),
      tools: (request.tools ?? []).map(({ name }) => name).toSorted(),
      prompt,
      results: resultsOf(request.prompt),
    };
    calls.push(call);
    const script = scripts[call.instruction];
    if (script === undefined) throw new Error(`no script for the step ${JSON.stringify(call.instruction)}`);
    if (typeof script === 'object' && 'answer' in script) {
      return scriptedResult([{ type: 'text', text: JSON.stringify(answerOf(script.answer)) }], 'stop');
    }
    const takesChecks = request.tools?.some(({ name, inputSchema }) => name === 'complete_step' && inputSchema.properties?.['verify'] !== undefined) === true;
    return scriptedResult(turnOf(script, call).map(({ tool, on, input }) => ({
      type: 'tool-call', toolCallId: `call-${String((used += 1))}`, toolName: tool,
      input: JSON.stringify({ ...(on === undefined ? {} : { target: nodeId(call, on) }), ...input, ...(takesChecks ? {} : { verify: undefined }) }),
    })), 'tool-calls');
  });
  return { model, calls };
}
