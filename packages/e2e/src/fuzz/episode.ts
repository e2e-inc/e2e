import { createActionSession } from '@e2e-dev/core/lib/agent/action-session';
import { isAgentError } from '@e2e-dev/core/lib/agent/error';
import type { ExecutorActions } from '@e2e-dev/core/lib/agent/executor';
import type { AgentContext } from '@e2e-dev/core/lib/agent/invocation';
import type { SemanticAgentObservation } from '@e2e-dev/core/lib/agent/observation';
import { appNavigation } from '@e2e-dev/core/lib/cache/route';
import { MAX_TRACE_INPUT_CHARS } from '@e2e-dev/core/lib/cache/trace';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { cancelledError, type Deadline, withAbort } from '@e2e-dev/core/lib/internal/time';
import { actionLine } from './codegen.ts';
import { allowedUrl, type Explorer } from './explorer.ts';
import { InvariantChecks } from './invariants.ts';
import { replayCandidate } from './replay.ts';
import type { FuzzAction, FuzzCandidate, FuzzFailure, FuzzFixtures, FuzzOptions, WebScreen } from './types.ts';

export interface ExplorationSession {
  readonly runtime: AgentContext;
  readonly fixtures: FuzzFixtures;
  readonly explorer: Explorer;
  readonly options: FuzzOptions;
  readonly url: string;
}

type Plan =
  | { readonly recorded: readonly FuzzAction[]; readonly shrinking?: Deadline }
  | {
      readonly steps: number;
      readonly deadline: Deadline;
      readonly guide: (candidates: readonly FuzzCandidate[], step: number) => Promise<FuzzAction | undefined>;
    };

export interface Episode {
  readonly actions: readonly FuzzAction[];
  readonly lines: readonly string[];
  readonly failure?: FuzzFailure;
  readonly stopped?: string;
}

function dispatch(actions: ExecutorActions, { action, id }: FuzzCandidate): Promise<void> {
  switch (action.kind) {
    case 'tap': return actions.tap({ id: id! });
    case 'fill': return actions.type({ id: id! }, action.value);
    case 'select': return actions.select({ id: id! }, action.value);
    case 'scroll': return actions.scroll(action.direction);
    case 'navigate': return actions.navigate(action.url);
    case 'back': return actions.back();
  }
}

export function recordedAction(action: FuzzAction, appOrigin: string | undefined): FuzzAction {
  return action.kind === 'navigate' ? { kind: 'navigate', url: appNavigation(action.url, appOrigin) } : action;
}

async function historyIndex(screen: WebScreen): Promise<number | undefined> {
  const index = await screen.evaluate?.('window.navigation?.currentEntry?.index ?? null');
  return typeof index === 'number' && index >= 0 ? index : undefined;
}

