import { ConfigurationError, E2EError, InfrastructureError, TestError, withHint, type SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { cancelledError, withAbort } from '@e2e-dev/core/lib/internal/time';
import { isRecord } from '@e2e-dev/core/lib/internal/objects';
import { rejectUnknownOptions } from '@e2e-dev/core/lib/internal/options';
import { launchSession, type AutomationSession } from '@e2e-dev/core/lib/run/automation-session';
import type { ClientEnvironment } from '@e2e-dev/core/lib/run/client';
import { checkContextName, checkOverrides, checkSignal, checkStorage } from '@e2e-dev/core/lib/run/context-options';
import type { EngineHost, RestoredState } from '@e2e-dev/core/lib/run/engine-host';
import { throwClosingErrors } from '@e2e-dev/core/lib/run/host-lifecycle';
import { outputLayout } from '@e2e-dev/core/lib/run/output';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { startHost, type StandaloneHost } from '@e2e-dev/core/lib/run/standalone';
import { restoredStorage } from '@e2e-dev/core/lib/run/storage-blob';
import type { ResolvedConfig } from '../config/project.ts';
import type { LaunchFixture, TestContext } from '../types/context.ts';
import type { ContextRecordings } from './context-recordings.ts';
import type { AttemptGuestSessions, GuestName } from './guests.ts';
import { testContext } from './test-context.ts';

interface Hosting {
  readonly config: ResolvedConfig;
  readonly headed: boolean;
  readonly reservedResources?: Readonly<Record<string, readonly string[]>> | undefined;
  readonly guests: AttemptGuestSessions;
  readonly sessions?: readonly string[];
  restore?(session: string): Promise<RestoredState>;
  readonly recordings: ContextRecordings | undefined;
  readonly engine: EngineHost;
  onLaunchCleanup(error: SerializedError): void;
  notice?(message: string): void;
}

/** Resolve once so storage, replay and the handle all use the same destination. */
function checkOptions(input: unknown, environment: ClientEnvironment, hosting: Hosting) {
  if (!isRecord(input)) throw new TestError('INVALID_ARGUMENT', 'launch() takes an options object with a name');
  rejectUnknownOptions('launch', input, ['name', 'session', 'storage', 'signal', 'overrides', 'target']);
  const { name, session, signal, target: requested } = input;
  checkContextName(name, 'launch()');
  if (processSecrets.redact(name) !== name) throw new TestError('INVALID_ARGUMENT', 'launch() name must not contain a secret');
  if (/^(default|video)$/i.test(name)) throw new TestError('INVALID_ARGUMENT', `launch() cannot use the reserved name "${name}"`);
  checkSignal('launch()', signal);
  if (signal?.aborted) throw new InfrastructureError('CANCELLED', 'launch() was cancelled before it started');
  const storage = checkStorage('launch()', input['storage']);
  const overrides = checkOverrides('launch', input['overrides']);
  const shared = requested === undefined || requested === environment.target.name;
  const destination = shared ? undefined : hosting.config.targets.find((item) => item.name === requested);
  if (!shared && !destination) throw new ConfigurationError('UNKNOWN_TARGET', `launch() needs a configured target name, got ${JSON.stringify(requested)}`);
  if (destination?.app.command !== undefined) {
    throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `launch() cannot start app.command on another target "${destination.name}": start the app separately`);
  }
  if (session !== undefined) {
    if (storage !== undefined) throw new TestError('INVALID_ARGUMENT', 'launch() takes either storage or session, never both');
    if (typeof session !== 'string' || session === '') throw new TestError('INVALID_ARGUMENT', 'launch() session must be the name of a session a setup test saves');
    if (destination) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `launch() cannot restore session "${session}" on "${destination.name}": setup sessions run on the test's own target`);
    if (!hosting.sessions?.includes(session)) {
      throw new ConfigurationError('INVALID_CONFIG', withHint(
        `launch({ name: "${name}", session: "${session}" }) starts from a session the test does not list, so the setup test that saves it may not have run`,
        `add sessions: ["${session}"] to the test's options`,
      ));
    }
  }
  return { name, session, signal, storage, overrides, destination };
}

/** Names stay reserved after close because recordings and artifacts outlive their clients. */
export function createLaunch(environment: ClientEnvironment, hosting: Hosting): LaunchFixture {
  const names = new Set<string>();
  const hosts = new Map<Promise<StandaloneHost>, string>();
  return async (input: unknown) => {
    const { signal: phase, deadline } = environment.budget;
    if (phase.aborted || deadline.expired()) throw new InfrastructureError('CANCELLED', 'launch() called after the test phase ended');
    const options = checkOptions(input, environment, hosting);
    const { name } = options;
    const lower = name.toLowerCase();
    if (names.has(lower)) throw new TestError('INVALID_ARGUMENT', `launch() already used the name "${name}" in this test: use a unique name even after close()`);
    names.add(lower);
    // Escape Windows device names and trailing dots only on disk. The replay actor is always the original name.
    const stem = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name) ? `~${name}` : name;
    const made = { name, key: stem.endsWith('.') ? `${stem}~` : stem };
    const guest = hosting.guests.session(made);
    const opening = openClient(environment, hosting, made, guest, options, hosts, () => names.delete(lower));
    guest.wait(opening);
    try {
      return await opening;
    } catch (cause) {
      guest.failed(cause);
      throw cause;
    }
  };
}

