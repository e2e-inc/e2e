import type { AttemptEvidence, CacheWrite, RecordedStep } from '../cache/context.ts';
import type { RecordedModel } from '../cache/provenance.ts';
import type { ReplayRecording } from '../cache/replay-file.ts';
import { errorMessage } from '../internal/errors.ts';
import { Deadline, POLL_INTERVAL_MS, sleep } from '../internal/time.ts';
import type { StepCacheInfo } from '../run/steps.ts';
import type { AgentTool } from '../types.ts';
import { alertDigest, AlertWatch, unexpectedAlert } from './alert-watch.ts';
import { showsOutcome, stepExpect, type CodeRun, type CodeRunner, type CodeTimeouts } from './code-run.ts';
import { actsFrom, outcomeChecks, startsOnScreen, statementsOf, type Statement } from './code-statements.ts';
import { compileCode, compileStatements, describeCodeError } from './code-source.ts';
import { ActionHookError, isAgentError, isModelUnreachable } from './error.ts';
import { isRuntimeHardStop, type ReplayedPrefix, type StepVerdict } from './executor.ts';
import type { AgentContext } from './invocation.ts';
import type { ObservationFeed } from './observation-feed.ts';
import type { LoadedReplay, ReplayEntry } from './replay-lookup.ts';
import type { ReplayMachine } from './replay-machine.ts';
import { MAX_TARGETED_ACTION_MS } from './settle-policy.ts';
import type { StepAccounting } from './step-accounting.ts';
import { isSameRoute, routeOf } from './start-route.ts';
import { memberOf, type ParamTemplate } from './step-params.ts';
import type { StepRecording } from './step-recording.ts';

interface ReplayRun extends CodeRun {
  readonly statements: readonly Statement[];
  readonly ran: number;
  readonly settled: { readonly statements: number; readonly actions: number; readonly moves: number };
}

interface TakeOver {
  readonly performed: readonly string[];
  readonly failed: string;
}

export type StepOutcome = 'passed' | 'failed' | 'no-verdict';

export function failedStepOutcome(cause: unknown): Exclude<StepOutcome, 'passed'> {
  if (isModelUnreachable(cause) || cause instanceof ActionHookError) return 'no-verdict';
  return isAgentError(cause) && cause.code === 'CANCELLED' ? 'no-verdict' : 'failed';
}

export interface ActReplayOptions {
  readonly runtime: AgentContext;
  readonly accounting: StepAccounting;
  readonly feed: ObservationFeed;
  readonly templates: readonly ParamTemplate[];
  readonly entry: ReplayEntry;
  readonly recording: StepRecording;
  readonly runner: CodeRunner;
  readonly tools: Readonly<Record<string, AgentTool>>;
  readonly machine: ReplayMachine;
  readonly step: Readonly<RecordedStep>;
  readonly reusableSummary: boolean;
  readonly hasExplicitTimeout: boolean;
}

export class ActReplay {
  private info: StepCacheInfo | undefined;
  private prefix: ReplayedPrefix | undefined;

  constructor(private readonly options: ActReplayOptions) {}

  get cacheInfo(): StepCacheInfo | undefined {
    return this.info;
  }

  get replayedPrefix(): ReplayedPrefix | undefined {
    return this.prefix;
  }

  async begin(): Promise<StepVerdict | undefined> {
    const { entry, machine, recording } = this.options;
    const lookup = await entry.read();
    recording.record(entry.records);
    if (lookup.status === 'miss') {
      machine.missed(entry.edited);
      this.info = entry.missed(lookup.reason, 0, lookup.detail);
      if (entry.cache.strict !== false) throw await entry.missingError(lookup);
      return undefined;
    }
    machine.found(entry.edited);
    this.replaying(true);
    try {
      return await this.replay(lookup.replay);
    } finally {
      this.replaying(false);
    }
  }