export async function play({ runtime, fixtures, options, explorer, url }: ExplorationSession, plan: Plan): Promise<Episode> {
  const { engine } = runtime;
  const { session } = engine;
  const base = session.baseUrl;
  const start = URL.parse(url, base?.href);
  if (!start || !allowedUrl(start.href, start.origin, options.start ? undefined : options.allow)) {
    throw new ConfigurationError('INVALID_APP_URL', 'Start exploration on an allowed HTTP or HTTPS page without credentials');
  }
  const checks = new InvariantChecks(options.invariants ?? {}, fixtures, runtime);
  const { context, accounting, feed } = createActionSession(runtime, { timeoutMs: 0 });
  const actions: FuzzAction[] = [];
  const lines: string[] = [];
  const history = new Map<number, string>();
  const outside = (page: SemanticAgentObservation) =>
    !allowedUrl(page.location!, start.origin, options.allow) || (page.tabs?.count ?? 1) > 1;
  const outOfScope = { actions, lines, stopped: 'the page left the allowed URLs or opened another tab' };
  const observe = async (settle: boolean): Promise<SemanticAgentObservation> => {
    const page = await feed.look(settle ? 'held-still' : 'raw');
    if (page.kind !== 'semantic' || !page.location) {
      throw new ConfigurationError('UNSUPPORTED_CAPABILITY', 'Exploration needs a semantic page snapshot with a URL');
    }
    return page;
  };

  try {
    if (options.start) await withAbort(Promise.resolve(options.start(fixtures)), engine.signal, cancelledError);
    else await fixtures.screen.navigate(start.href);
    let page = await observe(true);
    let expectedBackUrl: string | undefined;
    let fallbackIndex = 0;
    for (;;) {
      if (outside(page)) return outOfScope;
      const failure = await checks.check(page, expectedBackUrl);
      if (failure) return { actions, lines, failure };
      if (checks.needsRefresh || options.invariants?.custom) {
        page = await observe(false);
        if (outside(page)) return outOfScope;
      }
      const index = actions.length;
      const replay = 'recorded' in plan;
      if (replay ? index >= plan.recorded.length : index >= plan.steps || plan.deadline.expired()) break;
      if (replay && plan.shrinking?.expired()) break;
      const position = await historyIndex(fixtures.screen) ?? fallbackIndex;
      history.set(position, page.location!);
      const back = history.get(position - 1);
      let candidates = explorer.candidates(page, session.verbs, back !== undefined);
      if (!candidates.length && !replay) {
        if (index > 0) break;
        return { actions, lines, stopped: 'no available actions' };
      }
      const recorded = replay ? plan.recorded[index]! : await plan.guide(candidates, index);
      if (recorded && !replay) {
        page = await observe(false);
        if (outside(page)) return outOfScope;
        candidates = explorer.candidates(page, session.verbs, back !== undefined);
      }
      if (!replay && plan.deadline.expired()) break;
      const candidate = recorded
        ? replayCandidate(recorded, page, candidates, base?.origin)
        : explorer.choose(candidates);
      if (!candidate) return { actions, lines, stopped: `action ${index + 1} is no longer available` };

      const { action } = candidate;
      if ('value' in action && (action.value.length > MAX_TRACE_INPUT_CHARS || runtime.redact(action.value) !== action.value)) {
        throw new ConfigurationError('INVALID_ARGUMENT', `Fuzz inputs must fit in ${MAX_TRACE_INPUT_CHARS} characters and cannot contain registered secrets`);
      }
      if (replay && plan.shrinking) {
        const line = await actionLine(runtime, page, candidate);
        if (line) lines.push(line);
      }
      const previous = page.location;
      expectedBackUrl = action.kind === 'back' ? back : undefined;
      actions.push(recordedAction(action, base?.origin));
      try {
        page = await runtime.steps.run('screen', `fuzz.${action.kind}`, candidate.label, async () => {
          checks.beginAction();
          await dispatch(context.actions, candidate);
          return observe(action.kind === 'tap' || action.kind === 'back' || action.kind === 'navigate');
        });
        if (action.kind === 'back') fallbackIndex--;
        if (previous !== page.location && (action.kind === 'navigate' || (action.kind === 'tap' && action.target.role === 'link'))) {
          fallbackIndex++;
        }
      } catch (cause) {
        if (checks.crash(cause) || !isAgentError(cause) || !['LOCATOR_NOT_FOUND', 'LOCATOR_AMBIGUOUS', 'ACTION_FAILED'].includes(cause.code)) throw cause;
        if (expectedBackUrl && options.invariants?.backGoesBack) {
          const failedBack = await checks.check(await observe(false), expectedBackUrl);
          if (failedBack) return { actions, lines, failure: failedBack };
        }
        actions.pop();
        return { actions, lines, stopped: `action ${index + 1} failed: ${cause.message}` };
      }
    }
    return { actions, lines };
  } catch (cause) {
    const failure = checks.crash(cause);
    if (failure) return { actions, lines, failure };
    throw cause;
  } finally {
    checks.close();
    accounting.close();
  }
}
