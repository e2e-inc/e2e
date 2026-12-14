/** Hosts own engine resources. A client can borrow an existing runtime or start a dedicated one. */
import type { ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import { DebugTrace } from '../internal/debug.ts';
import { classifyError, InfrastructureError, serializeError, type SerializedError } from '../internal/errors.ts';
import { uuidv7 } from '../internal/ids.ts';
import { EngineHost } from './engine-host.ts';
import type { SessionEvent } from '../engine/session.ts';
import type { AppProcesses } from './managed-process.ts';
import { outputLayout } from './output.ts';
import type { ProcessPool } from './process-pool.ts';
import { PreparedEngines, startDeclaredProcesses, type ProcessHooks } from './provision.ts';
import { processSecrets } from './secrecy.ts';
import {
  checkStandaloneOptions, launchSession, type SessionIdentityPolicy, type SessionHost, type AutomationSession, type StandaloneSessionOptions,
} from './automation-session.ts';

export interface StandaloneHostOptions {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly headed: boolean;
  /** The environment the target's app commands start with; an engine reads `process.env` itself. */
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  /** A failed startup has no host for the caller to close and collect these errors from. */
  readonly onStartupCleanup?: (error: SerializedError) => void;
  readonly processes?: ProcessPool | undefined;
  /** Service values supplied by the host for app commands and tools. */
  readonly services?: Readonly<Record<string, unknown>> | undefined;
  readonly notice?: (target: string, message: string, level?: 'info' | 'warning') => void;
  /** Events from all open handles. Progress notices go to `notice`. */
  readonly onEvent?: ((event: SessionEvent) => void) | undefined;
  readonly debug?: DebugTrace;
}

/** A shared host accepts new sessions until it closes. */
export interface StandaloneHost {
  /** Opens one more attempt on the host, beside any already open. */
  openSession(options: StandaloneSessionOptions): Promise<AutomationSession>;
  close(): Promise<readonly SerializedError[]>;
}

/** One attempt on a host of its own, closed together. */
export interface OwnedSession {
  readonly attempt: AutomationSession;
  /** Closes the attempt, then the host; returns every failure both found. Idempotent. */
  close(): Promise<readonly SerializedError[]>;
}

/** Resources shared by the host's clients. */
interface StartedHost {
  readonly host: SessionHost;
  /** Aborts the host's signal, and with it every attempt's. */
  readonly end: AbortController;
  /** Every failure found so far, cleanup ones included. */
  readonly errors: SerializedError[];
  /** Releases every owner once, in order; later calls share the first. */
  teardown(): Promise<void>;
}

/**
 * An `@e2e-dev/core` host: sessions that publish no attempt to
 * `globalThis` and hold no process-wide secret registry, so any number of
 * hosts coexist in one process, on one engine instance or several. Its
 * artifact folders are named after `hostId`, never the target, whose name is
 * the platform an engine reports, and a platform can be a secret's value.
 */
export async function openCoreHost(options: StandaloneHostOptions & { readonly hostId: string }): Promise<StandaloneHost> {
  const policy: SessionIdentityPolicy = {
    identity: (attemptId) => ({ testId: `core:${attemptId}`, segments: ['core', `host-${options.hostId}-${attemptId}`] }),
  };
  return hostOn(await startHost(options), policy);
}

/**
 * Opens one attempt on a host of its own: prepares, starts app processes,
 * starts the engine, and opens the session. A launch that fails tears the
 * host down before it rejects.
 */
export async function openOwnedSession(
  hostOptions: StandaloneHostOptions,
  sessionOptions: StandaloneSessionOptions,
  policy: SessionIdentityPolicy,
): Promise<OwnedSession> {
  const host = hostOn(await startHost(hostOptions), policy);
  try {
    return { attempt: await host.openSession(sessionOptions), close: host.close };
  } catch (cause) {
    await host.close();
    throw cause;
  }
}

/** Prepares resources and starts the app and engine. */
async function startHost(options: StandaloneHostOptions): Promise<StartedHost> {
  const { config, target } = options;
  const end = new AbortController();
  const signal = AbortSignal.any([options.signal, end.signal]);
  const debug = options.debug ?? new DebugTrace(false);
  const notice = (targetName: string, message: string, level?: 'info' | 'warning'): void => {
    options.notice?.(processSecrets.redact(targetName), processSecrets.redact(message), level);
  };
  const runId = uuidv7();
  const engines = new PreparedEngines();
  const layout = outputLayout(config.output);
  const errors: SerializedError[] = [];
  const failure = (cause: unknown): void => {
    errors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: config.projectRoot, redact: processSecrets.redact }));
  };
  let processes: AppProcesses | undefined;
  let engine: EngineHost | undefined;
  let tearingDown: Promise<void> | undefined;
  const teardown = (): Promise<void> => {
    tearingDown ??= (async () => {
      try { await engine?.dispose(); } catch (cause) { failure(cause); }
      try {
        await engines.dispose({ timeoutMs: config.cleanupTimeout, onFailure: failure });
      } catch (cause) { failure(cause); }
      try { await processes?.stop(failure); } catch (cause) { failure(cause); }
    })();
    return tearingDown;
  };
  const cancelled = (): InfrastructureError => new InfrastructureError('CANCELLED', `opening a host on target "${target.name}" was cancelled`);
  try {
    if (signal.aborted) throw cancelled();
    const resources = await engines.prepare(target, 1, { runId, projectRoot: config.projectRoot, signal, headed: options.headed, notice });
    if (signal.aborted) throw cancelled();
    const hooks: ProcessHooks = {
      ci: config.ci,
      env: options.env,
      notice: (message: string) => notice('app', message),
      // A session on the dead process fails its next step; the notice says why, with recent output when the command sets `log`.
      commandExited: (_targets, cause) => notice('app', cause.message, 'warning'),
    };
    processes = await startDeclaredProcesses([target], config.projectRoot, hooks, signal, debug, { services: options.services, pool: options.processes });
    if (signal.aborted) throw cancelled();
    const resource = resources?.[0];
    engine = new EngineHost({
      config, target, headed: options.headed,
      ...(resource === undefined ? {} : { resource }),
      interruptSignal: signal, debug,
      onEvent: (event) => {
        if (event.type === 'notice') notice(target.name, event.message);
        else options.onEvent?.(event);
      },
    });
    await engine.start();
    if (signal.aborted) throw cancelled();
  } catch (cause) {
    end.abort();
    await teardown();
    for (const error of errors) {
      if (options.onStartupCleanup) options.onStartupCleanup(error);
      else notice(target.name, error.message);
    }
    throw cause;
  }
  return {
    host: { config, target, runId, engine, resultsDir: layout.results, debug, signal, services: options.services ?? {} },
    end,
    errors,
    teardown,
  };
}

