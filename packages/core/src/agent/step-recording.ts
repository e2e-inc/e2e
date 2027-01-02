import { isDeepStrictEqual } from 'node:util';
import { asEngineError, errorMessage } from '../internal/errors.ts';
import type { AgentTool, JsonValue } from '../types.ts';
import { alertDigest } from './alert-watch.ts';
import { readChecks, type ReplayCheck } from '../cache/checks.ts';
import type { ProjectToolCall } from './action-dispatcher.ts';
import type { FillSource, RecordableAction } from './actions.ts';
import { showsOutcome, stepExpect, type CodeRunner } from './code-run.ts';
import { codeContainsSecret, compileCode, describeCodeError } from './code-source.ts';
import { isCheck, startsOnScreen } from './code-statements.ts';
import { checkMismatch, compileCheck, heldAlready, provesPresence } from './compile-checks.ts';
import { compileAction, compileTool, spellWithParams, type Compiled } from './compile-replay.ts';
import { derivedJoinReason, derivedReason, type DerivedReason } from './derived.ts';
import { AgentError } from './error.ts';
import type { StepVerdict } from './executor.ts';
import type { AgentContext } from './invocation.ts';
import { findFrameLocator, findLocator, isMinted, liveProber, nodeQueries, seenProber, seenTarget, wholeTextReader, type FoundLocator, type LineQuery, type LocatorSearch, type SeenTarget } from './locator-code.ts';
import type { SemanticAgentObservation } from './observation.ts';
import type { ObservationFeed, Resolved } from './observation-feed.ts';
import type { ReplayMachine, ReplayPort } from './replay-machine.ts';
import type { StepAccounting } from './step-accounting.ts';
import { routeOf } from './start-route.ts';
import { ambiguousTemplates, fixedTexts, paramExpression, spelledParam, type ParamTemplate } from './step-params.ts';
import { parseToolInput } from './tool.ts';

const CHECK_CALL_MS = 3_000;
const MAX_TYPED_RUN = 12;
const MAX_TOOL_TEXTS = 4_096;
const MAX_TOOL_VALUES = 50_000;
const MAX_INPUT_CHARS = 16_384;
const SMALL_NUMBER = 1_000;
const MIN_URL_DIGITS = 4;
const MIN_CODE_DIGITS = 4;
const LIVE_TRIES = 10;
const DOM_PLATFORMS: ReadonlySet<string> = new Set(['web', 'electron']);

const DERIVED_FROM: Readonly<Record<DerivedReason, string>> = {
  'whole-node': 'which the screen or a tool showed, and it can differ on the next run',
  'minted-token': 'which was made during this run, and it differs on the next one',
  pixels: 'which may come from a screenshot, and it can differ on the next run',
};

export interface StepRecordingOptions {
  readonly runtime: AgentContext;
  readonly accounting: StepAccounting;
  readonly feed: ObservationFeed;
  readonly machine: ReplayMachine;
  readonly runner: CodeRunner;
  readonly instruction: string;
  readonly params: Readonly<Record<string, JsonValue>> | undefined;
  readonly templates: readonly ParamTemplate[];
  readonly tools: Readonly<Record<string, AgentTool>>;
}

export type ToolInput = { readonly input: unknown } | { readonly why: string };

export type RecordedCode = { readonly body: string; readonly actions: number; readonly alerts: readonly string[]; readonly route?: string } | { readonly body?: undefined; readonly why: string };

interface ResumedRecording {
  readonly actions: number;
  readonly moved: boolean;
  readonly alerts: readonly string[];
  readonly route: string | undefined;
}

export class StepRecording {
  private wanted = false;
  private why: string | undefined;
  private lines: string[] = [];
  private checks: readonly string[] = [];
  private actions = 0;
  private moved = false;
  private provenChecks: readonly string[] = [];
  private before: SemanticAgentObservation | 'unseen' | undefined;
  private opening: SemanticAgentObservation | undefined;
  private preFirstAction: SemanticAgentObservation | undefined;
  private correcting = false;
  private typed: string[] = [];
  private readonly toolTexts = new Set<string>();
  private alerts: readonly string[] = [];
  private start: { readonly route: string | undefined } | undefined;
  private readonly fixed: readonly string[];
  private readonly ambiguous: ReadonlySet<ParamTemplate>;
  private readonly spell;

