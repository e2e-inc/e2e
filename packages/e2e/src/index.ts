import { requireRelative } from './internal/lazy-module.ts';
import type { Report1Document } from './report/build.ts';
import type { MarkdownReportOptions } from './report/markdown.ts';

export { afterAll, afterEach, beforeAll, beforeEach, createTest, describe, test } from './collect/registry.ts';
export { defineConfig, defineService } from './config/define.ts';
export { server } from './config/server.ts';
export { expect } from './expect/index.ts';
export { credentials, secrets } from '@e2e-dev/core/lib/secrets';
export { unique } from '@e2e-dev/core/lib/params';
export { AgentError, isAgentError } from '@e2e-dev/core/lib/agent/error';
export type { MarkdownReportOptions } from './report/markdown.ts';

/** Renders the run as one markdown page: a pull request comment body, a job summary, or `summary.md`. */
export function renderMarkdownReport(report: Report1Document, options: MarkdownReportOptions = {}): string {
  const { renderMarkdownReport: render } = requireRelative(import.meta.url, './report/markdown') as typeof import('./report/markdown.ts');
  return render(report, options);
}

/**
 * The rerun folded into the run it selected from. A result the rerun has
 * under the same id is folded with it; a test the rerun left out keeps what
 * the run before said, or what the rerun carries for it when an earlier run
 * left it owed (`run.carried`), and so do the serial groups those results'
 * attempts live on. Results the rerun has no id for at all, the further
 * repeats of a `--repeat-each` first pass a plain rerun ran once, fold into
 * the rerun's first result of that test, or stay as carried rows when the
 * rerun left the test out. A run before of another project leaves the rerun
 * as it is. The outcome is the rerun's unless a carried result failed, as a
 * test another filter kept out of the rerun can have, or the rerun carries
 * a test it owed and never ran, a failure limit's skip among them, or a
 * suite hook failure whose scope it did not run again (`run.carried`). Then
 * the fold fails, except that a blocked rerun stays blocked if every failure
 * is blockable and there are no run errors or carried skips for tests the
 * run still owes. A test interrupted on the first pass reached no verdict,
 * so carrying it leaves the outcome alone, and
 * the fold does not read as a pass. The first run's start time and shard
 * (or that it had none) are kept, and so is each row that run gave another
 * shard. A failure of one of those tests appears as a run error. The duration
 * and usage add up both runs. The rerun takes the previous filter records
 * and the change they judged, since the rows
 * those filters left out are the run before's too. `lastRun` may itself be a
 * fold, which is how the runner chains reruns: its rows then hold every
 * attempt so far, and they win over the rows the rerun carries. A target
 * the rerun made no attempt on, as when it left the target out, keeps the
 * run before's `appIdentity`, so a later rerun still sees that its app
 * changed. An
 * `e2e explore` run before leaves the rerun as it is. So does one that ran a
 * target against another app than the rerun did, except that the rerun drops
 * the rows it carried from that run, so a later rerun cannot fold them in.
 */
export function foldLastRun(current: Report1Document, lastRun: Report1Document): Report1Document {
  const { foldLastRun: fold } = requireRelative(import.meta.url, './report/fold') as typeof import('./report/fold.ts');
  return fold(current, lastRun);
}

export type * from '@e2e-dev/core/lib/types';
export type * from './types/artifacts.ts';
export type { RecordingMode, ExpectConfig, Target, ProjectConfig } from './types/project.ts';
export type { LaunchFixture, TestContext as Context, TestLaunchOptions, TestWindowContext as WindowContext } from './types/context.ts';
export type * from './types/test.ts';
export type * from './types/expect.ts';
export type { CopyableServiceValue, ServerContext, ServerOptions, ServerValue, Service, ServiceMap, ServiceNeeds, ServiceStartContext, ServiceValue, ServiceValues } from './types/services.ts';
export type {
  ConfigLaunch,
  ContextFixtures,
  FixtureScope,
  SetupSession,
  TestFixtures,
  FixtureDefinitions,
  FixtureFn,
  FixtureOverride,
  FixtureOverrides,
  SuiteFixtures,
  TestFixtureDefinition,
  WorkerFixtureDefinition,
  WorkerFixtures,
} from './types/fixtures.ts';
export type * from './run-types.ts';
export type {
  ExecutorActions,
  ExecutorAnswer,
  ExecutorAttempt,
  ExecutorBudgets,
  ExecutorExtension,
  ExecutorImage,
  ExecutorModelCall,
  ExecutorNode,
  ExecutorObservation,
  ExecutorObserveOptions,
  ExecutorPixels,
  ExecutorQuestion,
  ExecutorStep,
  ExecutorTarget,
  ExecutorVerb,
  PointDragResult,
  PointHit,
  PointTapResult,
  ReplayedPrefix,
  ReplayHandOffReason,
  StepExecutor,
  StepExecutorContext,
  StepVerdict,
  StepVerdictStatus,
} from '@e2e-dev/core/lib/agent/executor';
export type { ReplayCheck } from '@e2e-dev/core/lib/cache/checks';
export type { StepTurn, VisionDegradation } from '@e2e-dev/core/lib/run/steps';
export type { CollectedTestInfo, NoticeLevel, NoticeSource, PausedKey, PausedStep, RunEvent, RunEventOf, RunExitCode, RunStatus } from './run/events.ts';
