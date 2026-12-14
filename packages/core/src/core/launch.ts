/** Standalone automation. A direct launch owns its engine, a prepared one borrows it. */
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Engine } from '../engine/index.ts';
import { canonicalDigest } from '../internal/ids.ts';
import { snapshotJsonOptions } from '../internal/json-value.ts';
import { createAgentCacheContext, settleStagedTraces } from '../cache/context.ts';
import { storedRecordingsFor, type StoredRecordings } from '../cache/rekeyed.ts';
import { checkPlainTools, runLimits } from '../config/agent.ts';
import { envName } from '../config/secrets.ts';
import { checkTargetApp, resolveTargetApp } from '../config/app.ts';
import { basicAuthPasswords, checkBasicAuthSecrets } from '../config/basic-auth.ts';
import { isCiMode, resolveAgents, resolveCacheConfig, resolveSecrets, type ResolvedConfig, type ResolvedTarget } from '../config/resolve.ts';
import { engineProblem } from '../engine/results.ts';
import type { SessionEvent } from '../engine/session.ts';
import { tell } from '../engine/session-routes.ts';
import { classifyErrors, ConfigurationError, E2EError, isE2EError, TestError } from '../internal/errors.ts';
import { obj } from '../internal/objects.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import { NEVER_ABORTS, cancelledError, waitAtMost, withAbort } from '../internal/time.ts';
import { createLaunchedContext } from '../run/context.ts';
import { checkContextName, checkSignal, checkStorage } from '../run/context-options.ts';
import { closeHost, closeSession, openWithOutput, throwClosingErrors, type ClosingFailure, type HostOutput } from '../run/host-lifecycle.ts';
import { redactOpening, redactOpeningError } from '../run/redact-opening.ts';
import { registerProviderKeys, shareLaunchSecrets } from '../run/secrecy.ts';
import { targetIdentity } from '../run/sessions.ts';
import { restoredStorage, restorableStorage } from '../run/storage-blob.ts';
import { openCoreHost, type StandaloneHost } from '../run/standalone.ts';
import { ModelAdapters } from '../run/model-adapters.ts';
import type { AppConfig, CacheConfig, CacheMode, SecretsConfig } from '../types.ts';
import type { AgentsConfig } from '../types/agent-config.ts';
import type { Context, ContextOptions, LaunchEngine } from '../types/context.ts';
import { FailureWatch } from './internals.ts';

export interface LaunchOptions<Options extends object = object> extends ContextOptions {
  /** Engine-specific settings for this client. */
  readonly options?: Options | undefined;
  /** The app: `url` on a browser; `bundleId` or `appPath` on a device, and `linkBase` for `screen.navigate(path)` there. */
  readonly app?: AppConfig | undefined;
  /**
   * Secret values by name, at least 6 characters each. Read one with
   * `secrets.get(name)` and pass it to `fill`, `app.basicAuth`, or an
   * agent's params; an agent receives it by name only. The values are
   * redacted from what `screen.tree()` and the agent read, and from the
   * errors a context throws. A locator read such as `textContent()` returns
   * the page's text as it is. A value is a string or, as in `config.secrets`,
   * a function that returns one; given here, it wins over an
   * `E2E_SECRET_<NAME>` variable of the same name.
   */
  readonly secrets?: SecretsConfig | undefined;
  /**
   * The agents `context.agent` runs, as `e2e.config.ts` declares them:
   * `{ default: { model } }`. The AI SDK loads on the first agent call, not
   * before.
   */
  readonly agents?: AgentsConfig | undefined;
  /** The replay cache of `agent.act`, as `e2e.config.ts` declares it; default `'off'`. */
  readonly cache?: CacheConfig | CacheMode | undefined;
  /** Shows the browser window; default false. Devices ignore it. */
  readonly headed?: boolean | undefined;
  /**
   * Default timeout of one operation in milliseconds: an action, a wait, a
   * read, `screen.navigate()` or `app.open()`, and the engine's start.
   * Without it an action, a wait, or a read gets 30000, a navigation or an
   * open 120000, and the engine's start 60000. An agent step has its own, `act`'s
   * `timeout`.
   */
  readonly timeout?: number | undefined;
  /**
   * Where screenshots, downloads, and recordings are written, from `cwd`.
   * Default: a fresh directory under the system temp directory, deleted
   * when the context or its prepared engine closes.
   */
  readonly artifactsDir?: string | undefined;
  /** The directory upload paths and relative files resolve against, `artifactsDir` and the cache directory included; default `process.cwd()`. */
  readonly cwd?: string | undefined;
  /**
   * What happened outside operations, on any context:
   * - `notice`: progress such as provisioning, downloads, device leases.
   * - `console`, `pageError`, `network`, `system`, `navigation`: what the app
   *   did on its own.
   * - `error`: a failure the engine met on a path no call awaited, such as a
   *   throwing route handler, as a copy without its `cause`. The context's
   *   dispose fails with it too, not the next call.
   *
   * Every event arrives with the secrets redacted, the `app.basicAuth`
   * password among them. What it throws is ignored.
   */
  readonly onEvent?: ((event: SessionEvent) => void) | undefined;
}

