/** One session on a running host, with its own client, deadline, and cleanup. */
import path from 'node:path';
import type { ExecutorAttempt } from '../agent/executor.ts';
import type { AgentContext } from '../agent/invocation.ts';
import type { ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import type { TargetSession } from '../engine/surface.ts';
import type { DebugTrace } from '../internal/debug.ts';
import { classifyError, ConfigurationError, InfrastructureError, serializeError, TestTimeoutError, type E2EError, type SerializedError } from '../internal/errors.ts';
import { uuidv7 } from '../internal/ids.ts';
import { Deadline, MAX_TIMER_MS, withTimeout } from '../internal/time.ts';
import type { VideoRecording } from '../internal/recording-modes.ts';
import { createAttemptArtifacts, type AttemptArtifacts } from './artifacts.ts';
import { AttemptBudget } from './budget.ts';
import type { ClosingRecord, EngineHost, RestoredState, SessionPlan } from './engine-host.ts';
import { createClient, type Client, type ClientEnvironment } from './client.ts';
import { routeDownloads } from './downloads.ts';
import type { SessionDownload, SessionRecording, SessionRecordingLink, SessionScreenshot, SessionVideo } from './records.ts';
import { redactForSession, sessionLedger } from './secrecy.ts';
import { StepRecorder, type StepProgress, type StepRecord } from './steps.ts';
import { ModelAdapters } from './model-adapters.ts';

export interface StandaloneSessionOptions {
  readonly onAcquired?: SessionPlan['onAcquired'];
  readonly options?: object | undefined;
  readonly signal: AbortSignal;
  /** Session deadline from launch, positive and finite; omit for an unlimited session. */
  readonly timeoutMs?: number | undefined;
  readonly agent?: string | undefined;
  readonly onProgress?: (progress: StepProgress) => void;
  /** See `StepRecorderOptions.mirror`. */
  readonly mirror?: (progress: StepProgress, record: StepRecord) => void;
  /** Called when a screenshot artifact is registered in this session, while its file is on disk. */
  readonly onScreenshot?: (screenshot: SessionScreenshot) => void;
  /** Called when a recording of `screen.startRecording` is registered in this session, while its file is on disk. */
  readonly onRecording?: (recording: SessionRecording) => void;
  /** Called when a recording of `screen.startRecording` that a hosted service keeps is linked in this session. */
  readonly onRecordingLink?: (recording: SessionRecordingLink) => void;
  /** Called when a download the app made is registered in this session, while its file is on disk. */
  readonly onDownload?: (download: SessionDownload) => void;
  /**
   * Makes closing the way the session's owner cancels what runs on it.
   * Absent, a step still running at close was not awaited and fails the
   * attempt as `STEP_NOT_AWAITED`.
   */
  readonly cancelsOnClose?: {
    /** What an operation started after the close fails with. */
    readonly closed: () => E2EError;
    /** What a step still running at the close fails with; `call` is its api and, when it has one, its quoted label. */
    readonly cut: (call: string) => E2EError;
  };
  /** Classifies and redacts the errors the session's operations throw; see `StepRecorderOptions.redactThrown`. */
  readonly redactThrown?: boolean;
  /** How many finished steps the session keeps; see `StepRecorderOptions.retainSteps`. */
  readonly retainSteps?: number;
  /** A state an earlier session captured, restored at launch. */
  readonly state?: RestoredState | undefined;
  /** The video this session records; absent records none. Kept always: a session's close records it as passed. */
  readonly video?: (VideoRecording & { readonly keep: 'always' }) | undefined;
  /**
   * What the session's fixtures are built from over the attempt's own inputs,
   * given those: a context `context.create()` makes is given its test's
   * agent, cache, and screenshots here, so its one fixture graph has them.
   */
  readonly environment?: ((own: SessionEnvironment) => Partial<ClientEnvironment>) | undefined;
}

/** The inputs an attempt's own fixtures are built from, but for its budget and agent context. */
export type SessionEnvironment = Omit<ClientEnvironment, 'budget' | 'agentContext'>;

export interface AutomationSession {
  readonly runId: string;
  readonly attemptId: string;
  readonly client: Client;
  readonly environment: SessionEnvironment;
  readonly agentRuntime: AgentContext;
  readonly session: TargetSession;
  readonly steps: StepRecorder;
  readonly budget: AttemptBudget;
  readonly artifacts: AttemptArtifacts;
  readonly artifactsDir: string;
  /** The host's, the caller's, and the attempt's own cancellation together. */
  readonly signal: AbortSignal;
  readonly redact: (text: string) => string;
  /** The videos the attempt recorded, files and hosted links, once it is closed. */
  videos(): readonly SessionVideo[];
  /** Cuts the calls running on the session and refuses new ones, as `close()` does first; nothing else of the close. */
  cancel(): void;
  /** Surface failures from asynchronous engine work before continuing. */
  settle(): Promise<void>;
  close(): Promise<readonly SerializedError[]>;
}

/** Where an attempt's results go, and the test id its records carry. */
export interface AttemptIdentity {
  readonly testId: string;
  /** Directory segments under the results root. */
  readonly segments: readonly string[];
}

/** What one kind of attempt adds to the shared lifecycle. */
export interface SessionIdentityPolicy {
  /** The attempt's test id and results directory. */
  identity(attemptId: string): AttemptIdentity;
}

/** The prepared host an attempt runs on. */
export interface SessionHost extends Pick<SessionPlan, 'onEvent' | 'holdSecrets'> {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly runId: string;
  readonly engine: EngineHost;
  readonly services: Readonly<Record<string, unknown>>;
  readonly resultsDir: string;
  readonly debug: DebugTrace;
  /** Aborts when the host closes or its caller cancels it. */
  readonly signal: AbortSignal;
}

/** What the host learns when an attempt's close settles. */
export interface AttemptClosed {
  readonly cleanup: ClosingRecord['cleanup'];
  /** A failed launch's cleanup failures, which no session's close returns. */
  readonly launchErrors?: readonly SerializedError[];
}

/** Validates session opening options before reserving the host's slot. */
export function checkStandaloneOptions(host: Pick<SessionHost, 'signal'>, options: StandaloneSessionOptions): void {
  if (host.signal.aborted || options.signal.aborted) {
    throw new InfrastructureError('CANCELLED', 'opening the session was cancelled');
  }
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new ConfigurationError('INVALID_CONFIG', 'session timeout must be a positive, finite number of milliseconds');
  }
}