/** Concurrent launches on the same engine must see the reservations acquired before them. */
async function startDedicated(
  hosts: Map<Promise<StandaloneHost>, string>, options: Parameters<typeof startHost>[0],
  identify: Parameters<typeof startHost>[1], signal: AbortSignal,
): Promise<StandaloneHost> {
  const engine = options.target.engine.name;
  const earlier = [...hosts.keys()].filter((host) => hosts.get(host) === engine);
  const pending = withAbort(Promise.allSettled(earlier), signal, cancelledError).then((results) => {
    const held = results.flatMap((result, index) =>
      result.status === 'fulfilled' && hosts.has(earlier[index]!) ? result.value.reservedResources : []);
    return startHost({ ...options, startupSignal: signal, reservedResources: [...(options.reservedResources ?? []), ...held] }, identify);
  });
  hosts.set(pending, engine);
  try {
    const host = await pending;
    return { ...host, close: () => host.close().finally(() => hosts.delete(pending)) };
  } catch (cause) {
    hosts.delete(pending);
    throw cause;
  }
}

/** A client borrows the worker runtime on its own target and owns a host on another. */
async function openClient(
  environment: ClientEnvironment, hosting: Hosting, { name, key }: GuestName,
  guest: ReturnType<AttemptGuestSessions['session']>, options: ReturnType<typeof checkOptions>,
  hosts: Map<Promise<StandaloneHost>, string>, releaseName: () => void,
): Promise<TestContext> {
  const { session, storage, overrides, destination } = options;
  const target = destination ?? environment.target;
  const { config, runId } = environment;
  const identify = () => ({ testId: environment.attempt.testId, segments: ['context', key] });
  const notice = (message: string) => hosting.notice?.(processSecrets.redact(`context "${name}": ${message}`));
  const onCleanup = (error: SerializedError) => {
    if (guest.pending()) hosting.onLaunchCleanup(error);
  };
  const interrupt = hosting.engine.interruptSignal;
  const phase = environment.budget.signal;
  const opening = new AbortController();
  const cancel = () => opening.abort();
  phase.addEventListener('abort', cancel, { once: true });
  const signal = AbortSignal.any([guest.signal, opening.signal, interrupt, ...(options.signal ? [options.signal] : [])]);
  let dedicated: StandaloneHost | undefined;
  let opened: AutomationSession | undefined;
  let closing: Promise<readonly SerializedError[]> | undefined;
  const finish = async () => {
    const errors = await opened?.close() ?? [];
    if (dedicated) return [...errors, ...await dedicated.close()];
    // A pending app error can surface at close even when the handle released cleanly.
    if (errors.some((error) => error.phase === 'cleanup' || error.code === 'CLEANUP_TIMEOUT')) hosting.engine.retire();
    return errors;
  };
  let explicit = false;
  const close = async (byTest: boolean) => {
    explicit ||= byTest;
    const errors = await (closing ??= finish());
    // The test already observed body failures when it explicitly closed the client.
    const remaining = !byTest && explicit ? errors.filter((error) => error.phase !== 'body') : errors;
    throwClosingErrors(remaining, `closing context "${name}"`, `context "${name}": `);
  };
  try {
    const state = storage !== undefined ? restoredStorage('launch()', storage, target) : session === undefined ? undefined : await hosting.restore!(session);
    if (destination) {
      dedicated = await startDedicated(hosts, {
        config, target, headed: hosting.headed, signal: interrupt,
        reservedResources: hosting.reservedResources?.[target.engine.name], overrides,
        notice: (_target, message) => notice(message), onStartupCleanup: onCleanup,
      }, identify, signal);
    }
    const engine = dedicated?.engine ?? hosting.engine;
    opened = await launchSession({
      config, target, engine, debug: engine.debug, runId, resultsDir: outputLayout(config.output).results,
      signal: interrupt, services: environment.services ?? {}, holdSecrets: hosting.guests.holdSecrets,
      onEvent: (event) => { if (event.type === 'notice') notice(event.message); },
    }, identify, {
      signal, parentBudget: environment.budget, agent: environment.agent, report: guest.report, overrides,
      ...(hosting.guests.recordsVideo ? { video: 'best-effort' as const } : {}),
      cancelsOnClose: {
        closed: () => new E2EError('infrastructure', 'CANCELLED', `context "${name}" is closed`),
        cut: (call) => new E2EError('infrastructure', 'CANCELLED', `context "${name}" closed while ${call} was running`),
      },
      ...(state === undefined ? {} : { state }),
      environment: (own) => {
        const cache = hosting.recordings?.cache(name, target, overrides);
        return {
          screenshots: environment.screenshots && { ...environment.screenshots, context: key, artifacts: own.artifacts },
          attempt: { ...own.attempt, titlePath: environment.attempt.titlePath, index: environment.attempt.index },
          agentContext: environment.agentContext, models: environment.models,
          ...(cache === undefined ? {} : { cache }),
        };
      },
    }, onCleanup);
    const client = opened;
    const context = testContext(client.client, target.name, { name, close: () => close(true) });
    if (signal.aborted || !guest.take({
      busy: () => client.steps.busy, abandonRunning: () => client.steps.abandonRunning(),
      settle: async () => { if (!closing && !interrupt.aborted) await client.settle(); },
      close: () => close(false),
    })) throw new InfrastructureError('CANCELLED', `the test that made context "${name}" ended before it was open`);
    return context;
  } catch (cause) {
    for (const error of await finish()) onCleanup(error);
    // Once a session opened, even a failed extension can have produced a video.
    if (!opened) releaseName();
    throw cause;
  } finally {
    phase.removeEventListener('abort', cancel);
  }
}