const LAUNCH_OPTION_KEYS = ['name', 'options', 'app', 'secrets', 'storage', 'agents', 'cache', 'headed', 'timeout', 'signal', 'artifactsDir', 'cwd', 'onEvent'] as const;
/** The finished steps a context keeps, what its agent reads as the steps before its own; a bot's context runs for days. */
const RETAINED_STEPS = 500;

type OptionsOf<E> = E extends Engine<unknown, string, infer _Extension, infer Options>
  ? keyof Options extends never ? never : Options
  : never;

const prepared = Symbol('prepared');

/** A process-local owner. Nothing starts before its first launch. */
export interface PreparedEngine<E extends LaunchEngine> extends AsyncDisposable {
  readonly [prepared]: { readonly engine: E; open(options: LaunchOptions, checked: CheckedLaunch): Promise<Context> };
  close(): Promise<void>;
}

/** Share one runtime across independent clients until the owner closes. */
export function prepare<E extends LaunchEngine>(engine: E): PreparedEngine<E> {
  checkEngine(engine);
  const startup = new AbortController();
  const startupCleanup: ClosingFailure[] = [];
  const opening = new Map<Promise<Context>, AbortController>();
  let running: Family | undefined;
  let started: Promise<Family> | undefined;
  let settings: object | undefined;
  let closing: Promise<void> | undefined;

  const open = async (options: LaunchOptions, checked: CheckedLaunch): Promise<Context> => {
    if (closing !== undefined) throw cancelledError();
    const { signal, storage: _storage, name, options: _profile, cwd: _cwd, ...shared } = options;
    const requested = obj({ ...shared, cwd: checked.projectRoot });
    if (started === undefined) {
      const resolved = resolveLaunchConfig(engine, shared, checked);
      settings = snapshotSettings(requested);
      started = startFamily({ ...shared, signal: startup.signal }, checked, resolved, startupCleanup).then((family) => {
        running = family;
        return family;
      });
    } else if (!isDeepStrictEqual(settings, requested)) {
      throw new TestError('INVALID_ARGUMENT', 'launch() on a prepared engine requires the same runtime settings. Only name, options, storage and signal can vary between clients.');
    }
    const startupSignal = signal ? AbortSignal.any([signal, startup.signal]) : startup.signal;
    const family = await withAbort(started, startupSignal, cancelledError);
    if (closing !== undefined) throw cancelledError();
    const controller = new AbortController();
    const clientSignal = signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);
    const own: ContextLifetime = { dedicated: false };
    const pending = openClient(family, { storage: checked.storage, name, signal: clientSignal, options: checked.profile }, own);
    opening.set(pending, controller);
    // Until acquisition the caller can leave immediately. The owner still waits for cleanup of a late handle.
    const settled = () => opening.delete(pending);
    void pending.then(settled, settled);
    try {
      return await withAbort(pending, clientSignal, cancelledError);
    } catch (cause) {
      // Once a handle exists, cancellation must finish closing it before returning its slot.
      if (own.acquired && clientSignal.aborted) return pending;
      throw cause;
    }
  };

  const close = (): Promise<void> => {
    closing ??= Promise.resolve().then(async () => {
      // Cancelling the host before clients settle would lose async errors and verified recordings.
      if (!running) startup.abort();
      for (const controller of opening.values()) controller.abort(contextDisposed());
      const family = await started?.catch(() => undefined);
      if (!family) return throwClosingErrors(startupCleanup, 'closing the prepared engine');
      await Promise.allSettled(opening.keys());
      const results = await Promise.allSettled([...family.open].map((own) => closeContext(family, own)));
      const errors: ClosingFailure[] = results.flatMap((result) => result.status === 'rejected' ? classifyErrors(result.reason) : []);
      errors.push(...await disposeFamily(family));
      throwClosingErrors(errors, 'closing the prepared engine');
    });
    return closing;
  };
  return Object.freeze({ [prepared]: { engine, open }, close, [Symbol.asyncDispose]: close });
}

