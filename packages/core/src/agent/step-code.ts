import { errorMessage } from '../internal/errors.ts';
import type { AgentTool, JsonValue, Secret } from '../types.ts';
import type { ActionHooks } from './action-hooks.ts';
import type { CodeBlock, FenceHost } from './code-fence.ts';
import { actsFrom, type Statement } from './code-statements.ts';
import { declaredNames, mentionedNames } from './code-syntax.ts';
import { CodeRunner, type CodeRun, type CodeTimeouts } from './code-run.ts';
import { composeCode, type CodeTurn } from './code-compose.ts';
import { codeContainsSecret, describeCodeError, showValue, TurnScope, type Turn } from './code-source.ts';
import { AgentError } from './error.ts';
import { isRuntimeHardStop, type ExecutorCode, type ExecutorCodeResult, type StepVerdict } from './executor.ts';
import type { AgentContext } from './invocation.ts';
import type { ObservationFeed } from './observation-feed.ts';
import type { ReplayMachine } from './replay-machine.ts';
import { OperationQueue } from '../internal/operation-queue.ts';
import { ACTION_CHANGE_WAIT_MS, SETTLE_AFTER } from './settle-policy.ts';
import type { StepAccounting } from './step-accounting.ts';
import { paramExpression, spelledParam, type ParamTemplate } from './step-params.ts';
import { boundToolOutput } from './tool-output.ts';

const LIVE_CALL_MS = 15_000;
const LIVE_CODE_MS = 120_000;
const MAX_EVIDENCE_CHARS = 400_000;

const DERIVED_TOKEN = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[A-Za-z]*-?\d[\d.,-]*\d[A-Za-z]*/giu;
const MIN_DERIVED_DIGITS = 4;

export interface StepCodeOptions {
  readonly runtime: AgentContext;
  readonly accounting: StepAccounting;
  readonly feed: ObservationFeed;
  readonly hooks: ActionHooks;
  readonly machine: ReplayMachine;
  readonly instruction: string;
  readonly params: Readonly<Record<string, JsonValue>> | undefined;
  readonly secrets: ReadonlyMap<string, Secret>;
  readonly templates: readonly ParamTemplate[];
  readonly tools: Readonly<Record<string, AgentTool>>;
  readonly runTool: (name: string, tool: AgentTool, input: unknown) => Promise<unknown>;
}

export type RecordedCode =
  | { readonly body: string; readonly actions: number }
  | { readonly body: undefined; readonly why: string };

export interface ReplayRun extends CodeRun {
  readonly statements: readonly Statement[];
  readonly ran: readonly CodeTurn[];
  readonly settled: { readonly statements: number; readonly actions: number; readonly moved: boolean };
}

export interface TakeOver {
  readonly performed: readonly string[];
  readonly failed: string;
  readonly variables: readonly string[];
}

export class StepCode implements ExecutorCode {
  private recording = false;
  private readonly runner: CodeRunner;
  private readonly turns = new OperationQueue();
  private readonly scope = new TurnScope();
  private readonly passed: CodeTurn[] = [];
  private readonly warned = new Set<string>();
  private readonly known: string;
  private actions = 0;
  private moved = false;
  private outcomeShown = false;
  private readonly readSinceAction = new Set<string>();
  private usedHost = false;
  private evidence = '';
  private evidenceRevision: string | undefined;
  private outside: string | undefined;

  constructor(private readonly options: StepCodeOptions) {
    const { accounting, hooks, feed } = options;
    this.known = `${options.instruction}\n${JSON.stringify(options.params ?? {})}`;
    const host: Omit<FenceHost, 'unseal'> = {
      signal: accounting.signal,
      deadline: accounting.deadline,
      reserve: async () => {
        accounting.reserveAction();
        await hooks.before();
      },
      viewport: () => feed.latest?.viewport,
      committed: (event) => hooks.after(() => feed.settleNow(SETTLE_AFTER.tap.look), event),
    };
    this.runner = new CodeRunner({ ...options, host });
  }