  constructor(private readonly options: StepRecordingOptions) {
    this.fixed = fixedTexts(options.templates, options.params);
    this.ambiguous = ambiguousTemplates(options.templates, [options.instruction, ...this.fixed]);
    this.spell = spellWithParams(options.templates, this.ambiguous);
  }

  record(wanted: boolean): void {
    this.wanted = wanted;
  }

  resume(prefix: readonly string[], rest: readonly string[], { actions, moved, alerts, route }: ResumedRecording): void {
    this.alerts = alerts;
    this.start = { route };
    this.provenChecks = rest.map((code) => code.trim()).filter((code) => isCheck(code));
    this.lines = prefix.map((code) => code.trim()).filter((code) => code !== '');
    this.actions = actions;
    this.moved = moved;
  }

  observed(): void {
    const { latest } = this.options.feed;
    if (this.opening === undefined && latest?.kind === 'semantic') this.opening = latest;
  }

  starts(): void {
    const { feed, runtime, templates } = this.options;
    const { latest } = feed;
    this.start ??= { route: latest?.location === undefined ? undefined : routeOf(latest.location, runtime.engine.session.baseUrl?.basePath, templates) };
    this.before ??= latest?.kind === 'semantic' ? latest : 'unseen';
  }

  get active(): boolean {
    const { phase } = this.options.machine.state;
    return this.wanted && this.why === undefined && (phase === 'live' || phase === 'executing');
  }

  get onlyLooks(): boolean {
    return this.correcting || this.options.machine.state.phase === 'verifyOnly';
  }

  refuse(why: string): void {
    this.why ??= why;
  }

  async dispatch<T>(port: ReplayPort, name: string, run: () => Promise<T>, isUnsent: (cause: unknown) => boolean): Promise<T> {
    const { machine } = this.options;
    if (!this.open()) throw new AgentError('POLICY_DENIED', `${name} was refused: this step's actions may already have gone through, so it can only look now`);
    if (this.lines.length === 0 && this.options.feed.latest?.kind === 'semantic') {
      this.preFirstAction = this.options.feed.latest;
    }
    machine.send(['arm', port]);
    machine.send(['dispatch', port]);
    try {
      const value = await run();
      machine.send(['result', true]);
      return value;
    } catch (cause) {
      if (port === 'screen') {
        machine.send(['reject']);
        if (!isUnsent(cause)) this.refuse('an action failed after it may have changed the screen');
      } else {
        machine.send(isUnsent(cause) ? ['reject'] : ['result', false]);
      }
      throw cause;
    }
  }

  async locate({ node, observation }: Resolved): Promise<FoundLocator | undefined> {
    if (!this.active) return undefined;
    const target = seenTarget(node.ref.id, observation);
    if (target === undefined) return { reason: 'the node is not on the screen' };
    const byTestId = node.testId === undefined || isMinted(node.testId) ? [] : [{ testId: node.testId }];
    return this.find(target, [...byTestId, ...nodeQueries(node)], observation.truncated, { inOwnRow: true });
  }

  acted(action: RecordableAction): void {
    if (action.name === 'scrollTo' || action.name === 'scrollUntil') this.moved = true;
    if (!this.active) return;
    if (this.lines.length === 0 && isBareAction(action)) {
      const ready = this.appearedReadyWait();
      if (ready !== undefined) this.lines.push(ready);
    }
    const derived = this.derivedInput(action);
    this.add(derived === undefined ? compileAction(action, this.spell) : { why: derived }, 1);
  }