/** Open one isolated context on a fresh or explicitly shared engine. */
export function launch<E extends LaunchEngine>(engine: PreparedEngine<E>, options?: LaunchOptions<OptionsOf<NoInfer<E>>>): Promise<Context<E>>;
export function launch<E extends LaunchEngine>(engine: E, options?: LaunchOptions<OptionsOf<NoInfer<E>>>): Promise<Context<E>>;
export async function launch(engine: LaunchEngine | PreparedEngine<LaunchEngine>, options: LaunchOptions = {}): Promise<Context> {
  if (typeof engine === 'object' && engine !== null && prepared in engine) {
    return engine[prepared].open(options, checkLaunch(options));
  }
  checkEngine(engine);
  const checked = checkLaunch(options);
  const { name, signal } = options;
  const family = await startFamily(options, checked, resolveLaunchConfig(engine, options, checked));
  return openClient(family, { name, signal, storage: checked.storage, options: checked.profile }, { dedicated: true });
}

/** Copy configuration records without cloning stateful agent executors, models or secret handles. */
function snapshotSettings(options: LaunchOptions): object {
  const { app, secrets, agents, cache } = options;
  return {
    ...options,
    ...(app && { app: {
      ...app,
      ...(app.basicAuth && { basicAuth: { ...app.basicAuth } }),
      ...(app.launchArguments && { launchArguments: structuredClone(app.launchArguments) }),
      ...(app.headers && { headers: { ...app.headers } }),
      ...(app.permissions && { permissions: structuredClone(app.permissions) }),
    } }),
    ...(secrets && { secrets: { ...secrets } }),
    ...(agents && { agents: Object.fromEntries(Object.entries(agents).map(([name, agent]) => [name, agent && {
      ...agent,
      ...(agent.tools && { tools: { ...agent.tools } }),
      ...(agent.providerOptions && { providerOptions: Object.fromEntries(
        Object.entries(agent.providerOptions).map(([provider, values]) => [provider, values && { ...values }]),
      ) }),
    }])) }),
    ...(typeof cache === 'object' && { cache: { ...cache } }),
  };
}

/** What `launch` reads off its arguments before it opens anything. */
interface CheckedLaunch {
  readonly timeout: number | undefined;
  readonly projectRoot: string;
  readonly artifactsDir: string | undefined;
  readonly storage: Blob | undefined;
  readonly profile: object | undefined;
}

function checkEngine(engine: unknown): void {
  if (typeof engine !== 'object' || engine === null) {
    const got = typeof engine === 'function' ? 'a function' : engine === null ? 'null' : typeof engine;
    throw new TestError('INVALID_ARGUMENT', `launch takes an engine as its first argument and got ${got}: call the engine's factory, such as launch(web()) with web from @e2e-dev/web/engine`);
  }
  const problem = engineProblem(engine);
  if (problem !== undefined) {
    throw new TestError('INVALID_ARGUMENT', `launch takes an engine as its first argument (${problem})`);
  }
}

