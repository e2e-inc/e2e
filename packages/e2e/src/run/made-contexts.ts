/** Each context.create() opens an isolated client on the test's engine. The runner owns its name, report and cleanup. */

import type { TestContext, TestContextOptions } from '../types/context.ts';
import { testContext } from './test-context.ts';
import type { AgentCacheContext } from '@e2e-dev/core/lib/cache/context';
import { ConfigurationError, E2EError, TestError, withHint } from '@e2e-dev/core/lib/internal/errors';
import { rejectUnknownOptions } from '@e2e-dev/core/lib/internal/options';
import { checkContextName, checkSignal, checkStorage } from '@e2e-dev/core/lib/run/context-options';
import { restoredStorage } from '@e2e-dev/core/lib/run/storage-blob';
import type { EngineHost, RestoredState } from '@e2e-dev/core/lib/run/engine-host';
import type { ClientEnvironment } from '@e2e-dev/core/lib/run/client';
import type { AttemptGuestSessions, GuestName } from './guests.ts';
import { cleanupFailure, openWithOutput, throwClosingErrors, type ClosingFailure, type HostOutput } from '@e2e-dev/core/lib/run/host-lifecycle';
import { launchSession, type AutomationSession, type SessionHost } from '@e2e-dev/core/lib/run/automation-session';
import { outputLayout } from '@e2e-dev/core/lib/run/output';

/**
 * The names a context may not take, each with why: a context's files are
 * named after it beside the test's own, on a disk that may not tell case
 * apart. A later part of a video needs none: it is `<key>~part<n>`, and `~`
 * is in no name.
 */
const TAKEN_NAMES: readonly (readonly [RegExp, string])[] = [
  [/^default$/i, "that is the test's own"],
  [/^video$/i, "the test's own video is called that"],
];

function checkTestContextName(name: unknown): asserts name is string {
  checkContextName(name, 'context.create()');
  const taken = TAKEN_NAMES.find(([pattern]) => pattern.test(name));
  if (taken !== undefined) throw new TestError('INVALID_ARGUMENT', `context.create() cannot name a context "${name}": ${taken[1]}`);
}

/** Reads both options before a context reserves a name or opens an engine handle. */
function contextState(options: object | undefined): Pick<TestContextOptions, 'storage' | 'signal'> {
  if (options === undefined) return {};
  const storage = checkStorage('context.create()', Reflect.get(options, 'storage'));
  const signal: unknown = Reflect.get(options, 'signal');
  checkSignal('context.create()', signal);
  if (signal?.aborted === true) throw new E2EError('infrastructure', 'CANCELLED', 'context.create() was cancelled before it started');
  return { storage, signal };
}

/** What the attempt a test runs in gives the contexts the test makes. */
export interface ContextHosting {
  readonly guests: AttemptGuestSessions;
  /** The saved sessions the test listed, in its `session` and `sessions` options: the ones a context may start from. */
  readonly sessions: readonly string[];
  /** Loads a saved session of the test's target. */
  restore(session: string): Promise<RestoredState>;
  /**
   * The replay cache of the agent steps of the context whose key is `key`;
   * undefined when the attempt's steps neither replay nor record. `placed`
   * says where a step of the context's own record stands in the test's.
   */
  cache(key: string, placed: (stepIndex: number) => number | undefined): AgentCacheContext | undefined;
  readonly engine: EngineHost;
  /** Progress of a context's engine outside operations, such as a provider's session notice. */
  notice?(message: string): void;
}


/** A name a test's context took for as long as it is open, with the key its files are named after. */
export interface NamedContext extends GuestName {
  /** Frees the name once the context closed: the next context of that name opens under a key of its own. */
  release(): void;
  /** Frees the name and its key, for a context that never opened: the next of its name takes that key, so a retry keeps its recordings' keys from run to run. */
  giveBack(): void;
}

/** The names of the contexts one test made: their files sit beside each other, on a disk that may not tell case apart. */
export class ContextNames {
  /** The names of the contexts open or opening, in lower case. */
  private readonly open = new Set<string>();
  /** How many contexts the test made under each name, in lower case. */
  private readonly made = new Map<string, number>();

  /** Skips explicit names and contexts previously opened in this test. */
  private nextName(): string {
    let count = 1;
    while ((this.made.get(`context-${count}`) ?? 0) > 0) count += 1;
    return `context-${count}`;
  }