  private appearedReadyWait(): string | undefined {
    const { opening, preFirstAction } = this;
    if (opening === undefined || preFirstAction === undefined || preFirstAction.revision === opening.revision) return undefined;
    const beforeTestIds = new Set([...opening.nodes.values()].map((node) => node.testId).filter((id): id is string => id !== undefined));
    const counts = new Map<string, number>();
    for (const node of preFirstAction.nodes.values()) {
      if (node.states?.hidden === true || node.testId === undefined) continue;
      counts.set(node.testId, (counts.get(node.testId) ?? 0) + 1);
    }
    for (const [id, count] of counts) {
      if (count !== 1 || beforeTestIds.has(id) || isMinted(id)) continue;
      const locator = `screen.getByTestId(${this.spell(id)})`;
      return stepExpect.get(globalThis) === undefined ? `await ${locator}.waitFor();` : `await expect(${locator}).toBeVisible();`;
    }
    return undefined;
  }

  toolFailed(cause: unknown): void {
    this.note([errorMessage(cause)]);
  }

  async takeInput(call: ProjectToolCall): Promise<ToolInput | undefined> {
    if (!this.active) return undefined;
    const { name, sent } = call;
    const tool = this.options.tools[name];
    if (!('input' in call)) return { why: ranItself(name) };
    if (tool === undefined) return { why: `a replay cannot call the tool ${name}` };
    const given = sent === undefined ? call.input : sent.input;
    const input = given === undefined ? {} : snapshot(given);
    if (input === undefined) return { why: `the input of ${name} is not plain JSON a file can hold` };
    if (sent !== undefined) return { input };
    const again = await parseToolInput(name, tool, structuredClone(input)).catch(() => undefined);
    return isDeepStrictEqual(again, given ?? {}) ? { input } : { why: `the schema of ${name} changed its input before the runner saw it` };
  }

  ranTool(call: ProjectToolCall, given: ToolInput | undefined, output: unknown): void {
    if (!this.active) return;
    this.typed = call.mutates ? [] : this.typed;
    const texts = [...plainTexts(output, true)];
    const compiled = this.toolCode(call.name, given ?? { why: ranItself(call.name) }, output, texts);
    this.note(texts);
    this.add(compiled, call.mutates ? 1 : 0);
  }

  recordChecks(proposal: unknown): readonly ReplayCheck[] | string {
    const checks = this.checksOf(proposal);
    this.correcting = typeof checks === 'string';
    return checks;
  }

  private checksOf(proposal: unknown): readonly ReplayCheck[] | string {
    if (!this.active || this.lines.length === 0) return readChecks(proposal) ?? [];
    let problem = '';
    const checks = readChecks(proposal, (found) => {
      problem ||= found;
    });
    if (checks === undefined) return `verify${problem}`;
    const screen = this.options.feed.latest;
    if (screen?.kind !== 'semantic') return 'no accessibility tree of the screen is available';
    for (const [index, check] of checks.entries()) {
      const mismatch = checkMismatch(check, screen);
      if (mismatch !== undefined) return `verify[${String(index)}] ${mismatch}`;
    }
    return checks.some(provesPresence) ? checks : 'verify needs a check of something the screen shows, since a blank screen also passes hidden and a count of 0';
  }

  async conclude(verdict: StepVerdict): Promise<StepVerdict> {
    const { machine } = this.options;
    if (machine.ended) return verdict;
    if (machine.state.phase === 'verifyOnly') return this.adjudicated(verdict);
    if (verdict.status !== 'passed') {
      machine.endUnproven();
      return verdict;
    }
    const proven = await this.proves(verdict.verify);
    if (machine.state.phase === 'live' && (machine.state.effect === 'confirmed' || this.moved)) this.open();
    if (!machine.complete(proven, this.moved)) machine.endUnproven();
    else if (!proven) machine.send(['adjudicate', true]);
    return verdict;
  }

