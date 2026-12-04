/**
 * The contexts a test makes beside its own with `context.create()`: each a
 * second host of the test's target, on a fresh handle of its engine
 * (`Engine.sibling`), with one session on it. It joins the attempt the way a
 * `launch()` session does (`guest-steps.ts`): its steps are in the test's
 * record under its name, its video and screenshots among the test's
 * artifacts, and it closes with the test. Unlike one, it is built from the
 * attempt's own environment, so its `agent` is the test's, with a replay
 * cache keyed by the context's name.
 */

import { randomBytes } from 'node:crypto';
import type { AgentCacheContext } from '../cache/context.ts';
import type { ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import { ownedGuest, type OwnedGuest } from '../core/internals.ts';
import { isEngineHandle } from '../engine/manifest.ts';
import { protocolEngine } from '../engine/protocol/client.ts';
import { ConfigurationError, E2EError, TestError, withHint } from '../internal/errors.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import { MAX_TIMER_MS } from '../internal/time.ts';
import type { Context, ContextOptions } from '../types.ts';
import type { ContextMaker } from './context.ts';
import { EngineSessions, type RestoredState } from './engine-sessions.ts';
import { createFixtures, DEFAULT_CONTEXT, type AttemptEnvironment } from './fixtures.ts';
import type { AttemptGuests } from './guest-steps.ts';
import { closeGuestSession, closeHost, openWithOutput, throwClosingErrors, type HostOutput } from './host-lifecycle.ts';
import { openWorker, type StandaloneHost } from './standalone.ts';
import type { LaunchedAttempt, StandaloneAttempt } from './standalone-attempt.ts';

/** The inputs a made context's fixtures are built from, as its attempt hands them over. */
type FixtureBase = LaunchedAttempt<EngineSessions>['fixtureBase'];

/** What the attempt a test runs in gives the contexts the test makes. */
export interface ContextHosting {
  /** What the attempt offers the sessions opened in it: the seat a made context takes. */
  readonly guests: AttemptGuests;
  /** The saved sessions the test listed, in its `session` and `sessions` options: the ones a context may start from. */
  readonly sessions: readonly string[];
  /** Loads a saved session of the test's target. */
  restore(session: string): Promise<RestoredState>;
  /**
   * The replay cache of the agent steps of the context called `name`;
   * undefined when the attempt's steps neither replay nor record. `placed`
   * says where a step of the context's own record stands in the test's.
   */
  cache(name: string, placed: (stepIndex: number) => number | undefined): AgentCacheContext | undefined;
  readonly headed: boolean;
  /** The environment the test's engine was given, which the context's engine gets too. */
  readonly env: NodeJS.ProcessEnv;
  /** Progress of a context's engine outside operations, such as a provider's session notice. */
  notice?(message: string): void;
}

/** 1 through 64 characters of the filename alphabet, and never only dots: the name is a video's file name. */
const CONTEXT_NAME_PATTERN = /^(?!\.+$)[A-Za-z0-9_.-]{1,64}$/;
/** The names the attempt gives the sessions a test opens with `launch()`. */
const LAUNCH_NAME_PATTERN = /^launch-\d+$/;
const OFF = { mode: 'off', source: 'default' } as const;

/** The contexts of one attempt: none for most tests. */
export class MadeContexts implements ContextMaker {
  /** The names of the contexts open or opening. */
  private readonly names = new Set<string>();

  /** `environment` is the one the test's own fixtures are built from, without `contexts`. */
  constructor(private readonly environment: Omit<AttemptEnvironment, 'contexts' | 'made'>, private readonly hosting: ContextHosting) {}

  create(options: ContextOptions): Promise<Context> {
    let name: string;
    let handle: ReturnType<typeof protocolEngine>;
    try {
      name = this.checkOptions(options);
      handle = this.siblingEngine();
    } catch (cause) {
      return Promise.reject(cause);
    }
    // Taken before anything is awaited, so a second create() of the same name is refused however long this one takes.
    this.names.add(name);
    return this.open(name, options.session, handle).catch((cause: unknown) => {
      this.names.delete(name);
      throw cause;
    });
  }

  private checkOptions(options: ContextOptions): string {
    if (typeof options !== 'object' || options === null) {
      throw new TestError('INVALID_ARGUMENT', 'context.create() takes { name }, and { session } to start from a saved session');
    }
    rejectUnknownOptions('context.create', options, ['name', 'session']);
    const { name, session } = options;
    if (typeof name !== 'string' || !CONTEXT_NAME_PATTERN.test(name)) {
      throw new TestError('INVALID_ARGUMENT', `context.create() needs a name of 1 through 64 ASCII letters, numbers, "_", "-", or ".", got ${JSON.stringify(name)}: it names the context's steps, video, and recordings`);
    }
    if (name === DEFAULT_CONTEXT) throw new TestError('INVALID_ARGUMENT', `context.create() cannot name a context "${DEFAULT_CONTEXT}": that is the test's own`);
    if (LAUNCH_NAME_PATTERN.test(name)) throw new TestError('INVALID_ARGUMENT', `context.create() cannot name a context "${name}": a session opened with launch() is called that in the report`);
    if (this.names.has(name)) {
      throw new TestError('INVALID_ARGUMENT', `context.create() already made a context named "${name}" in this test, and it is still open: give this one another name, or close that one first`);
    }
    if (session !== undefined) {
      if (typeof session !== 'string' || session === '') throw new TestError('INVALID_ARGUMENT', 'context.create() session must be the name of a session a setup test saves');
      if (!this.hosting.sessions.includes(session)) {
        throw new ConfigurationError(
          'INVALID_CONFIG',
          withHint(
            `context.create({ name: "${name}", session: "${session}" }) starts from a session the test does not list, so the setup test that saves it may not have run`,
            `add sessions: ["${session}"] to the test's options`,
          ),
        );
      }
    }
    return name;
  }

  /** A fresh handle of the test's engine, as the harness drives one. */
  private siblingEngine(): ReturnType<typeof protocolEngine> {
    const { target } = this.environment;
    const { engine } = target;
    if (engine.sibling === undefined) {
      throw new ConfigurationError(
        'UNSUPPORTED_CAPABILITY',
        `context.create() is not supported on target "${target.name}": engine ${engine.name} hosts one context per test (it declares no sibling)`,
      );
    }
    const sibling = engine.sibling();
    if (!isEngineHandle(sibling)) throw new ConfigurationError('INVALID_CONFIG', `engine "${engine.name}": sibling must return an engine handle`);
    // A saved session and a recording are keyed by these, and the test's `context` type is this engine's.
    if (sibling.name !== engine.name || sibling.version !== engine.version || sibling.platform !== engine.platform) {
      throw new ConfigurationError('INVALID_CONFIG', `engine "${engine.name}": sibling must return a handle of the same engine, version, and platform, got ${sibling.name} ${sibling.version} (${sibling.platform})`);
    }
    return protocolEngine(sibling);
  }

  private async open(name: string, session: string | undefined, engine: ReturnType<typeof protocolEngine>): Promise<Context> {
    const { environment, hosting } = this;
    const { guests } = hosting;
    // The seat is reserved before anything is awaited, so what opens is this test's however long it takes.
    // One seat for the host and its session: the context is both, and its close ends both.
    const guest = ownedGuest(guests, name);
    const cancelled = guest.signal ?? new AbortController().signal;
    // The app's processes run for the test's own target already; this host only drives the app.
    const target: ResolvedTarget = {
      ...environment.target, engine, trace: OFF, video: OFF,
      app: { ...environment.target.app, command: undefined, readyUrl: undefined },
    };
    try {
      const state = session === undefined ? undefined : await hosting.restore(session);
      const { opened } = await openWithOutput(undefined, 'e2e-context-', async (output) => {
        // Only what the test's record lists goes to the artifact store: the copies the attempt takes of the context's video and screenshots.
        const config: ResolvedConfig = { ...environment.config, output: output.dir, artifactStore: undefined };
        const notice = hosting.notice?.bind(hosting);
        const host = await openWorker<EngineSessions, FixtureBase>(
          {
            config, target, env: hosting.env, headed: hosting.headed, hostId: randomBytes(12).toString('hex'),
            signal: cancelled,
            services: environment.services,
            ...(environment.debug === undefined ? {} : { debug: environment.debug }),
            ...(notice === undefined ? {} : { notice: (_target: string, message: string) => notice(`context "${name}": ${message}`) }),
          },
          {
            claimsEngine: true,
            holdsRegistry: false,
            sessions: (options) => new EngineSessions(options),
            identity: () => ({ testId: environment.attempt.testId, segments: ['context', name] }),
            launched: ({ fixtureBase }) => fixtureBase,
          },
        );
        return this.openSession(name, host, output, state, guest, cancelled);
      });
      return opened;
    } catch (cause) {
      guest.failed(cause);
      throw cause;
    }
  }

  /** Opens the context's one session on `host`, and hands both to the attempt. Closes the host itself when it fails. */
  private async openSession(
    name: string,
    host: StandaloneHost<FixtureBase>,
    output: HostOutput,
    state: RestoredState | undefined,
    guest: OwnedGuest,
    cancelled: AbortSignal,
  ): Promise<Context> {
    const { environment, hosting } = this;
    let attempt: StandaloneAttempt<FixtureBase> | undefined;
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closing ??= (async () => {
        const opened = attempt;
        try {
          throwClosingErrors(
            await closeHost({ session: async () => (opened === undefined ? [] : closeGuestSession(opened, guest)), host, output }),
            `closing context "${name}"`,
            `context "${name}": `,
          );
        } finally {
          this.names.delete(name);
        }
      })();
      return closing;
    };
    try {
      const opened = await host.openAttempt({
        signal: cancelled,
        // No deadline of its own: each operation keeps its timeout, and the context ends with the test.
        timeoutMs: MAX_TIMER_MS,
        agent: environment.agent,
        mirror: (progress, record) => {
          guest.mirror(progress, record);
          // A check that passed here confirms what the test's other contexts did before it, as one of the test's own does.
          if (progress.phase === 'end' && attempt !== undefined) guest.verified(attempt.steps.lastVerifiedStepIndex);
        },
        onScreenshot: guest.screenshot,
        ...(guest.recordsVideo ? { video: { keep: 'always', policy: 'best-effort' } as const } : {}),
        cancelsOnClose: {
          closed: () => new E2EError('infrastructure', 'CANCELLED', `context "${name}" is closed`),
          cut: (call) => new E2EError('infrastructure', 'CANCELLED', `context "${name}" closed while ${call} was running`),
        },
        ...(state === undefined ? {} : { state }),
      });
      attempt = opened;
      if (!guest.attach({ root: environment.config.projectRoot, busy: () => opened.steps.busy, abandonRunning: () => opened.steps.abandonRunning(), close })) {
        throw new E2EError('infrastructure', 'CANCELLED', `the test that made context "${name}" ended before it was open`);
      }
      const base = opened.extra;
      const cache = hosting.cache(name, guest.placed);
      const { test } = environment;
      const { fixtures } = createFixtures({
        ...base,
        // `toHaveScreenshot` keeps the context's screenshots beside the test file too; `made` names the unnamed ones apart from the test's own.
        ...(test === undefined ? {} : { test }),
        attempt: { ...base.attempt, titlePath: environment.attempt.titlePath, index: environment.attempt.index },
        budget: opened.budget,
        agent: environment.agent,
        agentContext: environment.agentContext,
        models: environment.models,
        ...(cache === undefined ? {} : { cache }),
        contexts: this,
        made: { name, close },
      });
      return fixtures.context;
    } catch (cause) {
      await close().catch(() => undefined);
      throw cause;
    }
  }
}