  async conclude(outcome: StepOutcome, summary: string | undefined, recordedBy: RecordedModel | undefined): Promise<void> {
    const { entry, machine, recording, step } = this.options;
    const { state } = machine;
    if (entry.cache.mode !== 'read-write') return;
    if (outcome === 'no-verdict') return;
    if (outcome === 'failed') {
      if (machine.send(['settle', false]) && machine.state.storeOp === 'evict') {
        this.decided(await entry.evict().catch((cause: unknown) => {
          this.note(`The recording was not deleted: ${errorMessage(cause)}`);
          return 'kept' as const;
        }));
      }
      return;
    }
    const recorded = state.replayHit || entry.edited ? undefined : recording.recorded();
    if (recorded !== undefined && recorded.body === undefined) {
      this.note(`Not recorded: ${recorded.why}.`);
    }
    const made = recorded?.body === undefined ? undefined : recorded;
    entry.cache.staged.push({
      step,
      settle: async (evidence) => {
        if (evidence === 'open') return state.replayHit ? 'kept' : 'unconfirmed';
        const proven = evidence === 'confirmed' && (state.replayHit || made !== undefined || !state.replayRan);
        machine.send(['settle', proven]);
        if (machine.state.storeOp === 'evict') return entry.evict();
        if (made === undefined) return this.unwritten(evidence);
        if (evidence !== 'confirmed') return 'unconfirmed';
        return entry.write({ ...made, summary: this.recordedSummary(made.body, summary), recordedBy });
      },
    });
  }

  private recordedSummary(body: string, summary: string | undefined): string {
    const called = Object.keys(this.options.tools).filter((name) => body.includes(`tools${memberOf(name)}(`));
    if (called.length > 0) return `${NO_SUMMARY}; a recording keeps no summary of a step that calls a project tool, so what ${called.map((name) => JSON.stringify(name)).join(', ')} returned is not in it`;
    return this.options.reusableSummary && summary !== undefined ? summary : NO_SUMMARY;
  }

  private note(text: string): void {
    this.info = this.info && { ...this.info, detail: this.options.entry.detail([this.info.detail, text].filter(Boolean).join(' ')) };
  }

  private unwritten(evidence: AttemptEvidence): CacheWrite {
    const { machine, entry } = this.options;
    if (machine.state.replayHit || entry.edited) return 'kept';
    return evidence === 'confirmed' ? 'not-recorded' : 'unconfirmed';
  }

  private decided(write: CacheWrite): void {
    this.options.entry.cache.staged.push({ step: this.options.step, settle: () => Promise.resolve(write) });
  }

  private replaying(active: boolean): void {
    this.options.runtime.steps.replaying(active);
    this.options.accounting.replaying(active);
  }

  private get remainingMs(): number {
    return Math.max(1, this.options.accounting.remainingMs());
  }

  private get waitsForStep(): boolean {
    return this.options.entry.cache.strict !== false && this.options.hasExplicitTimeout;
  }

  private get replayMs(): number {
    return this.waitsForStep ? this.remainingMs - Math.min(END_WAIT_RESERVE_MS, this.remainingMs / 2) : this.remainingMs;
  }