  record(records: boolean): void {
    this.recording = records;
  }

  get records(): boolean {
    const { phase } = this.options.machine.state;
    return this.recording && this.outside === undefined && (phase === 'live' || phase === 'executing');
  }

  get members(): ExecutorCode['members'] {
    return this.runner.members;
  }

  get needsCheck(): boolean {
    return this.records && this.actions > 0 && !this.outcomeShown;
  }

  get uncertain(): boolean {
    return this.options.machine.state.effect === 'unknown';
  }

  async replay(statements: readonly Statement[], timeouts: CodeTimeouts, capMs: number): Promise<ReplayRun> {
    const ran: CodeTurn[] = [];
    let settled: ReplayRun['settled'] = { statements: 0, actions: 0, moved: false };
    const run = await this.runner.run(async (scope, block) => {
      for (const { code } of statements) {
        const turn = this.scope.compile(code, () => undefined);
        const before = block.sent + block.moves + block.checks;
        try {
          await turn.run(scope);
          block.signal.throwIfAborted();
        } catch (cause) {
          this.usedHost ||= block.servicesUsed || block.toolsUsed;
          this.undo(turn);
          throw cause;
        }
        turn.keep();
        ran.push({ code, matters: block.sent + block.moves + block.checks > before || declaredNames(code).size === 0 });
        if (block.pending.size === 0 && this.options.machine.send(['nextStatement'])) {
          settled = { statements: ran.length, actions: block.performed.length, moved: block.moves > 0 };
        }
      }
    }, 'act', timeouts, capMs);
    return { ...run, statements, ran, settled };
  }

  takeOver({ block, statements, ran, settled }: ReplayRun, recordedActions: number): TakeOver | undefined {
    const failed = statements[ran.length];
    if (failed === undefined || settled.statements !== ran.length || block.servicesUsed || settled.actions >= recordedActions) return undefined;
    if (!actsFrom(statements, ran.length, (tool) => this.options.tools[tool]?.annotations.mutates === true)) return undefined;
    if (!this.options.machine.send(['takeOver'])) return undefined;
    this.passed.push(...ran);
    this.actions = settled.actions;
    this.moved = settled.moved;
    return { performed: block.performed.slice(0, settled.actions), failed: failed.code.trim(), variables: this.scope.names };
  }

  actedOutside(what: string): void {
    this.outside ??= what;
  }

  unconfirmedOutside(): void {
    const { machine } = this.options;
    if (this.begin()) {
      machine.send(['arm', 'screen']);
      machine.send(['dispatch', 'screen']);
    }
    machine.send(['result', false]);
  }

  run(code: string): Promise<ExecutorCodeResult> {
    return this.turns.run(() => this.runBlock(code));
  }

  mutate<T>(name: string, body: () => Promise<T>): Promise<T> {
    return this.turns.run(async () => {
      if (!this.begin()) throw new AgentError('POLICY_DENIED', `${name} was refused: this step's actions may already have gone through, so it can only look now`);
      const ran = await this.runner.tool(name, body, this.options.accounting.remainingMs());
      this.finish(ran);
      this.options.feed.armChange(SETTLE_AFTER.tool.changeWaitMs);
      if (ran.thrown !== undefined) throw ran.thrown.cause;
      return ran.value as T;
    });
  }