/**
 * The host over a started engine: concurrent sessions, until one
 * whose engine cleanup failed retires it. Its isolation is then uncertain,
 * so no later attempt opens; the ones open go on until they close.
 */
function hostOn(started: StartedHost, policy: SessionIdentityPolicy): StandaloneHost {
  const { host, end, errors, teardown } = started;
  /** Each attempt opening, as its launch; and each open one. */
  const opening = new Set<Promise<AutomationSession>>();
  const live = new Set<AutomationSession>();
  let retired = false;
  let closing: Promise<readonly SerializedError[]> | undefined;

  /** Cancels the launches before awaiting them, then ends the attempts before disposing their host. */
  const close = (): Promise<readonly SerializedError[]> => {
    closing ??= (async () => {
      end.abort();
      await Promise.all([...opening].map((pending) => pending.catch(() => undefined)));
      await Promise.all([...live].map(async (attempt) => {
        try {
          errors.push(...await attempt.close());
        } catch (cause) {
          errors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: host.config.projectRoot, redact: processSecrets.redact }));
        }
      }));
      await teardown();
      return errors;
    })();
    return closing;
  };

  const openSession = (sessionOptions: StandaloneSessionOptions): Promise<AutomationSession> => {
    if (closing !== undefined) return Promise.reject(new InfrastructureError('CANCELLED', 'the host is closed'));
    if (retired) {
      return Promise.reject(new InfrastructureError('ENGINE_FAILURE', "a context failed to close cleanly. Close the remaining contexts and start a new runtime to ensure isolation"));
    }
    try {
      checkStandaloneOptions(host, sessionOptions);
    } catch (cause) { return Promise.reject(cause); }
    let opened: AutomationSession | undefined;
    const pending = launchSession(host, policy, sessionOptions, async ({ cleanup, launchErrors }) => {
      if (opened !== undefined) live.delete(opened);
      if (cleanup === 'complete') return;
      // Recorded before teardown counts its own failures, which alone decide engine reuse.
      errors.push(...launchErrors ?? []);
      retired = true;
      // The others open on the host keep it until they close; with none, it is disposed of now.
      const others = live.size + opening.size - (opened === undefined ? 1 : 0);
      if (others > 0) return;
      end.abort();
      await teardown();
    });
    opening.add(pending);
    return pending.then(
      (attempt) => {
        opening.delete(pending);
        opened = attempt;
        live.add(attempt);
        return attempt;
      },
      (cause: unknown) => {
        opening.delete(pending);
        throw cause;
      },
    );
  };
  return { openSession, close };
}