/** A failed open cleans up its own handle. The host retires a runtime when that cleanup fails. */
export async function launchSession(
  host: SessionHost,
  policy: SessionIdentityPolicy,
  options: StandaloneSessionOptions,
  onClosed?: (closed: AttemptClosed) => Promise<void>,
): Promise<AutomationSession> {
  const { config, target, engine, runId } = host;
  const attemptId = uuidv7();
  const end = new AbortController();
  const attemptSignal = AbortSignal.any([host.signal, options.signal, end.signal]);
  let session: TargetSession | undefined;
  const redact = (text: string): string => redactForSession(session, config.allSecrets, text);
  const identity = policy.identity(attemptId);
  const steps = new StepRecorder(attemptId, {
    maxEventsPerStep: config.limits.maxEventsPerStep, projectRoot: config.projectRoot, redact, signal: attemptSignal,
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    ...(options.mirror === undefined ? {} : { mirror: options.mirror }),
    ...(options.redactThrown === true ? { redactThrown: true } : {}),
    ...(options.retainSteps === undefined ? {} : { retainSteps: options.retainSteps }),
  });
  steps.owner = 'the session';
  const artifacts = createAttemptArtifacts({
    artifactsRoot: host.resultsDir, segments: identity.segments, attemptId, currentStepId: () => steps.currentStepId,
    ...(config.artifactStore === undefined ? {} : { store: config.artifactStore }),
    ...(options.onScreenshot === undefined ? {} : { onScreenshot: options.onScreenshot }),
    ...(options.onRecording === undefined ? {} : { onRecording: options.onRecording }),
    ...(options.onRecordingLink === undefined ? {} : { onRecordingLink: options.onRecordingLink }),
    ...(options.onDownload === undefined ? {} : { onDownload: options.onDownload }),
    ledger: () => session === undefined ? undefined : sessionLedger(session, config.allSecrets),
    identity: { runId, testId: identity.testId, attemptId },
  });
  const attemptErrors: SerializedError[] = [];
  const recordFailure = (cause: unknown, phase: 'body' | 'cleanup'): void => {
    attemptErrors.push(serializeError(classifyError(cause), { phase, projectRoot: config.projectRoot, redact }));
  };
  const video = options.video;
  /** Rejects the launch, retiring the host first when ending what it opened failed. */
  const failLaunch = async (cause: unknown, cleanup: ClosingRecord['cleanup']): Promise<never> => {
    if (cleanup === 'failed') await onClosed?.({ cleanup, launchErrors: attemptErrors });
    throw cause;
  };
  let launchCleanup: ClosingRecord['cleanup'] = 'complete';
  try {
    session = await engine.launchSession(
      { attemptId, onAcquired: options.onAcquired, options: options.options, session: options.state, recordings: { trace: undefined, video }, onEvent: host.onEvent, holdSecrets: host.holdSecrets }, artifacts.dir, attemptSignal,
      (cause) => { launchCleanup = 'failed'; recordFailure(cause, 'cleanup'); },
    );
  } catch (cause) { return failLaunch(cause, launchCleanup); }
  const opened = session;
  const closeOpened = (record: ClosingRecord): Promise<void> =>
    engine.closeSession(opened, { video, holdSecrets: host.holdSecrets }, record, artifacts.sink, attemptErrors);
  if (attemptSignal.aborted) {
    const record: ClosingRecord = { status: 'interrupted', cleanup: 'complete' };
    await closeOpened(record);
    return failLaunch(new InfrastructureError('CANCELLED', 'opening the session was cancelled'), record.cleanup);
  }
  opened.appLog.route((event, at) => steps.recordAppEvent(event, at));
  routeDownloads(opened, artifacts.sink, () => steps.captureAttachment(), () => sessionLedger(opened, config.allSecrets));
  // A bounded session's deadline starts after the engine opens the handle.
  const timeoutMs = options.timeoutMs ?? Number.POSITIVE_INFINITY;
  const deadline = new Deadline(timeoutMs);
  const budget = new AttemptBudget(attemptSignal, deadline);
  const attempt: ExecutorAttempt = { testId: identity.testId, attemptId, titlePath: [], index: 0, signal: end.signal, memory: new Map<string, unknown>() };
  const environment = {
    config, target, session: opened, steps, runId, attemptId, attempt, artifacts: artifacts.sink,
    priorSteps: () => steps.completed(), agent: options.agent,
    models: new ModelAdapters((error) => recordFailure(error, 'body')), debug: host.debug, services: host.services,
  } satisfies SessionEnvironment;
  let acquired: Client;
  try {
    acquired = createClient({ ...environment, budget, agentContext: undefined, ...options.environment?.(environment) });
  } catch (cause) {
    end.abort();
    const record: ClosingRecord = { status: 'failed', cleanup: 'complete' };
    await closeOpened(record);
    return failLaunch(cause, record.cleanup);
  }
  let timedOut = false;
  /** Fails a bounded session as timed out, once, and cuts whatever is still in flight. */
  const expire = (): void => {
    if (timedOut) return;
    timedOut = true;
    const timeout = new TestTimeoutError(`session timed out after ${timeoutMs} ms`);
    recordFailure(timeout, 'body');
    end.abort(timeout);
  };
  // An engine that ignores its operation's timeout, or a model call, must not
  // outlive a bounded session's deadline. One tick after it, so an operation
  // that honors the deadline reports its own failure first. A session with no
  // deadline sets no timer.
  const remaining = deadline.remaining() + 1;
  const expiry = remaining <= MAX_TIMER_MS ? setTimeout(expire, remaining) : undefined;
  expiry?.unref();
  let cancelled = false;
  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(expiry);
    // The deadline decides the outcome, not whether the timer ran before close.
    if (deadline.expired()) expire();
    let reason: E2EError | undefined;
    let abandonedStep: E2EError | undefined;
    if (options.cancelsOnClose === undefined) {
      abandonedStep = steps.abandonRunning();
    } else {
      reason = options.cancelsOnClose.closed();
      steps.nameRunning(reason, options.cancelsOnClose.cut);
    }
    end.abort(reason);
    if (abandonedStep !== undefined) recordFailure(abandonedStep, 'body');
  };
  const settle = (): Promise<void> => engine.settleAttempt(opened);
  let ending: Promise<readonly SerializedError[]> | undefined;
  const close = (): Promise<readonly SerializedError[]> => {
    ending ??= (async () => {
      cancel();
      try {
        await withTimeout(steps.settleAbandoned(), config.cleanupTimeout, () => new InfrastructureError('CLEANUP_TIMEOUT', 'abandoned session steps did not settle'));
      } catch (cause) { recordFailure(cause, 'cleanup'); }
      try {
        // Settling runs under the host's signal; an interrupted host still ends its attempt below.
        if (!host.signal.aborted) await settle();
      } catch (cause) { recordFailure(cause, 'body'); }
      const record: ClosingRecord = { status: 'passed', cleanup: 'complete' };
      try {
        await closeOpened(record);
      } catch (cause) { recordFailure(cause, 'cleanup'); record.cleanup = 'failed'; }
      // What the engine reports from here belongs to no attempt: a download routed past the settle registers into a closed record.
      opened.appLog.route(undefined);
      opened.downloads.route(undefined);
      steps.appLogs.close();
      try { await artifacts.settle(); } catch (cause) { recordFailure(cause, 'cleanup'); }
      await onClosed?.({ cleanup: record.cleanup });
      return attemptErrors;
    })();
    return ending;
  };
  return {
    runId, attemptId, client: acquired, environment, agentRuntime: acquired.agentRuntime,
    session: opened, steps, budget, artifacts, artifactsDir: artifacts.dir, signal: attemptSignal, redact, cancel, settle, close,
    videos: () => artifacts.records.flatMap((artifact): SessionVideo[] => {
      if (artifact.kind !== 'video') return [];
      if (artifact.path !== undefined) return [{ path: path.join(host.resultsDir, artifact.path), startedAt: artifact.startedAt }];
      return artifact.url === undefined || artifact.startedAt === undefined ? [] : [{ url: artifact.url, mediaType: artifact.mediaType, startedAt: artifact.startedAt }];
    }),
  };
}