function checkLaunch(options: LaunchOptions): CheckedLaunch {
  rejectUnknownOptions('launch', options, LAUNCH_OPTION_KEYS);
  if (options.name !== undefined) checkContextName(options.name, 'launch()');
  const profile = options.options;
  if (profile !== undefined) {
    if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) throw new TestError('INVALID_ARGUMENT', 'launch options must be an object');
  }
  if (options.app !== undefined) checkLaunchApp(options.app);
  checkSignal('launch', options.signal);
  // Before anything is prepared: an aborted launch downloads no browser and leases no device.
  if (options.signal?.aborted === true) throw new E2EError('infrastructure', 'CANCELLED', 'launch was cancelled before it started');
  const timeout = options.timeout;
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout <= 0)) {
    throw new TestError('INVALID_ARGUMENT', 'launch timeout must be a positive integer number of milliseconds');
  }
  return {
    timeout,
    // It throws for a `cwd` that is no path, or a working directory deleted under the process.
    projectRoot: path.resolve(options.cwd ?? process.cwd()),
    artifactsDir: options.artifactsDir,
    storage: checkStorage('launch', options.storage),
    profile: profile === undefined ? undefined : snapshotJsonOptions(profile, 'launch options'),
  };
}

/** Refuses an app `launch` cannot drive. The rest is the engine's `validate`'s to check, when the app is resolved. */
function checkLaunchApp(app: unknown): void {
  if (typeof app !== 'object' || app === null || Array.isArray(app)) {
    throw new TestError('INVALID_ARGUMENT', `launch app must be an object, got ${app === null ? 'null' : Array.isArray(app) ? 'an array' : typeof app}`);
  }
  const refused = ['command', 'readyUrl', 'environment'].find((key) => Object.hasOwn(app, key));
  if (refused === 'environment') throw new TestError('INVALID_ARGUMENT', 'launch app does not take environment: launch writes no report to label');
  if (refused !== undefined) throw new TestError('INVALID_ARGUMENT', `launch app does not take ${refused}: launch runs no app process, so start the app before launch()`);
}

/** Resources shared by all contexts launched on the same engine. */
interface Family {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly host: StandaloneHost;
  readonly recordings: StoredRecordings | undefined;
  readonly timeout: number | undefined;
  readonly output: HostOutput;
  readonly withdrawSecrets: () => void;
  /** Each context holds the runtime from the start of opening until its session finishes closing. */
  readonly open: Set<ContextLifetime>;
  /** Cleanup failures from unsuccessful openings, reported when the context or its prepared engine closes. */
  readonly lostCleanups: ClosingFailure[];
}

interface ContextLifetime {
  readonly dedicated: boolean;
  acquired?: boolean;
  /** Set as soon as the attempt opens, before the engine builds its context members. */
  closeAttempt?: () => Promise<ClosingFailure[]>;
  /** Shared by close(), async disposal and any reentrant close from an abort listener. */
  closing?: Promise<void>;
}

type LaunchConfig = { target: ResolvedTarget; config: Omit<ResolvedConfig, 'output'> };

