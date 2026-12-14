/** Shared engine startup, isolated session handles, storage, and recording cleanup. */

import type { EngineStorageData, EngineRuntime } from '../engine/index.ts';
import { diagnosticCall, type TargetSession, type EngineCall, type SessionVideoSegment } from '../engine/surface.ts';
import type { ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import { classifyError, ConfigurationError, InfrastructureError, serializeError, translateEngineError, type SerializedError } from '../internal/errors.ts';
import { DebugTrace } from '../internal/debug.ts';
import { engineApp } from '../config/app.ts';
import { abortError, cancelledError, NEVER_ABORTS, waitAtMost, withAbort, withScopedBudget } from '../internal/time.ts';
import { keeps, type AttemptRecordings, type VideoRecording } from '../internal/recording-modes.ts';
import { createHandleSession, type SessionEvent } from '../engine/session.ts';
import type { ArtifactSink } from './client.ts';
import { adoptSecrets, registerDerivedSecrets, releaseSessionLedger, resolveSecretValue, sessionLedger, type SavedSecrets } from './secrecy.ts';
import { EngineError } from '../engine/contract.ts';
import { hostedVideoUrl } from '../internal/urls.ts';
import { sessionRecordings } from './recordings.ts';

/** Settings shared by all clients of one engine runtime. */
export interface EngineHostOptions {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly headed: boolean;
  /** Optional engine-owned resource to start the runtime with. */
  readonly resource?: unknown;
  readonly interruptSignal: AbortSignal;
  readonly debug?: DebugTrace;
  /**
   * Where the engine's notices go, as the engine wrote them: the listener
   * names the target, as the runner and `e2e mcp` do, and
   * a program's own ear on each handle (`launch({ onEvent })`).
   */
  readonly onEvent?: ((event: SessionEvent) => void) | undefined;
  /**
   * Takes a notice about the target rather than this runtime, sent once per
   * runtime: a run-wide video its handle cannot record. A runner with
   * several workers on the target prints it once. Without it, the notice
   * goes to `onEvent`.
   */
  readonly onTargetNotice?: ((message: string) => void) | undefined;
}

/**
 * The slice of an attempt record a session close reads and writes: the
 * verdict the caller has already reached, and the cleanup outcome the close
 * reports.
 */
export interface ClosingRecord {
  readonly status: Parameters<typeof keeps>[1];
  cleanup: 'complete' | 'failed' | 'forced';
}

/**
 * What one attempt's session opens with: the saved session to restore, and
 * what the attempt captures (`pairRecordings`): the video it records, and
 * whether it keeps a trace, which decides whether screens are taken at all.
 */
export interface SessionPlan {
  readonly onAcquired?: (() => void) | undefined;
  readonly onEvent?: EngineHostOptions['onEvent'];
  readonly holdSecrets?: SessionClose['holdSecrets'];
  readonly options?: object | undefined;
  /** Opaque identity passed through to the engine. */
  readonly attemptId: string;
  /** Resolve saved state after opening the handle and checking its storage support. */
  readonly session: RestoredState | (() => Promise<RestoredState>) | undefined;
  readonly recordings: AttemptRecordings;
}

/** A captured state handed back to a launch, and the secret values the capturing session had learned. */
export interface RestoredState {
  readonly state: EngineStorageData;
  readonly secrets: SavedSecrets;
  /** Refuses the state once it can no longer be restored, such as storage past its expiry; called right before it is. */
  readonly check?: () => void;
}

/** What closing an attempt's session needs besides its verdict: the video it started. */
export interface SessionClose {
  /** The caller may need a closed session's redactions until its other clients close. */
  readonly holdSecrets?: ((release: () => void) => void) | undefined;
  readonly video: VideoRecording | undefined;
}

/** Starts one runtime, opens isolated sessions, and closes their recordings and handles. */
export class EngineHost {
  readonly target: ResolvedTarget;
  readonly interruptSignal: AbortSignal;
  readonly debug: DebugTrace;
  /** The runtime is started once, including when startup fails. */
  private runtime: Promise<EngineRuntime> | undefined;
  private runtimeFailed = false;
  private videoSkipNoticed = false;

  constructor(private readonly options: EngineHostOptions) {
    this.target = options.target;
    this.interruptSignal = options.interruptSignal;
    this.debug = options.debug ?? new DebugTrace(false);
  }

  private get config(): ResolvedConfig {
    return this.options.config;
  }

  /** Says once per runtime that the run-wide video skips this target. */
  private noticeVideoSkipped(): void {
    if (this.videoSkipNoticed) return;
    this.videoSkipNoticed = true;
    const message = `video records only on targets whose engine can record it; target "${this.target.name}" (engine ${this.target.engine.name}) records no video`;
    if (this.options.onTargetNotice !== undefined) this.options.onTargetNotice(message);
    else this.options.onEvent?.({ type: 'notice', message });
  }

  /** Builds one engine call. */
  private op(timeoutMs: number, signal: AbortSignal): EngineCall {
    return { signal, timeoutMs, origin: 'test' };
  }

  /**
   * Starts the engine once, before the first
   * session. Boot work (simulators, device leases) is bounded by the launch
   * timeout but never charged against a step budget.
   */
  start(): Promise<EngineRuntime> {
    const engine = this.target.engine;
    // Startup belongs to the host and outlives a single client's deadline.
    this.runtime ??= this.debug.time('engine.start', () =>
      this.lifecycle(
        `starting engine ${engine.name}`,
        this.config.launchTimeout,
        'LAUNCH_TIMEOUT',
        this.interruptSignal,
        async (signal) => {
          const runtime = engine.start === undefined
            ? { open: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }
            : await engine.start({
                app: engineApp(this.target.app),
                projectRoot: this.config.projectRoot,
                ...(this.options.resource === undefined ? {} : { resource: this.options.resource }),
                headed: this.options.headed,
                signal,
                onEvent: (event) => this.options.onEvent?.(event),
              });
          if (typeof runtime !== 'object' || runtime === null || typeof runtime.open !== 'function' || typeof runtime.dispose !== 'function') {
            throw new EngineError('ENGINE_FAILURE', `engine ${engine.name}: start() must return { open, dispose }`, { retryable: false });
          }
          // A start that outlived its budget or an interrupt: the lifecycle already failed, and no one else disposes it.
          if (signal.aborted) {
            await runtime.dispose({ signal: AbortSignal.timeout(this.config.cleanupTimeout), timeoutMs: this.config.cleanupTimeout }).catch(() => undefined);
            throw abortError(signal, cancelledError);
          }
          return runtime;
        },
      ),
    );
    this.runtime.catch(() => {
      this.runtimeFailed = true;
    });
    return this.runtime;
  }

  /** A failed start is memoized for the lifetime of this owner. */
  get startFailed(): boolean {
    return this.runtimeFailed;
  }

  /**
   * Runs one lifecycle call on the engine seam within the given budget. The
   * signal handed to `run` follows `parent` and is aborted the moment the call
   * fails, timeout included, so a hook that outlived its budget is told to
   * stop instead of running on into the retry. Synchronous throws are caught,
   * and every failure is translated onto the runner taxonomy: an engine
   * failing outside its contract is infrastructure, never a test error.
   */
  private async lifecycle<T>(
    label: string,
    timeoutMs: number,
    code: 'LAUNCH_TIMEOUT' | 'CLEANUP_TIMEOUT',
    parent: AbortSignal,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    try {
      return await withScopedBudget(timeoutMs, parent, () => new InfrastructureError(code, `${label} timed out`), async (signal) => {
        if (code === 'CLEANUP_TIMEOUT') return run(signal);
        if (signal.aborted) throw abortError(signal, cancelledError);
        const work = run(signal);
        try {
          return await withAbort(work, signal, cancelledError);
        } catch (cause) {
          // An interrupted open can still return a handle. Let it settle before releasing its parent.
          if (parent.aborted) await waitAtMost(work.catch(() => undefined), this.config.cleanupTimeout);
          throw cause;
        }
      });
    } catch (cause) {
      throw translateEngineError(cause, ` while ${label}`);
    }
  }

  /** Dispose the runtime after its clients have closed. */
  async dispose(options: { readonly reuseSignal?: AbortSignal } = {}): Promise<void> {
    const started = this.runtime;
    if (started === undefined) return;
    const runtime = await started.catch(() => undefined);
    if (runtime === undefined) return;
    await this.lifecycle(
      'disposing the engine runtime',
      this.config.cleanupTimeout,
      'CLEANUP_TIMEOUT',
      NEVER_ABORTS,
      (signal) => runtime.dispose({ signal, timeoutMs: this.config.cleanupTimeout, ...(options.reuseSignal === undefined ? {} : { reuseSignal: options.reuseSignal }) }),
    );
  }

  /**
   * Opens one handle on the runtime, restores the planned session, and starts
   * the planned video. A launch that fails ends what it opened;
   * `onCleanupFailure` hears when that fails too, and the launch's own error
   * is still the one thrown.
   */
  async launchSession(
    plan: SessionPlan,
    artifactsDir: string,
    signal: AbortSignal,
    onCleanupFailure: (cause: unknown) => void = () => undefined,
  ): Promise<TargetSession> {
    const runtime = await this.start();
    const engine = this.target.engine;
    const restore = plan.session;
    const { video } = plan.recordings;
    const { session, open } = createHandleSession({
      engine,
      targetName: this.target.name,
      artifactsDir,
      traced: plan.recordings.trace !== undefined,
      ...(this.debug.enabled ? { onTiming: this.debug.record.bind(this.debug) } : {}),
      onEvent: plan.onEvent ?? this.options.onEvent,
      redact: (text) => sessionLedger(session, this.config.allSecrets).redact(text),
    });
    const launch = <T>(label: string, run: (launchSignal: AbortSignal) => Promise<T>) =>
      this.lifecycle(label, this.config.launchTimeout, 'LAUNCH_TIMEOUT', signal, run);
    const launchOp = (launchSignal: AbortSignal) => this.op(this.config.launchTimeout, launchSignal);
    try {
      // A password provider is user code: bounded like the open it feeds, by the launch budget and the attempt's signal.
      const basicAuth = this.target.app.basicAuth === undefined
        ? undefined
        : await launch('resolving app.basicAuth', (launchSignal) => withAbort(this.resolveBasicAuth(session), launchSignal, cancelledError));
      await this.debug.time('session.launch', () =>
        launch(`opening a handle on engine ${engine.name}`, (launchSignal) =>
          open(runtime, { id: plan.attemptId, onAcquired: plan.onAcquired, ...(plan.options === undefined ? {} : { options: plan.options }), ...(basicAuth === undefined ? {} : { basicAuth }), signal: launchSignal }),
        ),
      );
      if (restore !== undefined) {
        // Session restore rides the storage the handle declared; the handle
        // is open by now, so the catch below disposes it.
        const { restoreState } = session;
        if (restoreState === undefined) {
          throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `target "${this.target.name}" has no engine storage capability for session restore: the handle engine ${engine.name} opened declares no storage`);
        }
        const saved = typeof restore === 'function' ? await restore() : restore;
        saved.check?.();
        // The values the saving session learned come back with its state, so
        // a stored value the app echoes is redacted here too.
        adoptSecrets(sessionLedger(session, this.config.allSecrets), saved.secrets);
        await launch('restoring the session', (launchSignal) => restoreState(saved.state, diagnosticCall(launchOp(launchSignal))));
      }
      // A video a target or a test set needs a handle that records one; a
      // run-wide mode skips a handle that does not with a notice, and a
      // default one quietly.
      if (video !== undefined && session.artifacts.startVideo === undefined) {
        if (video.source === 'target' || video.source === 'test') {
          throw new ConfigurationError(
            'UNSUPPORTED_CAPABILITY',
            `target "${this.target.name}" (engine ${engine.name}) cannot record video: the handle it opened declares no artifacts.startVideo, and the ${video.source} sets video`,
          );
        }
        if (video.source === 'run') this.noticeVideoSkipped();
      }
      // A required video's failure fails the launch; a default one's is swallowed.
      if (video !== undefined && session.artifacts.startVideo !== undefined) {
        const recordings = sessionRecordings(session, this.target.name);
        const starting = launch('starting the video', (launchSignal) => recordings.startAttemptVideo(launchOp(launchSignal)));
        if (video.policy === 'required') await starting;
        else await starting.catch(() => undefined);
      }
    } catch (cause) {
      // The handle may be open: dispose it within the cleanup budget, or the
      // retry opens a second one. A session whose open failed holds none.
      await this.endAttempt(session, plan.holdSecrets).catch(onCleanupFailure);
      throw cause;
    }
    return session;
  }

  /**
   * The target's `app.basicAuth` with its password's plaintext, registered
   * for the session's and the process's redaction before the engine sees
   * it, with the base64 `username:password` an `Authorization` header
   * carries (padded and unpadded) under the same name, so its text and text
   * downloads are redacted of them. Its pixels stay as they are, since
   * nothing was typed.
   */
  private async resolveBasicAuth(session: TargetSession): Promise<{ username: string; password: string } | undefined> {
    const declared = this.target.app.basicAuth;
    if (declared === undefined) return undefined;
    const ledger = sessionLedger(session, this.config.allSecrets);
    const { username } = declared;
    const name = typeof declared.password === 'string' ? `${this.target.name}.basicAuth.password` : declared.password.name;
    const password =
      typeof declared.password === 'string' ? declared.password : await resolveSecretValue(declared.password, this.config, ledger);
    const encoded = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
    registerDerivedSecrets(name, [password, encoded, encoded.replace(/=+$/, '')], ledger);
    return { username, password };
  }

  /**
   * Collects a failure the engine holds from a path no step awaited, within
   * the cleanup budget; the interrupt is the one thing that cuts it short.
   * The error is the test's, thrown as it was so `classifyError` keeps its
   * code: `lifecycle` would name every non-engine error an engine failure.
   */
  settleAttempt(session: TargetSession): Promise<void> {
    return withScopedBudget(
      this.config.cleanupTimeout,
      this.interruptSignal,
      () => new InfrastructureError('CLEANUP_TIMEOUT', 'settling the attempt timed out'),
      (signal) => session.settle(this.op(this.config.cleanupTimeout, signal)),
    );
  }

  /** Disposes one session's handle within the cleanup budget; the session's secrets are its own again from here. */
  private endAttempt(session: TargetSession, holdSecrets: SessionClose['holdSecrets']): Promise<void> {
    return this.lifecycle(
      'disposing the handle',
      this.config.cleanupTimeout,
      'CLEANUP_TIMEOUT',
      NEVER_ABORTS,
      (signal) => session.close(this.op(this.config.cleanupTimeout, signal)),
    ).finally(() => {
      const release = (): void => releaseSessionLedger(session);
      if (holdSecrets === undefined) release();
      else holdSecrets(release);
    });
  }

  /**
   * Finalizes the video, then ends the attempt with a fresh cleanup
   * budget. The caller has classified the attempt by now: `record.status`
   * decides whether an `on-failure` recording is kept.
   */
  async closeSession(
    session: TargetSession,
    close: SessionClose,
    record: ClosingRecord,
    artifactSink: ArtifactSink,
    secondaryErrors: SerializedError[],
  ): Promise<void> {
    const { video } = close;
    await this.stopRunningRecording(session, record, artifactSink, secondaryErrors);
    if (session.artifacts.stopVideo !== undefined && video !== undefined) {
      const recordings = sessionRecordings(session, this.target.name);
      await this.stopVideo(video, record, secondaryErrors, async (operation) => {
        // Recorded so a failure could be looked at; a pass has nothing to show, so its recording is never written.
        const kept = keeps(video.keep, record.status);
        const segments = await recordings.stopAttemptVideo(operation, { discard: !kept });
        if (kept) registerVideos(artifactSink, segments);
      });
    }
    try {
      await this.debug.time('session.close', () => this.endAttempt(session, close.holdSecrets));
    } catch (cause) {
      record.cleanup = 'failed';
      secondaryErrors.push(serializeError(classifyError(cause), { phase: 'cleanup' }));
    }
  }

  /**
   * Stops a recording the test started with `screen.startRecording` and left
   * running, within the cleanup budget, and keeps it as the attempt's
   * artifact. One that cannot be finalized is a cleanup failure.
   */
  async stopRunningRecording(
    session: TargetSession,
    record: ClosingRecord,
    artifactSink: ArtifactSink,
    secondaryErrors: SerializedError[],
  ): Promise<void> {
    const recordings = sessionRecordings(session, this.target.name);
    if (!recordings.spanRunning) return;
    try {
      await this.lifecycle(
        'stopping the recording',
        this.config.cleanupTimeout,
        'CLEANUP_TIMEOUT',
        NEVER_ABORTS,
        (signal) => recordings.stopSpan(this.op(this.config.cleanupTimeout, signal), artifactSink),
      );
    } catch (cause) {
      record.cleanup = 'failed';
      secondaryErrors.push(serializeError(classifyError(cause), { phase: 'cleanup' }));
    }
  }

  /**
   * Stops the video the attempt started, within the cleanup budget. A
   * required video that cannot be finalized is a cleanup failure the report
   * must show; a best-effort one fails quietly.
   */
  private async stopVideo(
    recording: VideoRecording,
    record: ClosingRecord,
    secondaryErrors: SerializedError[],
    stop: (operation: EngineCall) => Promise<void>,
  ): Promise<void> {
    try {
      await this.lifecycle(
        'stopping the video',
        this.config.cleanupTimeout,
        'CLEANUP_TIMEOUT',
        NEVER_ABORTS,
        (signal) => stop(this.op(this.config.cleanupTimeout, signal)),
      );
    } catch (cause) {
      if (recording.policy !== 'required') return;
      record.cleanup = 'failed';
      secondaryErrors.push(serializeError(classifyError(cause), { phase: 'cleanup' }));
    }
  }

}

/**
 * Registers an attempt's kept recordings, in order: a file under its path, a
 * link by URL. An engine's own link is held to what a provider's is, an
 * http(s) URL; one that is not fails the cleanup once every other recording
 * is registered, so it costs no other video.
 */
function registerVideos(sink: ArtifactSink, segments: readonly SessionVideoSegment[]): void {
  const rejected: string[] = [];
  for (const segment of segments) {
    if ('path' in segment) {
      sink.register('video', segment.path, { startedAt: segment.startedAt });
      continue;
    }
    const url = hostedVideoUrl(segment.url);
    if (url === undefined) rejected.push(JSON.stringify(segment.url));
    else sink.link(url, { mediaType: segment.mediaType, startedAt: segment.startedAt });
  }
  if (rejected.length > 0) {
    throw new EngineError('ENGINE_FAILURE', `the engine returned a video link that is not an http(s) URL: ${rejected.join(', ')}`, { retryable: false });
  }
}