  private async replay({ recording, firstLine }: LoadedReplay): Promise<StepVerdict | undefined> {
    const { machine, entry, runtime } = this.options;
    const { config } = runtime;
    const total = recording.actions;
    const recordedBy = recording.recordedBy === undefined ? {} : { recordedBy: recording.recordedBy };
    const checksWithWaitFor = stepExpect.get(globalThis) === undefined;
    const timeouts: CodeTimeouts = {
      action: this.waitsForStep && checksWithWaitFor ? this.replayMs : Math.min(config.actionTimeout, MAX_TARGETED_ACTION_MS),
      assertion: this.waitsForStep ? this.replayMs : config.assertionTimeout,
    };
    const split = statementsOf(recording.body);
    const statements = entry.edited || entry.cache.strict !== false ? [{ code: recording.body }] : split;
    const elsewhere = await this.elsewhere(recording.route, split);
    if (elsewhere !== undefined) {
      machine.send(['scriptError']);
      return this.missed(total, elsewhere, recordedBy);
    }
    const digest = (text: string): string => alertDigest(text, this.options.templates);
    const expected = new Set([...recording.alerts ?? [], ...(entry.cache.settledAlerts ?? []).map(digest)]);
    const watch = new AlertWatch({ glance: (signal, settled) => this.options.feed.glance(signal, settled), expected, digest });
    const ran = await this.ran(this.run(statements, entry.edited ? [] : outcomeChecks(split), timeouts, watch));
    const alert = watch.unexpected;
    const known = [...recording.alerts ?? [], ...(alert === undefined ? [] : [digest(alert)])];
    const { block, thrown } = ran;
    const done = block.performed.length;
    const unknownAlert = alert === undefined ? undefined : unexpectedAlert(alert);
    const stopped = thrown === undefined ? unknownAlert ?? NOTHING_CHECKED : describeCodeError(thrown.cause, firstLine);
    const failure = unknownAlert === undefined || stopped.includes(unknownAlert) ? stopped : `${stopped}; ${unknownAlert}`;
    const proven = showsOutcome(block);
    if (thrown === undefined && alert === undefined && machine.complete(proven, block.moves > 0)) {
      if (!proven) return this.handOff('end-mismatch', ran, total, `the code ran to its end, but ${failure}`, recordedBy);
      this.info = { mode: 'self-finalized', replayedActions: done, totalActions: total, entry: entry.key, ...recordedBy };
      return { status: 'passed', summary: replaySummary(done, recording.summary) };
    }
    const detail = thrown === undefined ? unknownAlert ?? 'the recorded code changed nothing' : failure;
    if (machine.state.effect === 'none' && !block.servicesUsed) {
      machine.send(['scriptError']);
      this.keepScrolls(ran, recording);
      return this.missed(total, detail, recordedBy);
    }
    const taken = this.takeOver(ran, recording, known);
    if (taken === undefined) machine.send(['lock']);
    const stopReason = thrown === undefined ? 'end-mismatch' : 'action-failed';
    return this.handOff(block.uncertain === undefined ? stopReason : 'action-uncertain', ran, total, detail, recordedBy, taken);
  }

  private async elsewhere(route: string | undefined, statements: readonly Statement[]): Promise<string | undefined> {
    if (route === undefined || !startsOnScreen(statements.map(({ code }) => code))) return undefined;
    const { runtime, accounting, feed, templates } = this.options;
    const { config, engine } = runtime;
    const deadline = new Deadline(Math.min(config.actionTimeout, MAX_TARGETED_ACTION_MS, this.replayMs / 2));
    const clock = { remainingMs: () => deadline.remaining(), signal: accounting.signal };
    let now: string | undefined;
    do {
      try {
        const location = await feed.location(clock);
        now = location === undefined ? undefined : routeOf(location, engine.session.baseUrl?.basePath, templates);
      } catch (cause) {
        accounting.checkpoint(cause);
      }
      if (now !== undefined && isSameRoute(route, now)) return undefined;
      await sleep(Math.min(POLL_INTERVAL_MS, deadline.remaining()), accounting.signal);
    } while (!deadline.expired());
    return `the recording starts on ${route}, and the step started ${now === undefined ? 'on a screen with no location' : `on ${now}`}`;
  }

  private async run(statements: readonly Statement[], checks: readonly string[], timeouts: CodeTimeouts, watch: AlertWatch): Promise<ReplayRun> {
    const { machine, runner } = this.options;
    let ran = 0;
    let settled: ReplayRun['settled'] = { statements: 0, actions: 0, moves: 0 };
    const code = compileStatements(statements.map((statement) => statement.code));
    const outcome = checks.length === 0 ? undefined : compileCode(checks.join('\n'));
    const run = await runner.run(async (scope, block) => {
      const passed = (count: number): void => {
        block.signal.throwIfAborted();
        ran = count;
        if (block.pending.size === 0 && machine.send(['nextStatement'])) settled = { statements: count, actions: block.performed.length, moves: block.moves };
      };
      await code(scope, passed);
      passed(statements.length);
      await watch.look(block.signal);
    }, 'act', timeouts, this.replayMs, { alerts: watch, outcome });
    const { signal } = this.options.runtime.engine;
    if (run.thrown !== undefined && !signal.aborted) {
      await watch.lookWithin(signal, Math.min(FAILED_LOOK_MS, this.remainingMs / 2)).catch(() => undefined);
    }
    return { ...run, statements, ran, settled };
  }