  recorded(): RecordedCode {
    const { runtime, machine, templates } = this.options;
    if (!this.wanted) return { why: 'this run keeps no recordings' };
    if (this.why !== undefined) return { why: this.why };
    if (this.lines.length === 0) return { why: 'the step took no action' };
    if (!machine.state.staged) return { why: 'no check showed its outcome' };
    const body = [...this.lines, ...this.checks].join('\n');
    if (codeContainsSecret(body, runtime.redact)) return { why: 'the code holds a secret value' };
    const spelled = spelledParam(body, templates, this.fixed);
    if (spelled !== undefined) return { why: this.spelledWhy(spelled) };
    const { shownAlerts } = this.options.feed;
    const unlisted = shownAlerts.find(({ listed }) => !listed);
    if (unlisted !== undefined) return { why: `the screen was too long to show the agent this alert: ${JSON.stringify(unlisted.text)}` };
    const shown = shownAlerts.map(({ text }) => alertDigest(text, templates));
    const route = startsOnScreen(this.lines) ? this.start?.route : undefined;
    return { body, actions: this.actions, alerts: [...new Set([...this.alerts, ...shown])].toSorted(), ...(route === undefined ? {} : { route }) };
  }

  private spelledWhy(spelled: ParamTemplate): string {
    const param = paramExpression(spelled.pointer);
    return this.ambiguous.has(spelled) ? `the value of ${param} is also fixed text or another param, so nothing tells which of them the code needs` : `the code spells out ${param}`;
  }

  private note(texts: readonly string[]): void {
    for (const text of texts) if (this.toolTexts.size < MAX_TOOL_TEXTS) this.toolTexts.add(text);
  }

  private open(): boolean {
    const { machine } = this.options;
    if (machine.state.phase === 'executing') machine.send(['endAction']);
    return machine.send(['startAction']);
  }

  private add(compiled: Compiled, actions: number): void {
    if ('why' in compiled) return this.refuse(compiled.why);
    this.lines.push(compiled.code);
    this.actions += actions;
  }

  private adjudicated(verdict: StepVerdict): StepVerdict {
    const { machine } = this.options;
    machine.send(['adjudicate', verdict.status === 'passed']);
    if (verdict.status !== 'passed' || machine.state.phase === 'passed') return verdict;
    const why = machine.state.effect === 'unknown'
      ? 'an action may or may not have gone through, so the step is not repeated and its outcome is not trusted'
      : `the cached replay stopped partway, after ${machine.state.effect === 'none' ? 'it used services' : 'some of its actions went through'}`;
    return { status: 'failed', errorCode: 'ACTION_FAILED', summary: `${why}. The screen afterwards: ${verdict.summary}` };
  }

  private async proves(verify: readonly ReplayCheck[] | undefined): Promise<boolean> {
    if (!this.active || this.lines.length === 0) return false;
    if (verify === undefined || verify.length === 0) {
      this.refuse('the agent named no check of its outcome');
      return false;
    }
    const why = await this.runChecks(verify);
    if (why !== undefined) this.refuse(why);
    return why === undefined;
  }

  private async runChecks(verify: readonly ReplayCheck[]): Promise<string | undefined> {
    const { feed, runtime, accounting, runner } = this.options;
    const screen = feed.latest;
    if (screen?.kind !== 'semantic') return 'its last screen has no accessibility tree';
    if (!verify.some(provesPresence)) return 'its checks name nothing the screen shows, and a blank screen passes them too';
    const checks: string[] = [];
    try {
      for (const check of verify) {
        const compiled = await compileCheck(check, screen, (target, queries, onlyQueries) => this.find(target, queries, screen.truncated, { onlyQueries }), this.spell, stepExpect.get(globalThis) !== undefined);
        if ('why' in compiled) return compiled.why;
        checks.push(compiled.code);
      }
      this.checks = [...new Set(checks)];
      const { before, provenChecks } = this;
      const provedBefore = provenChecks.length > 0 && provenChecks.every((code) => checks.includes(code));
      if (!provedBefore && typeof before === 'object' && verify.every((check) => heldAlready(check, before, screen))) return 'its checks already held before the step acted';
      const run = compileCode(this.checks.join('\n'));
      const { actionTimeout, assertionTimeout } = runtime.config;
      const timeouts = { action: Math.min(actionTimeout, CHECK_CALL_MS), assertion: Math.min(assertionTimeout, CHECK_CALL_MS) };
      const { block, thrown } = await runner.run((scope) => run(scope), 'read', timeouts, Math.max(1, Math.min(accounting.remainingMs(), CHECK_CALL_MS * (this.checks.length + 1))));
      if (thrown !== undefined) return `its check did not pass on the screen the step ended on: ${runtime.redact(describeCodeError(thrown.cause))}`;
      return showsOutcome(block) ? undefined : 'no check showed its outcome';
    } catch (cause) {
      return `its check could not run: ${runtime.redact(describeCodeError(cause))}`;
    }
  }