/** Validate storage before memoizing startup or provisioning anything. */
function resolveLaunchConfig(engine: LaunchEngine, options: LaunchOptions, checked: CheckedLaunch): LaunchConfig {
  try {
    const env = process.env;
    // Before the engine prepares with it: a failure there can quote a key only this environment holds.
    registerProviderKeys(env);
    const secrets = options.secrets === undefined ? undefined : Object.fromEntries(
      Object.entries(options.secrets).map(([name, value]) => [name, value === undefined ? env[envName('E2E_SECRET', name)] : value]),
    );
    const { platform } = engine;
    const declaredApp = checkTargetApp(platform, engine, options.app);
    const target = { name: platform, platform, engine, app: resolveTargetApp(platform, declaredApp, checked.projectRoot) };
    const auth = resolveSecrets(secrets === undefined ? {} : { secrets }, env, basicAuthPasswords([target]));
    checkBasicAuthSecrets([target], auth.secrets, auth.credentials);
    const agents = resolveAgents(options.agents, undefined);
    for (const [name, agent] of agents.agents) {
      checkPlainTools(agent.tools, `agents.${name}`, (message) => new ConfigurationError('INVALID_CONFIG', message));
    }
    const ci = isCiMode(env);
    const { cache } = resolveCacheConfig(options.cache ?? 'off', ci, checked.projectRoot, {}, env);
    if (checked.storage !== undefined) restorableStorage('launch()', checked.storage, target);
    return {
      target,
      config: {
        ...auth, ...agents, limits: runLimits(agents.agents.values()), ci, cache,
        projectRoot: checked.projectRoot, artifactStore: undefined, timeout: 120_000, cleanupTimeout: 30_000,
        launchTimeout: checked.timeout ?? 60_000, actionTimeout: checked.timeout ?? 30_000, assertionTimeout: checked.timeout ?? 5_000,
      },
    };
  } catch (cause) {
    throw redactOpeningError(cause);
  }
}

/** Starts the runtime once. Each launch opens its own client. */
async function startFamily(options: LaunchOptions, checked: CheckedLaunch, { config: resolved, target }: LaunchConfig, ownerErrors?: ClosingFailure[]): Promise<Family> {
  const cleanup = ownerErrors ?? [];
  const withdrawSecrets = shareLaunchSecrets(resolved.allSecrets);
  try {
    const { opened, output } = await openWithOutput(checked.artifactsDir === undefined ? undefined : path.resolve(checked.projectRoot, checked.artifactsDir), 'e2e-core-', ({ dir }) => redactOpening(async () => {
      const config: ResolvedConfig = { ...resolved, output: dir };
      const listener = options.onEvent;
      // Wrapped once here, where the program's listener enters: a throw or a rejection of an async one is the program's.
      const onEvent = listener === undefined ? undefined : (event: SessionEvent) => tell(listener, event);
      const host = await openCoreHost({
        onStartupCleanup: (error) => cleanup.push(error),
        config, target, env: process.env, headed: options.headed ?? false,
        // Artifact paths must be distinct even across processes sharing an output directory.
        hostId: randomBytes(12).toString('hex'),
        signal: options.signal ?? NEVER_ABORTS,
        onEvent,
        ...(onEvent === undefined ? {} : { notice: (_target: string, message: string) => onEvent({ type: 'notice', message }) }),
      });
      return { config, target, host };
    }));
    return {
      ...opened, output, withdrawSecrets, recordings: storedRecordingsFor(opened.config.cache),
      timeout: checked.timeout, open: new Set(), lostCleanups: [],
    };
  } catch (cause) {
    withdrawSecrets();
    if (!ownerErrors && cleanup.length > 0) {
      const errors = cleanup.map(({ category, code, message }) => new E2EError(category, code, message));
      throw launchFailure(cause, errors);
    }
    throw cause;
  }
}

/** Keep the launch code available even when teardown also failed. */
function launchFailure(cause: unknown, cleanup: readonly ClosingFailure[]): AggregateError {
  const message = cause instanceof Error ? cause.message : String(cause);
  const failure = new AggregateError([cause, ...cleanup], `launch() failed, and so did closing what it opened: ${message}`, { cause });
  return isE2EError(cause) ? Object.assign(failure, { code: cause.code }) : failure;
}

type Opening = ContextOptions & { readonly options?: object | undefined };

async function openClient(family: Family, options: Opening, own: ContextLifetime): Promise<Context> {
  family.open.add(own);
  try {
    return await openSession(family, own, options);
  } catch (cause) {
    try {
      await closeContext(family, own, true);
    } catch (cleanup) {
      throw launchFailure(cause, classifyErrors(cleanup));
    }
    throw cause;
  }
}