  /**
   * Takes `name` for a context opening now, with its key: the name, and from
   * the second context of that name on, its count too. The agent's
   * recordings, the unnamed screenshots, and the video are all named after
   * the key, so a name taken again after its context closed starts apart
   * from the first in each. `~` is in no name, so no key is another's.
   */
  take(name = this.nextName()): NamedContext {
    const lower = name.toLowerCase();
    if (this.open.has(lower)) {
      throw new TestError('INVALID_ARGUMENT', `context.create() already made a context named "${name}" in this test, and it is still open (case does not tell two names apart): give this one another name, or close that one first`);
    }
    this.open.add(lower);
    const count = (this.made.get(lower) ?? 0) + 1;
    this.made.set(lower, count);
    let held = true;
    let counted = true;
    const release = (): void => {
      if (!held) return;
      held = false;
      this.open.delete(lower);
    };
    return {
      name,
      key: count === 1 ? name : `${name}~${count}`,
      release,
      giveBack: () => {
        release();
        if (!counted) return;
        counted = false;
        // A failed opening frees the name before it gives the count back, so a retry may have counted past it meanwhile; its key stays its own.
        if (this.made.get(lower) === count) this.made.set(lower, count - 1);
      },
    };
  }
}

type Guest = ReturnType<AttemptGuestSessions['session']>;

/** The contexts of one attempt: none for most tests. */
export class MadeContexts {
  private readonly names = new ContextNames();

  /** `environment` is the one the test's own fixtures are built from, without its owner, which holds this. */
  constructor(private readonly environment: ClientEnvironment, private readonly hosting: ContextHosting) {}

  create(options: unknown = {}): Promise<TestContext> {
    let checked: TestContextOptions;
    let made: NamedContext;
    try {
      checked = this.checkOptions(options);
      // Taken before anything is awaited, so a second create() of the same name is refused however long this one takes.
      made = this.names.take(checked.name);
    } catch (cause) {
      return Promise.reject(cause);
    }
    const guest = this.hosting.guests.session(made);
    const opening = this.open(made, guest, checked).catch((cause: unknown) => {
      if (guest.steps) made.release();
      else made.giveBack();
      guest.failed(cause);
      throw cause;
    });
    guest.wait(opening);
    // The runner observes cleanup. A caller that forgets to await a failed create() must still see an unhandled rejection.
    return opening.then((context) => context);
  }