  private async runBlock(code: string): Promise<ExecutorCodeResult> {
    if (this.fenced) return refused(LOOK_ONLY);
    const refusal = this.refusal(code);
    if (refusal !== undefined) return refused(refusal);
    const lines: string[] = [];
    let turn: Turn;
    try {
      turn = this.scope.compile(code, (values) => lines.push(values.map(showValue).join(' ')));
    } catch (cause) {
      return refused(`Nothing ran: ${errorMessage(cause)}`);
    }
    if (!this.begin()) return refused(LOOK_ONLY);
    const ran = await this.runner.run(turn.run, 'act', this.liveTimeouts(), LIVE_CODE_MS);
    const { block } = ran;
    const acted = block.sent + block.moves > 0;
    this.usedHost ||= block.servicesUsed || block.toolsUsed;
    const ok = this.finish(ran);
    const matters = acted || block.checks > 0 || block.servicesUsed;
    if (ok) {
      turn.keep();
      this.passed.push({ code, matters });
      this.outcomeShown = this.checksWhatItRead(code, block, acted) || (this.outcomeShown && !acted);
    }
    const undone = ok || this.undo(turn);
    if (ok && matters) {
      this.actions += block.performed.length;
      this.moved ||= block.moves > 0;
    } else if (!ok && acted) {
      this.actedOutside('a run_code call failed after some of its actions went through');
    }
    if (acted) this.options.feed.armChange(ACTION_CHANGE_WAIT_MS);
    const output = this.report(ran, undone ? lines : [...lines, STAYS_CHANGED]);
    this.remember(output);
    return { ok, acted: acted || block.uncertain !== undefined, output };
  }

  private undo(turn: Turn): boolean {
    const undone = turn.undo(!this.usedHost);
    if (!undone) this.actedOutside('a run_code call that failed changed an object of an earlier call, which could not be put back');
    return undone;
  }

  private checksWhatItRead(code: string, { outcome }: CodeBlock, acted: boolean): boolean {
    if (acted) this.readSinceAction.clear();
    const names = mentionedNames(code);
    const reads = outcome.looks > 0 || [...names].some((name) => this.readSinceAction.has(name));
    if (reads) for (const name of this.scope.names) if (names.has(name)) this.readSinceAction.add(name);
    return reads && outcome.checks > 0;
  }

  private begin(): boolean {
    const { machine } = this.options;
    if (machine.state.phase === 'executing') machine.send(['nextBlock']);
    return machine.send(['runCode']);
  }

  private finish(ran: CodeRun): boolean {
    const { machine, accounting } = this.options;
    if (ran.thrown !== undefined && ran.block.sent > 0) machine.send(['scriptError']);
    if (accounting.hardStop !== undefined) throw accounting.hardStop;
    if (ran.thrown !== undefined && isRuntimeHardStop(ran.thrown.cause)) throw ran.thrown.cause;
    accounting.checkpoint(ran.thrown?.cause);
    return ran.thrown === undefined && machine.state.phase === 'executing';
  }

  conclude(verdict: StepVerdict): StepVerdict {
    const { machine } = this.options;
    if (machine.ended) return verdict;
    if (this.fenced) {
      machine.send(['adjudicate', verdict.status === 'passed']);
      if (verdict.status !== 'passed' || this.settledAsPassed) return verdict;
      const why = this.uncertain
        ? 'an action may or may not have gone through, so the step is not repeated and its outcome is not trusted'
        : `the ${machine.state.source === 'live' ? 'code of the step' : 'cached replay'} stopped partway, after ${machine.state.effect === 'none' ? 'it used services' : 'some of its actions went through'}`;
      return { status: 'failed', errorCode: 'ACTION_FAILED', summary: `${why}. The screen afterwards: ${verdict.summary}` };
    }
    if (verdict.status !== 'passed') {
      machine.endUnproven();
      return verdict;
    }
    const proven = this.outcomeShown && this.outside === undefined;
    if (!machine.complete(proven, this.moved)) machine.endUnproven();
    else if (!proven) machine.send(['adjudicate', true]);
    return verdict;
  }