  private async find(target: SeenTarget, queries: readonly LineQuery[], truncated: boolean, { onlyQueries, inOwnRow = false }: { readonly onlyQueries?: boolean | undefined; readonly inOwnRow?: boolean } = {}): Promise<FoundLocator> {
    const { runtime, templates } = this.options;
    const { redact } = runtime;
    const search: Omit<LocatorSearch, 'probe'> = {
      redact,
      queries,
      ...(onlyQueries === true ? { onlyQueries: true } : {}),
      spell: this.spell,
      avoid: (text) => text.includes('<secret:') || spelledParam(this.spell(text), templates, this.fixed) !== undefined,
    };
    const framed = (target.node.framePath?.length ?? 0) > 0;
    const dom = DOM_PLATFORMS.has(runtime.target.platform);
    if (!framed && !truncated) {
      const seen = await findLocator(target, { ...search, probe: seenProber(dom), textOnly: dom, ...(inOwnRow ? { ownRow: 'require' } : {}) });
      if (!('reason' in seen)) return seen;
    }
    const resolveLive = (expression: Parameters<LocatorSearch['probe']>[0]) => runtime.engine.forAgent().readAllNow(expression);
    const live: LocatorSearch = { ...search, probe: liveProber(resolveLive, redact), textOnly: dom, ...(inOwnRow ? { ownRow: 'prefer' } : {}), ...(dom ? { wholeText: wholeTextReader(resolveLive, redact) } : { tries: LIVE_TRIES }) };
    try {
      return framed ? await findFrameLocator(target, live, resolveLive) : await findLocator(target, live);
    } catch (cause) {
      this.options.accounting.checkpoint(cause);
      return { reason: asEngineError(cause)?.message ?? String(cause) };
    }
  }

