import type { ModelInstance } from '@e2e-dev/core/lib/types';
import { createScriptedInstance, scriptedResult } from './scripted-model.ts';

export interface CodingCall {
  readonly instruction: string;
  readonly tools: readonly string[];
  readonly prompt: string;
  readonly results: readonly string[];
}

export interface ToolUse {
  readonly tool: string;
  readonly input: Record<string, unknown>;
}

export type StepScript =
  | { readonly code: readonly string[]; readonly check?: string; readonly summary?: string }
  | { readonly answer: unknown; readonly code?: string }
  | ((call: CodingCall) => readonly ToolUse[]);

interface Message {
  readonly role: string;
  readonly content: string | readonly { readonly type: string; readonly text?: string; readonly output?: { readonly value?: unknown } }[];
}

interface Request {
  readonly prompt: readonly Message[];
  readonly tools?: readonly { readonly name: string }[];
}

export const runCode = (code: string): ToolUse => ({ tool: 'run_code', input: { code } });

export const conclude = (status: 'passed' | 'failed', summary: string): ToolUse => ({ tool: 'complete_step', input: { status, summary } });

export const checkAndPass = (check: string, summary: string): ToolUse[] => [runCode(check), conclude('passed', summary)];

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
  const found = /^(?:Execute this test step|Judge, without acting, whether this test step took effect): (.*)$/mu.exec(prompt)?.[1] ?? /<instruction[^>]*>\n([\s\S]*?)\n<\/instruction>/u.exec(prompt)?.[1];
  if (found === undefined) throw new Error(`no instruction in the model prompt:\n${prompt.slice(0, 500)}`);
  return found.split('\nParameters: ')[0]!.trim();
}

function turnOf(script: Exclude<StepScript, { readonly answer: unknown }>, call: CodingCall): readonly ToolUse[] {
  if (typeof script === 'function') return script(call);
  const last = call.results.at(-1) ?? '';
  if (/^(?:run_code failed|Rejected:)/u.test(last)) return [conclude('failed', last)];
  const code = script.code[call.results.length];
  if (code !== undefined) return [runCode(code)];
  const summary = script.summary ?? 'the step is done';
  return script.check === undefined || call.results.length > script.code.length ? [conclude('passed', summary)] : checkAndPass(script.check, summary);
}

function answerOf(script: Extract<StepScript, { readonly answer: unknown }>, call: CodingCall): unknown {
  const { code } = script;
  const answer: unknown = typeof script.answer === 'function' ? script.answer(call) : script.answer;
  return typeof answer === 'boolean'
    ? { protocolVersion: 'agent-judgment-2', verdict: answer ? 'holds' : 'fails', explanation: 'read from the screen' }
    : { found: true, value: answer, missing: null, code: code ?? null };
}

export function codingModel(scripts: Readonly<Record<string, StepScript>>): { readonly model: ModelInstance; readonly calls: CodingCall[] } {
  const calls: CodingCall[] = [];
  let used = 0;
  const model = createScriptedInstance('scripted', 'coder', async (request: Request) => {
    const prompt = textOf(request.prompt, 'user');
    const call: CodingCall = {
      instruction: instructionOf(prompt),
      tools: (request.tools ?? []).map(({ name }) => name).toSorted(),
      prompt,
      results: resultsOf(request.prompt),
    };
    calls.push(call);
    const script = scripts[call.instruction];
    if (script === undefined) throw new Error(`no script for the step ${JSON.stringify(call.instruction)}`);
    if (typeof script === 'object' && 'answer' in script) {
      return scriptedResult([{ type: 'text', text: JSON.stringify(answerOf(script, call)) }], 'stop');
    }
    return scriptedResult(turnOf(script, call).map(({ tool, input }) => ({
      type: 'tool-call', toolCallId: `call-${String((used += 1))}`, toolName: tool, input: JSON.stringify(input),
    })), 'tool-calls');
  });
  return { model, calls };
}
