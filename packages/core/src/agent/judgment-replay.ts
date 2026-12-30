import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { RecordedStep } from '../cache/context.ts';
import { errorMessage, TestError } from '../internal/errors.ts';
import { withAbort, withTimeout } from '../internal/time.ts';
import type { StepCacheInfo } from '../run/steps.ts';
import type { AgentTool, JsonValue } from '../types.ts';
import { CodeRunner, type CodeRun } from './code-run.ts';
import { formatCode } from './code-format.ts';
import { codeContainsSecret, compileCode, constantResults, describeCodeError, spellsAny, type CodeFunction } from './code-source.ts';
import { failedStepOutcome } from './act-replay.ts';
import { AgentError } from './error.ts';
import { isRuntimeHardStop } from './executor.ts';
import { refuseUnrecorded, type AgentContext, type Invocation } from './invocation.ts';
import { ReplayEntry, type ReplayLookup } from './replay-lookup.ts';
import { ReplayMachine } from './replay-machine.ts';
import { executeProjectTool, runsInCode, toolAppliesTo } from './tool.ts';

const RECORD_CALL_MS = 5_000;
const RECORD_CODE_MS = 15_000;
const MIN_LITERAL_CHARS = 3;

type Read<Value> = { readonly value: Value } | { readonly problem: string };

interface JudgmentReplayOptions<Value> {
  readonly runtime: AgentContext;
  readonly invocation: Invocation;
  readonly instruction: string;
  readonly shape: unknown;
  readonly read: (value: unknown) => Promise<Read<Value>>;
}

export class JudgmentReplay<Value> {
  private readonly machine: ReplayMachine;
  private readonly step: Readonly<RecordedStep> | undefined;
  private info: StepCacheInfo | undefined;
  private runner: CodeRunner | undefined;

  private constructor(private readonly options: JudgmentReplayOptions<Value>, private readonly entry: ReplayEntry) {
    this.machine = new ReplayMachine('extract', entry.cache.strict !== false);
    this.step = options.runtime.steps.trackCompletion();
    options.invocation.onFailure((cause) => this.failed(cause));
  }

  static open<Value>(options: JudgmentReplayOptions<Value>): JudgmentReplay<Value> | undefined {
    const { runtime, invocation, shape } = options;
    const { cache } = runtime;
    const { name, agentContext, executor } = invocation.agent;
    if (executor.cache === 'off') refuseUnrecorded(runtime, `agent.extract of agent "${name}", whose executor declares cache: 'off',`);
    if (cache === undefined || executor.cache === 'off') return undefined;
    const claim = cache.claimKey(
      'extract',
      runtime.redact(options.instruction),
      shape === undefined ? {} : { '{{schema}}': shape as JsonValue },
      { name, context: agentContext === undefined ? undefined : runtime.redact(agentContext) },
    );
    return new JudgmentReplay(options, new ReplayEntry(cache, claim, 'extract', runtime.redact));
  }

  get records(): boolean {
    return this.entry.records && this.machine.state.phase === 'live';
  }

  async replay(): Promise<{ readonly value: Value } | undefined> {
    const { entry, machine } = this;
    const lookup = await this.lookup();
    if (lookup.status === 'miss') {
      machine.missed(entry.edited);
      this.report(entry.missed(lookup.reason, 0, lookup.detail));
      if (entry.cache.strict !== false) throw await entry.missingError(lookup);
      return undefined;
    }
    machine.found(entry.edited);
    const { recording, run, firstLine } = lookup.replay;
    const { config, steps } = this.options.runtime;
    const remaining = this.options.invocation.deadline.remaining();
    steps.replaying(true);
    let ran: CodeRun;
    try {
      ran = await this.run(run, { action: config.actionTimeout, assertion: config.assertionTimeout }, entry.cache.strict === false ? remaining / 2 : remaining);
    } finally {
      steps.replaying(false);
    }
    const recordedBy = recording.recordedBy === undefined ? {} : { recordedBy: recording.recordedBy };
    const read = await this.valueOf(ran, firstLine);
    machine.send(ran.thrown === undefined ? ['complete', 'value' in read] : ['scriptError']);
    if ('value' in read) {
      this.report({ mode: 'self-finalized', replayedActions: 0, totalActions: 0, entry: entry.key, ...recordedBy });
      this.stage(async (evidence) => {
        if (evidence !== 'open') machine.send(['settle', evidence === 'confirmed']);
        return machine.state.storeOp === 'evict' ? entry.evict() : 'kept';
      });
      return read;
    }
    this.report({ ...entry.missed('end-mismatch', 0, read.problem), ...recordedBy });
    if (entry.cache.strict !== false) throw entry.staleError('end-mismatch', entry.detail(read.problem));
    return undefined;
  }

  async record(code: string | undefined, answer: Value): Promise<void> {
    const { entry, machine } = this;
    if (!this.records) {
      machine.endUnproven();
      return;
    }
    const why = code === undefined ? 'the model gave no code for it' : await this.refusal(code, answer);
    if (why !== undefined || code === undefined) {
      machine.endUnproven();
      if (this.info !== undefined) this.report({ ...this.info, detail: entry.detail([this.info.detail, `Not recorded: ${why ?? ''}.`].filter(Boolean).join(' ')) });
      this.stage(async () => {
        machine.send(['settle', false]);
        return machine.state.storeOp === 'evict' ? entry.evict() : 'not-recorded';
      });
      return;
    }
    machine.send(['runCode']);
    machine.send(['complete', true]);
    const { judge } = this.options.invocation.agent.config;
    this.stage(async (evidence) => {
      if (evidence === 'open') return 'unconfirmed';
      machine.send(['settle', evidence === 'confirmed']);
      if (machine.state.storeOp === 'evict') return entry.evict();
      if (evidence !== 'confirmed') return 'unconfirmed';
      return entry.write(formatCode(code), {
        summary: this.options.instruction,
        actions: 0,
        recordedBy: judge === undefined ? undefined : { provider: judge.provider, model: judge.id },
      });
    });
  }