  recorded(): RecordedCode {
    const { runtime, machine, templates } = this.options;
    const skip = (why: string): RecordedCode => ({ body: undefined, why });
    if (this.outside !== undefined) return skip(this.outside);
    if (this.actions === 0) return skip('the step ran no code that acted');
    if (!this.outcomeShown) return skip('no expect of its code ran after its last action');
    if (!machine.state.staged) return skip('its outcome was not proven by code');
    const body = composeCode(this.passed);
    if (body === undefined) return skip('the code of its calls does not fit into one script');
    if (codeContainsSecret(body, runtime.redact)) return skip('the code holds a secret value');
    const spelled = spelledParam(body, templates, 'substring');
    if (spelled !== undefined) return skip(`the code spells out ${paramExpression(spelled.pointer)}`);
    return { body, actions: this.actions };
  }

  private get fenced(): boolean {
    return this.options.machine.state.phase === 'verifyOnly';
  }

  private get settledAsPassed(): boolean {
    return this.options.machine.state.phase === 'passed';
  }

  private liveTimeouts(): CodeTimeouts {
    const { config } = this.options.runtime;
    return {
      action: Math.min(config.actionTimeout, LIVE_CALL_MS),
      assertion: Math.min(config.assertionTimeout, LIVE_CALL_MS),
    };
  }

  private report({ block, value, thrown }: CodeRun, lines: readonly string[]): string {
    const said = lines.map((line) => `console: ${line}`);
    if (thrown === undefined && block.uncertain === undefined) {
      return this.bounded([...(value === undefined ? ['The code ran to its end.'] : [`Returned: ${showValue(value)}`]), ...said].join('\n'));
    }
    const { uncertain, performed } = block;
    const through = performed.length > 0 ? [`These calls of it already went through${this.fenced ? '' : '; do not repeat them'}:`, ...performed.map((call) => `- ${call}`)] : [];
    return this.bounded([
      thrown === undefined ? `${uncertain ?? 'an action'} did not confirm` : describeCodeError(thrown.cause),
      ...(performed.length === 0 && uncertain === undefined ? ['No action of it went through.'] : through),
      ...(uncertain === undefined ? [] : [`${uncertain} may or may not have gone through.`]),
      ...(this.fenced ? [LOOK_ONLY] : []),
      ...said,
    ].join('\n'));
  }

  private bounded(text: string): string {
    return boundToolOutput(this.options.runtime.redact(text)).text;
  }

  private refusal(code: unknown): string | undefined {
    if (typeof code !== 'string' || code.trim() === '') return 'Nothing ran: pass the JavaScript to run as a non-empty string.';
    if (!this.recording) return undefined;
    const spelled = spelledParam(code, this.options.templates);
    if (spelled !== undefined) return `Nothing ran: the code spells out a value made fresh for this run. Write ${paramExpression(spelled.pointer)} instead.`;
    this.remember();
    const derived = (code.match(DERIVED_TOKEN) ?? []).filter((token) =>
      token.replace(/\D/gu, '').length >= MIN_DERIVED_DIGITS && !this.warned.has(token) && !this.known.includes(token) && this.evidence.includes(token));
    if (derived.length === 0) return undefined;
    for (const token of derived) this.warned.add(token);
    return this.bounded(`Nothing ran: the code spells out ${derived.map((token) => JSON.stringify(token)).join(', ')}, which came from the app or a tool. This code runs again on later runs, where that value can differ: read it in the same code (from a locator or the tool) and use the variable. If the value never changes between runs, send the same code again.`);
  }

  private remember(output?: string): void {
    const { latest } = this.options.feed;
    if (latest !== undefined && latest.revision !== this.evidenceRevision) {
      this.evidenceRevision = latest.revision;
      this.evidence += `\n${latest.text}`;
    }
    if (output !== undefined) this.evidence += `\n${output}`;
    if (this.evidence.length > MAX_EVIDENCE_CHARS) this.evidence = this.evidence.slice(-MAX_EVIDENCE_CHARS);
  }
}

function refused(output: string): ExecutorCodeResult {
  return { ok: false, acted: false, output };
}

const STAYS_CHANGED = 'It changed an object of an earlier call, and that stays changed.';
const LOOK_ONLY = 'This step can only look now: no more code runs. Judge the outcome from the screen and conclude.';