  private derivedInput(action: RecordableAction): string | undefined {
    if (action.name === 'navigate') {
      const parts = [action.url, ...action.url.split(/[/?&=#]/u)].filter((part) => part.replace(/\D/gu, '').length >= MIN_URL_DIGITS);
      return this.derived('it opened an address', parts);
    }
    if (action.name === 'select') {
      const parts = [action.value, ...action.value.split(/\s+/u)].filter((part) => part.replace(/\D/gu, '').length >= MIN_CODE_DIGITS);
      const why = this.derived('it selected a value', parts);
      if (why !== undefined) return why;
    }
    const typed = typedBy(action);
    if (typed === undefined || typed.kind !== 'literal') {
      if (!keepsTypedRun(action)) this.typed = [];
      return undefined;
    }
    const { feed, instruction, params } = this.options;
    const focused = feed.oneTimeCodeShown ? 'one-time-code' : undefined;
    const inputPurpose = action.name === 'type' || action.name === 'press' ? action.node.inputPurpose : focused;
    const reason = derivedReason(typed.value, instruction, params, { shown: this.shown(), pixels: feed.pixelsShown, inputPurpose });
    this.typed = [...this.typed, typed.value].slice(-MAX_TYPED_RUN);
    const joined = this.typed.slice(0, -1).map((_, start) => derivedJoinReason(this.typed.slice(start).join(''), instruction, params, { shown: this.shown() }));
    const found = reason ?? joined.find((each) => each !== undefined);
    return found === undefined ? undefined : `it typed a value ${DERIVED_FROM[found]}`;
  }

  private toolCode(name: string, given: ToolInput, output: unknown, texts: readonly string[]): Compiled {
    const { runtime } = this.options;
    if ('why' in given) return given;
    const { input } = given;
    if (typeof output === 'object' && output !== null && Symbol.asyncIterator in output) return { why: `${name} streams its result` };
    if ([...texts, ...plainTexts(input, true)].some((text) => runtime.redact(text) !== text || text.includes('<secret:'))) return { why: `${name} was given or returned a secret` };
    const words = [...plainTexts(input)].filter((word) => !/^-?\d+$/u.test(word) || Math.abs(Number(word)) >= SMALL_NUMBER);
    const why = this.derived(`it gave ${name} a value`, words);
    if (why !== undefined) return { why };
    const sent = [...plainTexts(input)];
    const twice = this.options.templates.find(({ value }) => sent.indexOf(value) !== sent.lastIndexOf(value));
    if (twice !== undefined) return { why: `it gave ${name} the value of ${paramExpression(twice.pointer)} twice, and nothing tells whether both stand for the param` };
    return { code: compileTool(name, input, this.spell) };
  }

  private derived(what: string, values: readonly string[]): string | undefined {
    const { feed, instruction, params } = this.options;
    for (const value of values) {
      const reason = derivedReason(value, instruction, params, { shown: this.shown(), pixels: feed.pixelsShown });
      if (reason !== undefined) return `${what} ${DERIVED_FROM[reason]}`;
    }
    return undefined;
  }

  private *shown(): Generator<string> {
    yield* this.options.feed.shownTexts;
    yield* this.toolTexts;
  }
}

export function ranItself(tool: string): string {
  return `the agent ran ${tool} itself, and the runner does not know what it was given`;
}

function typedBy(action: RecordableAction): FillSource | undefined {
  if (action.name === 'type' || action.name === 'typeText') return action.source;
  if ((action.name === 'press' || action.name === 'pressKey') && [...action.key].length === 1) return { kind: 'literal', value: action.key };
  return undefined;
}

function isBareAction(action: RecordableAction): boolean {
  return action.name === 'swipeAt' || action.name === 'tapAt' || (action.name === 'scroll' && action.node === undefined);
}

const KEEPS_TYPED_RUN: ReadonlySet<RecordableAction['name']> = new Set(['tap', 'tapAt', 'hover', 'hoverAt', 'scrollTo']);

function keepsTypedRun(action: RecordableAction): boolean {
  if (KEEPS_TYPED_RUN.has(action.name)) return true;
  return (action.name === 'press' || action.name === 'pressKey') && action.key === 'Tab';
}

function snapshot(input: unknown): unknown {
  try {
    const text = JSON.stringify(input);
    if (text === undefined || text.length > MAX_INPUT_CHARS) return undefined;
    const json: unknown = JSON.parse(text);
    return isDeepStrictEqual(input, json) ? json : undefined;
  } catch {
    return undefined;
  }
}

function jsonOf(value: object): unknown {
  try {
    return JSON.parse(JSON.stringify(value) ?? 'null');
  } catch {
    return undefined;
  }
}

function* plainTexts(value: unknown, keys = false): Generator<string> {
  const pending: unknown[] = [value];
  const seen = new Set<unknown>();
  while (pending.length > 0 && seen.size < MAX_TOOL_VALUES) {
    const next = pending.pop();
    if (typeof next === 'string' || typeof next === 'number') yield String(next);
    if (typeof next !== 'object' || next === null || ArrayBuffer.isView(next) || seen.has(next)) continue;
    seen.add(next);
    if ('toJSON' in next && typeof next.toJSON === 'function') pending.push(jsonOf(next));
    if (keys && !Array.isArray(next)) yield* Object.keys(next);
    pending.push(...(Object.values(next) as unknown[]));
  }
}
