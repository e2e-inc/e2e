/** Hosts own engine resources. A client can borrow an existing runtime or start a dedicated one. */
import type { ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import { DebugTrace } from '../internal/debug.ts';
import { classifyError, InfrastructureError, serializeError, type SerializedError } from '../internal/errors.ts';
import { uuidv7 } from '../internal/ids.ts';
import { EngineHost } from './engine-host.ts';
import type { SessionEvent } from '../engine/session.ts';
import { outputLayout } from './output.ts';
import { EngineResources } from './provision.ts';
import { processSecrets } from './secrecy.ts';
import {
  launchSession, type SessionIdentity, type SessionHost, type AutomationSession, type StandaloneSessionOptions,
} from './automation-session.ts';

export interface StandaloneHostOptions {
  readonly reservedResources?: readonly string[] | undefined;
  readonly overrides?: object | undefined;
  readonly startupSignal?: AbortSignal | undefined;
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly headed: boolean;
  readonly signal: AbortSignal;
  /** A failed startup has no host for the caller to close and collect these errors from. */
  readonly onStartupCleanup?: (error: SerializedError) => void;
  readonly beforeStart?: (signal: AbortSignal, debug: DebugTrace) => Promise<void>;
  readonly services?: Readonly<Record<string, unknown>> | undefined;
  readonly notice?: (target: string, message: string, level?: 'info' | 'warning') => void;
  /** Events from all open handles. Progress notices go to `notice`. */
  readonly onEvent?: ((event: SessionEvent) => void) | undefined;
  readonly debug?: DebugTrace;
}

/** A shared host accepts new sessions until it closes. */
export interface StandaloneHost {
  readonly engine: EngineHost;
  readonly reservedResources: readonly string[];
  /** Opens one more attempt on the host, beside any already open. */
  openSession(options: StandaloneSessionOptions): Promise<AutomationSession>;
  close(): Promise<readonly SerializedError[]>;
}

/** Prepare the runtime. Callers close their own sessions before releasing it. */
export async function startHost(options: StandaloneHostOptions, identify: SessionIdentity): Promise<StandaloneHost> {
  const { config, target } = options;
  const end = new AbortController();
  const signal = AbortSignal.any([options.signal, end.signal]);
  // A client can cancel startup. Once open, its signal must not interrupt the host's cleanup.
  const cancel = () => end.abort(new InfrastructureError('CANCELLED', 'opening the host was cancelled'));
  options.startupSignal?.addEventListener('abort', cancel, { once: true });
  if (options.startupSignal?.aborted) cancel();
  const debug = options.debug ?? new DebugTrace(false);
  const notice = (targetName: string, message: string, level?: 'info' | 'warning'): void => {
    options.notice?.(processSecrets.redact(targetName), processSecrets.redact(message), level);
  };
  const runId = uuidv7();
  const engines = new EngineResources();
  const layout = outputLayout(config.output);
  const errors: SerializedError[] = [];
  const failure = (cause: unknown): void => {
    errors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: config.projectRoot, redact: processSecrets.redact }));
  };
  let engine: EngineHost | undefined;
  let reservedResources = options.reservedResources ?? [];
  let tearingDown: Promise<void> | undefined;
  const teardown = (): Promise<void> => {
    tearingDown ??= (async () => {
      try { await engine?.dispose(); } catch (cause) { failure(cause); }
      try {
        await engines.close({ timeoutMs: config.cleanupTimeout, onFailure: failure });
      } catch (cause) { failure(cause); }
    })();
    return tearingDown;
  };
  const cancelled = (): InfrastructureError => new InfrastructureError('CANCELLED', `opening a host on target "${target.name}" was cancelled`);
  try {
    if (signal.aborted) throw cancelled();
    const { resources } = await engines.provision(target, 1, { runId, projectRoot: config.projectRoot, signal, headed: options.headed, notice, reservedResources, overrides: options.overrides });
    reservedResources = [...reservedResources, ...engines.reservedResources(target.engine.name)];
    if (signal.aborted) throw cancelled();
    await options.beforeStart?.(signal, debug);
    if (signal.aborted) throw cancelled();
    const resource = resources?.[0];
    engine = new EngineHost({
      config, target, headed: options.headed, reservedResources, overrides: options.overrides,
      ...(resource === undefined ? {} : { resource }),
      interruptSignal: signal, debug,
      onEvent: (event) => {
        if (event.type === 'notice') notice(target.name, event.message);
        else options.onEvent?.(event);
      },
    });
    await engine.prepare();
    if (signal.aborted) throw cancelled();
  } catch (cause) {
    end.abort();
    await teardown();
    for (const error of errors) {
      if (options.onStartupCleanup) options.onStartupCleanup(error);
      else notice(target.name, error.message);
    }
    throw cause;
  } finally {
    options.startupSignal?.removeEventListener('abort', cancel);
  }
  const host: SessionHost = { config, target, runId, engine, resultsDir: layout.results, debug, signal, services: options.services ?? {} };
  return {
    engine, reservedResources: engines.reservedResources(target.engine.name),
    openSession: (client) => launchSession(host, identify, client, (error) => errors.push(error)),
    close: async () => {
      end.abort();
      await teardown();
      return errors;
    },
  };
}