  private takeOver({ block, statements, ran, settled }: ReplayRun, { actions: recordedActions, route }: ReplayRecording, alerts: readonly string[]): TakeOver | undefined {
    const { machine, recording, tools } = this.options;
    const failed = statements[ran];
    if (failed === undefined || settled.statements !== ran || block.servicesUsed || settled.actions >= recordedActions) return undefined;
    if (!actsFrom(statements, ran, (tool) => tools[tool]?.annotations.mutates !== false) || !machine.send(['takeOver'])) return undefined;
    if (block.moves > settled.moves) recording.refuse('a failed replay statement scrolled the page before stopping');
    const codes = statements.map(({ code }) => code);
    recording.resume(codes.slice(0, ran), codes.slice(ran), { actions: settled.actions, moved: settled.moves > 0, alerts, route });
    return { performed: block.performed.slice(0, settled.actions), failed: failed.code.trim() };
  }

  private keepScrolls({ block, statements, settled }: ReplayRun, { alerts = [], route }: ReplayRecording): void {
    if (block.moves > settled.moves) {
      this.options.recording.refuse('a failed replay statement scrolled the page before stopping');
      return;
    }
    if (settled.moves === 0) return;
    const codes = statements.map(({ code }) => code);
    this.options.recording.resume(codes.slice(0, settled.statements), codes.slice(settled.statements), { actions: settled.actions, moved: true, alerts, route });
  }

  private async ran(running: Promise<ReplayRun>): Promise<ReplayRun> {
    const ran = await running;
    const { accounting } = this.options;
    if (accounting.hardStop !== undefined) throw accounting.hardStop;
    if (ran.thrown !== undefined && isRuntimeHardStop(ran.thrown.cause)) throw ran.thrown.cause;
    accounting.checkpoint(ran.thrown?.cause);
    return ran;
  }

  private missed(total: number, detail: string, recordedBy: Pick<StepCacheInfo, 'recordedBy'>): undefined {
    const { entry } = this.options;
    this.info = { ...entry.missed('action-failed', total, detail), ...recordedBy };
    if (entry.cache.strict !== false) throw entry.staleError('action-failed', entry.detail(detail));
    return undefined;
  }

  private handOff(
    stopReason: ReplayedPrefix['stopReason'],
    { block }: ReplayRun,
    total: number,
    detail: string,
    recordedBy: Pick<StepCacheInfo, 'recordedBy'>,
    taken?: TakeOver,
  ): undefined {
    const { entry } = this.options;
    const replayedActions = taken?.performed ?? [...block.performed];
    this.prefix = {
      replayedActions,
      totalActions: total,
      stopReason,
      detail: entry.detail(detail),
      ...(block.uncertain === undefined ? {} : { uncertainAction: block.uncertain }),
      ...(taken === undefined ? {} : { failedCode: entry.detail(taken.failed) }),
    };
    this.info = { ...entry.missed(stopReason, total, detail), ...recordedBy, mode: 'agent-concluded', replayedActions: replayedActions.length };
    if (entry.cache.strict !== false) {
      this.info = { ...this.info, mode: 'missed' };
      throw entry.staleError(stopReason, entry.detail(detail));
    }
    return undefined;
  }
}

const FAILED_LOOK_MS = 5_000;
const END_WAIT_RESERVE_MS = 250;
const NOTHING_CHECKED = 'no expect ran after its last action, so nothing shows that the step worked';
const NO_SUMMARY = 'step passed';
const REPLAY_NOTICE_START = 'replayed ';
const RECORDED_VERDICT_SEPARATOR = '; recorded verdict: ';

function replaySummary(executed: number, recorded: string): string {
  return `${REPLAY_NOTICE_START}${String(executed)} recorded ${executed === 1 ? 'action' : 'actions'} with no model call${RECORDED_VERDICT_SEPARATOR}${recorded}`;
}

export function recordedVerdictOf(summary: string): string {
  if (!summary.startsWith(REPLAY_NOTICE_START)) return summary;
  const at = summary.indexOf(RECORDED_VERDICT_SEPARATOR);
  return at === -1 ? summary : summary.slice(at + RECORDED_VERDICT_SEPARATOR.length);
}