/** Releases a context's share only after its calls, recordings and engine handle have settled. */
function closeContext(family: Family, own: ContextLifetime, failedToOpen = false): Promise<void> {
  // Publish before cancellation so a synchronous abort listener calling close() joins this close.
  own.closing ??= Promise.resolve().then(async () => {
    const errors: ClosingFailure[] = await own.closeAttempt?.().catch(classifyErrors) ?? [];
    family.open.delete(own);
    if (own.dedicated) {
      errors.push(...await disposeFamily(family));
    } else if (failedToOpen) {
      // The caller receives the opening error. The owner reports any cleanup failures.
      family.lostCleanups.push(...errors);
      return;
    }
    throwClosingErrors(errors, 'disposing of the context');
  });
  return own.closing;
}

async function disposeFamily(family: Family): Promise<ClosingFailure[]> {
  try {
    return await closeHost({ session: async () => family.lostCleanups, host: family.host, output: family.output });
  } finally {
    family.withdrawSecrets();
  }
}

function contextDisposed(): E2EError {
  return new E2EError('infrastructure', 'CANCELLED', 'the context is disposed of');
}

/** Opens the context's session and builds the members its engine supplies. */
async function openSession(family: Family, own: ContextLifetime, options: Opening): Promise<Context> {
  const { config, target } = family;
  const { storage, signal = NEVER_ABORTS } = options;
  const close = (): Promise<void> => closeContext(family, own);
  // Preparation can take long enough for a Blob to expire. Check again here and once more as it restores.
  const restored = storage === undefined ? undefined : restoredStorage('launch()', storage, target);
  const failures = new FailureWatch();
  const cache = createAgentCacheContext({
    cache: config.cache,
    projectRoot: config.projectRoot,
    projectId: '@e2e-dev/core',
    testId: `core:${options.name ?? 'default'}${options.options === undefined ? '' : ':' + canonicalDigest(options.options)}`,
    target: targetIdentity(target),
    attemptIndex: 0,
    recordings: family.recordings,
  });
  // An engine's open or storage restore can fail with a cause holding a cookie or a proxy password; none of it leaves core.
  const opened = await redactOpening(() => family.host.openSession({
    signal,
    options: options.options,
    onAcquired: () => { own.acquired = true; },
    onProgress: failures.onProgress,
    cancelsOnClose: {
      closed: contextDisposed,
      cut: (call) => new E2EError('infrastructure', 'CANCELLED', `the context was disposed of while ${call} was running`),
    },
    // No report stands between an operation's error and the program, so the error itself is classified and redacted.
    redactThrown: true,
    retainSteps: RETAINED_STEPS,
    ...(restored === undefined ? {} : { state: restored }),
    environment: () => ({
      ...(cache === undefined ? {} : { cache }),
      // A model failure a program caught belongs to that call alone.
      models: new ModelAdapters(),
    }),
  }));
  own.closeAttempt = async () => {
    // Cancellation cuts running calls immediately. Only steps verified before close can confirm recordings.
    const settlement = opened.budget.signal.aborted ? undefined : failures.settlement(opened.steps);
    opened.cancel();
    const flush = cache === undefined ? [] : [() => waitAtMost(settleStagedTraces(cache, settlement), config.cleanupTimeout)];
    return closeSession(opened, flush);
  };
  failures.watch(opened.steps);
  if (family.timeout !== undefined) {
    opened.agentRuntime.engine.setDefaultTimeouts({ action: family.timeout, assertion: family.timeout, lifecycle: family.timeout });
  }
  // Redact extension failures while the session is open and its secrets are still known.
  const context = await redactOpening(async () => createLaunchedContext(opened.client.context, () => opened.client.agent, close));
  // The attempt also follows the launch signal, which may have aborted while building engine members.
  if (opened.signal.aborted) {
    throw new E2EError('infrastructure', 'CANCELLED', 'the context was cancelled while it was opening');
  }
  return Object.freeze(context);
}