  private failed(cause: unknown): void {
    const { entry, machine } = this;
    if (machine.ended || failedStepOutcome(cause) === 'no-verdict') return;
    machine.endUnproven();
    if (!machine.state.replayRan) return;
    this.stage(async () => {
      machine.send(['settle', false]);
      return machine.state.storeOp === 'evict' ? entry.evict() : 'kept';
    });
  }

  private report(info: StepCacheInfo): void {
    this.info = info;
    this.options.runtime.steps.attachAgentDetails({ cache: info });
  }

  private stage(settle: Parameters<ReplayEntry['cache']['staged']['push']>[0]['settle']): void {
    if (this.step !== undefined && this.entry.cache.mode === 'read-write') this.entry.cache.staged.push({ step: this.step, settle });
  }

  private lookup(): Promise<ReplayLookup> {
    const { runtime, invocation } = this.options;
    const slow = new Error('the store did not answer in time');
    return withTimeout(
      withAbort(() => this.entry.read(), runtime.engine.signal, () => new AgentError('CANCELLED', 'agent.extract was cancelled')),
      Math.max(1, invocation.deadline.remaining() / 2),
      () => slow,
    ).catch((cause: unknown) => {
      if (cause !== slow) throw cause;
      return { status: 'miss', reason: 'invalid-entry', unavailable: true } as const;
    });
  }

  private async refusal(code: string, answer: Value): Promise<string | undefined> {
    const { runtime } = this.options;
    if (codeContainsSecret(code, runtime.redact)) return 'the code holds a secret value';
    if (spellsOut(code, answer)) return 'the code spells out what it should read from the screen';
    let compiled: CodeFunction;
    try {
      compiled = compileCode(code, () => undefined);
    } catch (cause) {
      return errorMessage(cause);
    }
    const { config } = runtime;
    const ran = await this.run(compiled, { action: Math.min(config.actionTimeout, RECORD_CALL_MS), assertion: Math.min(config.assertionTimeout, RECORD_CALL_MS) }, RECORD_CODE_MS);
    let read: Read<Value>;
    try {
      read = await this.valueOf(ran);
    } catch (cause) {
      if (runtime.engine.signal.aborted) throw cause;
      return `its code did not finish: ${errorMessage(cause)}`;
    }
    if ('problem' in read) return read.problem;
    if (ran.block.outcome.looks === 0) return 'its code never read the screen';
    return isDeepStrictEqual(read.value, answer) ? undefined : 'its code read something else than the model did';
  }

  private async valueOf(ran: CodeRun, firstLine = 1): Promise<Read<Value>> {
    if (ran.thrown === undefined) return this.options.read(ran.value);
    this.options.invocation.checkDeadline(ran.thrown.cause);
    if (isRuntimeHardStop(ran.thrown.cause)) throw ran.thrown.cause;
    return { problem: describeCodeError(ran.thrown.cause, firstLine) };
  }

  private run(code: Parameters<CodeRunner['run']>[0], timeouts: Parameters<CodeRunner['run']>[2], capMs: number): Promise<CodeRun> {
    const { invocation } = this.options;
    this.runner ??= this.openRunner();
    return this.runner.run(code, 'read', timeouts, Math.max(1, Math.min(capMs, invocation.deadline.remaining())));
  }

  private openRunner(): CodeRunner {
    const { runtime, invocation } = this.options;
    const { signal } = runtime.engine;
    const tools = Object.entries(invocation.agent.tools?.() ?? {}).filter(([name, tool]) =>
      !tool.annotations.mutates && toolAppliesTo(tool, runtime.target.platform) && runsInCode(name, tool));
    return new CodeRunner({
      runtime,
      machine: this.machine,
      params: undefined,
      secrets: new Map(),
      tools: Object.fromEntries(tools),
      host: {
        signal,
        deadline: invocation.deadline,
        reserve: async () => invocation.checkDeadline(),
        viewport: () => undefined,
        committed: () => Promise.resolve(),
      },
      runTool: async (name, tool: AgentTool, input) => executeProjectTool(
        tool,
        input,
        { toolCallId: `${name}-${randomUUID()}`, messages: [], abortSignal: signal, context: undefined },
        { observe: noToolScreen, attachScreenshot: noToolScreen },
      ),
    });
  }
}

function noToolScreen(): Promise<never> {
  return Promise.reject(new TestError('UNSUPPORTED_CAPABILITY', 'a tool that looks at the screen cannot run from a recorded extraction; read the screen with screen instead'));
}

function leavesOf(value: unknown): readonly unknown[] {
  if (typeof value !== 'object' || value === null) return [value];
  const entries = Object.values(value);
  return entries.length === 0 ? [value] : entries.flatMap(leavesOf);
}

function spellsOut(code: string, answer: unknown): boolean {
  const leaves = leavesOf(answer);
  const constants = constantResults(code);
  const texts = leaves.filter((leaf) => typeof leaf === 'string' || typeof leaf === 'number').map((leaf) => String(leaf).trim());
  return leaves.some((leaf) => constants.some((item) => isDeepStrictEqual(leaf, item)))
    || spellsAny(code, texts.filter((text) => text.length >= MIN_LITERAL_CHARS));
}