  private checkOptions(options: unknown): TestContextOptions {
    if (typeof options !== 'object' || options === null) {
      throw new TestError('INVALID_ARGUMENT', 'context.create() takes an options object');
    }
    rejectUnknownOptions('context.create', options, ['name', 'session', 'storage', 'signal']);
    const name: unknown = Reflect.get(options, 'name');
    const session: unknown = Reflect.get(options, 'session');
    if (name !== undefined) checkTestContextName(name);
    const { storage, signal } = contextState(options);
    if (session === undefined) return { name, storage, signal };
    if (storage !== undefined) throw new TestError('INVALID_ARGUMENT', 'context.create() takes either storage or session, never both');
    if (typeof session !== 'string' || session === '') throw new TestError('INVALID_ARGUMENT', 'context.create() session must be the name of a session a setup test saves');
    if (!this.hosting.sessions.includes(session)) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        withHint(
          `context.create({ ${name === undefined ? '' : `name: "${name}", `}session: "${session}" }) starts from a session the test does not list, so the setup test that saves it may not have run`,
          `add sessions: ["${session}"] to the test's options`,
        ),
      );
    }
    return { name, session, signal };
  }

  private async open(made: NamedContext, guest: Guest, options: TestContextOptions): Promise<TestContext> {
    const { environment, hosting } = this;
    const { name } = made;
    const { target } = environment;
    const { session, storage, signal } = options;
    const state = storage !== undefined ? restoredStorage('context.create()', storage, target) : session === undefined ? undefined : await hosting.restore(session);
    const { opened } = await openWithOutput(undefined, 'e2e-context-', async (output) => {
      // Only what the test's record lists goes to the artifact store: the copies the attempt takes of the context's video and screenshots.
      const config = { ...environment.config, output: output.dir, artifactStore: undefined };
      const notice = hosting.notice?.bind(hosting);
      let released = false;
      const held: (() => void)[] = [];
      const release = (): void => {
        released = true;
        for (const each of held.splice(0)) each();
      };
      const host: SessionHost = {
        config, target, engine: hosting.engine, debug: hosting.engine.debug,
        runId: environment.runId, resultsDir: outputLayout(output.dir).results,
        signal: signal === undefined ? guest.signal : AbortSignal.any([guest.signal, signal]),
        services: environment.services ?? {},
        holdSecrets: (each) => (released ? each() : void held.push(each)),
        onEvent: (event) => {
          if (event.type === 'notice') notice?.(`context "${name}": ${event.message}`);
        },
      };
      return this.openSession(made, host, output, state, guest, release);
    });
    return opened;
  }

  /** Open an isolated session on the engine the runner already owns. */
  private async openSession(made: NamedContext, host: SessionHost, output: HostOutput, state: RestoredState | undefined, guest: Guest, release: () => void): Promise<TestContext> {
    const { environment, hosting } = this;
    const { name, key } = made;
    let single: AutomationSession | undefined;
    let closing: Promise<void> | undefined;
    // The runner must finish copying this context's files before we remove its temporary directory.
    const pending = new Set<Promise<void>>();
    const track = (work: Promise<void> | undefined): void => {
      if (!work) return;
      pending.add(work);
      void work.finally(() => pending.delete(work));
    };
    const close = (): Promise<void> => {
      closing ??= (async () => {
        try {
          if (!single) return;
          const errors: ClosingFailure[] = [...await single.close()];
          try {
            while (pending.size > 0) await Promise.all(pending);
          } catch (cause) {
            errors.push(cleanupFailure(cause));
          }
          try {
            for (const video of single.videos()) await guest.steps?.video(video);
          } catch (cause) {
            errors.push(cleanupFailure(cause));
          }
          throwClosingErrors(errors, `closing context "${name}"`, `context "${name}": `);
        } finally {
          await output.remove();
          made.release();
        }
      })();
      return closing;
    };
    try {
      single = await launchSession(host, {
        identity: () => ({ testId: environment.attempt.testId, segments: ['context', key] }),
      }, {
        signal: host.signal,
        agent: environment.agent,
        onProgress: (progress, record) => {
          guest.steps?.progress(progress, record);
          // A check that passed here confirms what the test's other contexts did before it, as one of the test's own does.
          if (progress.phase === 'end' && single !== undefined) guest.steps?.verified(single.steps.lastVerifiedStepIndex);
        },
        onScreenshot: (capture) => track(guest.steps?.screenshot(capture)),
        onRecording: (capture) => track(guest.steps?.recording(capture)),
        onRecordingLink: (capture) => track(guest.steps?.recordingLink(capture)),
        onDownload: (capture) => track(guest.steps?.download(capture)),
        ...(hosting.guests.recordsVideo ? { video: { keep: 'always', policy: 'best-effort' } as const } : {}),
        cancelsOnClose: {
          closed: () => new E2EError('infrastructure', 'CANCELLED', `context "${name}" is closed`),
          cut: (call) => new E2EError('infrastructure', 'CANCELLED', `context "${name}" closed while ${call} was running`),
        },
        ...(state === undefined ? {} : { state }),
        environment: (own) => {
          const cache = hosting.cache(key, (index) => guest.steps?.placed(index));
          return {
            // Keep the test's baselines, but name unnamed screenshots per context and attach failures to this session.
            screenshots: environment.screenshots && { ...environment.screenshots, context: key, artifacts: own.artifacts },
            attempt: { ...own.attempt, titlePath: environment.attempt.titlePath, index: environment.attempt.index },
            agentContext: environment.agentContext,
            models: environment.models,
            ...(cache === undefined ? {} : { cache }),
          };
        },
      });
      const opened = single;
      if (!guest.take({ root: environment.config.projectRoot, busy: () => opened.steps.busy, abandonRunning: () => opened.steps.abandonRunning(), close, release })) {
        throw new E2EError('infrastructure', 'CANCELLED', `the test that made context "${name}" ended before it was open`);
      }
      return testContext(opened.client, environment.target.name, { kind: 'made', contexts: this, name, close });
    } catch (cause) {
      await close().catch(() => undefined);
      // No test took the context, so nothing reads a screen beside it any more.
      release();
      throw cause;
    }
  }
}
