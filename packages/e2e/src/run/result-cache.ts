/**
 * `resultCache`: a run reuses a test's passing result instead of running it
 * while nothing the test depends on has changed. A test that passed is kept
 * in `<output>/result-cache.json` (`result-cache-5`) with the app paths it
 * visited and every input it depended on (`result-inputs.ts`): the files
 * the framework's dependency analysis finds for those paths and the test,
 * the names of the files of each package that holds one, and the env keys
 * its apps' commands and the test worker used (`runtime-reads.ts`). The
 * local requests the test worker and the app command made join the paths
 * it visited. A file only read at runtime, such as one Git ignores, is no
 * input. The next run with the cache runs no analysis: it checks each
 * input the record holds once, against what Git says of the checkout as
 * the run starts, and reports a test whose every input holds as passed
 * from the cache. The analysis runs on a worker while the tests run, for
 * the passes the run keeps. The trace cache
 * and `--since-last-run` keep records of their own. Advisory like the
 * timings history: a file that is not a record is no record, and every test
 * runs.
 */

import { createHmac, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { CacheStore } from '@e2e-dev/core/lib/cache/store';
import { ConfigurationError, errorMessage } from '@e2e-dev/core/lib/internal/errors';
import { compareCodePoints } from '@e2e-dev/core/lib/internal/globs';
import { resultId, sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { displayPath, realpathOfExisting } from '@e2e-dev/core/lib/internal/paths';
import { replayIdentity } from '@e2e-dev/core/lib/run/sessions';
import { isOwnStep } from '@e2e-dev/core/lib/run/steps';
import type { Collection } from '../collect/collect.ts';
import { consumedSessions, type Selection, type TestTargetPair } from '../collect/select.ts';
import type { ResolvedRunConfig } from '../config/resolve-run.ts';
import { bindTargets } from '../config/targets.ts';
import { withFileLock } from '../internal/file-lock.ts';
import { reportedStep, type Report1Document } from '../report/build.ts';
import { runnerInfo } from '../report/run-context.ts';
import { writeTextReport } from '../report/write.ts';
import type { AnalysisMessage, AnalysisWorkerData, InputsAnswer, InputsQuestion } from './analysis-worker.ts';
import { frameworkTraits, type AppRequests, type DeclaredApp, type ResultCacheFramework } from './dependencies/index.ts';
import { childEnv } from './managed-process.ts';
import { outputLayout } from './output.ts';
import { pairRecording } from './recording-modes.ts';
import type { AttemptRecord, ResultRecord, SerialGroupRecord } from './records.ts';
import type { WorkerFixtureReads } from './worker/protocol.ts';
import { checkoutRoot, inputName, isInputRow, memo, readEnvKey, readRow, routePathspecs, takeSnapshot, type InputContext, type InputRow, type Snapshot } from './result-inputs.ts';
import { owedIds, type RunOwes } from './since-last-run.ts';
import { RUNTIME_READS_SENTINEL, sameServer } from './runtime-reads.ts';
import { pairResult } from './units.ts';
import { assetPath } from './visited-paths.ts';

/** The `schemaVersion` of a `result-cache.json`; the shape is `schema/result-cache-v1.schema.json`. */
const SCHEMA_VERSION = 'result-cache-5';

/** Past this a file is not ours to read. */
const MAX_RECORD_BYTES = 64 * 1024 * 1024;

/**
 * Steps whose outcome the visited paths cannot account for: a screenshot
 * assertion compares against a stored file no dependency analysis reads,
 * and a `request.*` call reaches a route from outside the browser.
 */
const UNTRACKED_STEP = /toHaveScreenshot$|^request\./u;

/** How long a run waits for another to finish writing the record before it gives up on writing it. */
const RECORD_LOCK_WAIT_MS = 30_000;

/** How many changed inputs one explanation names before it counts the rest. */
const MAX_NAMED_FILES = 5;

/** A path whose last segment has an extension, as a script, a stylesheet, or an image has, which an explanation names after the pages. */
const FILE_PATH = /\.[^/]*$/u;

/** One passing result the cache keeps: the test, the app paths it visited, the attempts a reuse reports, and what it depended on. */
interface CacheEntry {
  readonly testId: string;
  readonly paths: readonly string[];
  /** The names of the targets whose app the pass ran against: its own, and each other one it requested. */
  readonly targets: readonly string[];
  readonly attempts: readonly AttemptRecord[];
  /** The sets of inputs it shares with other entries, each the same array in all of them. */
  readonly sets: readonly (readonly InputRow[])[];
  readonly inputs: readonly InputRow[];
}

/** The app a target's command serves: its origin, its root, absolute, undefined when the target declares none, whether the run reuses a server already on its port, and whether its env is known before it starts. */
interface ManagedApp {
  readonly origin: string;
  readonly root: string | undefined;
  readonly reuseExisting: boolean;
  readonly envKnown: boolean;
  readonly selected: boolean;
}

/** One local request or listening port an app command noted, at the time it was first noted, with the `NODE_ENV` and the arguments after Node's own of a process that listens. */
interface AppRead {
  readonly at: number;
  readonly kind: 'request' | 'listen';
  readonly value: string;
  readonly nodeEnv?: string;
  readonly argv?: readonly string[];
}

/** A `result-cache-5` record whose digest holds: its key, the digest of each part of the key, and its entries. */
interface DecodedRecord {
  readonly key: string;
  readonly keyParts: unknown;
  readonly entries: ReadonlyMap<string, CacheEntry>;
}

/** An entry as a record stores it: its inputs as indexes into the record's `sets` and `inputs`. */
type StoredEntry = Omit<CacheEntry, 'sets' | 'inputs'> & {
  readonly sets: readonly number[];
  readonly inputs: readonly number[];
};

/** The key of a run with the cache, and the digest of each part of it, which names the parts that differ from a record's. */
interface CacheKey {
  readonly key: string;
  readonly parts: Readonly<Record<string, string>>;
}

/** What the tests of a file on a target read, which counts for each of them: the env keys, the requests, and when the worker took the reads of the last one. */
type FileRead = { readonly env: ReadonlySet<string>; readonly requests: ReadonlySet<string>; readonly end: number };

/** The record a run with the cache found: kept under its key, none yet, one it cannot read, or one kept under another key, with the parts that differ when the record names them. */
type RecordState =
  | { readonly status: 'kept' | 'missing' | 'unreadable' }
  | { readonly status: 'other-key'; readonly changed: readonly string[] | undefined };

/** The dependency analysis as the cache asks it, on a worker (`analysis-worker.ts`): the inputs of each test whose pass the run keeps, asked once as the run ends, and `close`, which stops the worker. */
type Analysis = {
  readonly inputs: (questions: readonly InputsQuestion[]) => Promise<readonly InputsAnswer[]>;
  readonly close: () => Promise<void>;
};

/** The result cache as one run opened it: its key, the passes it may reuse, and the analysis of the passes it keeps. */
export interface ResultCache {
  readonly key: string;
  /** The digest of each part of `key`, kept in the record so a later run can name what changed. */
  readonly keyParts: Readonly<Record<string, string>>;
  /** What the run found at the record's path, for `--explain`. */
  readonly record: RecordState;
  /** The entries kept under `key`, each checked; none when the record was kept under another key, or holds an entry that does not check. */
  readonly entries: ReadonlyMap<string, CacheEntry>;
  /** The dependency analysis on a worker, started on the first call. */
  readonly analysis: () => Analysis;
  /** Stops the analysis's worker, if it runs. */
  readonly close: () => Promise<void>;
  /** The result ids of the selected pairs whose pass the cache may reuse and keep. */
  readonly eligible: ReadonlySet<string>;
  /**
   * The store the trace cache replays recordings from, whose entries a pass
   * with an agent step depends on. Undefined when the trace cache is off,
   * so such a run asks a model each time.
   */
  readonly recordings: CacheStore | undefined;
  /** What reading an input needs: the project's and the checkout's real roots, the framework, and the env. */
  readonly context: InputContext;
  /** What Git said of the checkout as the run started, which a kept pass's inputs are checked against. */
  readonly start: Snapshot;
  /**
   * The origin and root of the app each target's command serves, by target
   * name, and whether the run selects the target: a pass is kept only when
   * its app's requests and the port its processes listen on match it, and
   * a request to one with no root, or to one the run does not select,
   * whose server it does not watch, keeps none.
   */
  readonly apps: ReadonlyMap<string, ManagedApp>;
  /** The run's redaction of the whole values of its static secrets and the provider keys, which no saved result or URL path an entry keeps may hold. */
  readonly redact: (text: string) => string;
  /** The framework the cache reads the project as. */
  readonly framework: ResultCacheFramework;
}

/**
 * Reads the record and what Git says of the checkout, and gives the cache
 * for a collection and the selection of its pairs, which it needs only
 * then. The record holds entries only under the key of the same config
 * file, settings, runner, and engines; under another it holds none.
 */
export async function openResultCache(config: ResolvedRunConfig, framework: ResultCacheFramework, headed: boolean, redact: (text: string) => string, env: NodeJS.ProcessEnv): Promise<(collection: Collection, selection: Selection) => ResultCache> {
  const traits = frameworkTraits(framework);
  const targets = bindTargets(config.targets, config.projectRoot, {});
  const rooted = targets.flatMap(({ name, app: { command, root } }) => (command === undefined || root === undefined ? [] : [{ name, command, root }]));

  if (rooted.length === 0) {
    throw new ConfigurationError('INVALID_CONFIG', `--result-cache ${framework} reads the app at the root a target declares, and no target declares app.root beside app.command: set it to the directory of the app's source, such as root: './app'`);
  }

  for (const { name, root } of rooted) {
    const problem = traits.appRootProblem(root);

    if (problem !== undefined) {
      throw new ConfigurationError('INVALID_CONFIG', `target "${name}" app.root ${displayPath(config.projectRoot, root)} holds no app for --result-cache ${framework}: ${problem}`);
    }
  }

  // An app and its config read the env its command starts with. A function
  // env resolves only as the app starts, so it is not known here, and its
  // pairs are not eligible. A server the run reuses was started with an env
  // the run never saw, but a pass it served is not kept: no process the run
  // observed served it. A free port the run assigns is new each run, so the
  // env counts with the port it asked for, 0, in its place. Each command's
  // env counts whole for every pass, by the cache key. Targets that share
  // an app root with different envs read its config in neither.
  const envOf = new Map(
    targets.flatMap(({ name, app: { command } }) => {
      if (command === undefined) {
        return [];
      }

      const { env: declared, ...rest } = command;

      return [[name, typeof declared === 'function' ? undefined : childEnv({ ...rest, env: declared }, env).env] as const];
    }),
  );
  const apps = new Map<string, DeclaredApp>();

  for (const { name, command, root } of rooted) {
    const known = apps.get(root);
    const commandEnv = envOf.get(name);
    const cwd = path.resolve(config.projectRoot, command.cwd ?? '.');
    const scripts = [command.executable, ...(command.args ?? [])].map((arg) => path.resolve(cwd, arg));

    apps.set(root, { root, env: known === undefined || JSON.stringify(known.env) === JSON.stringify(commandEnv) ? commandEnv : undefined, scripts: [...(known?.scripts ?? []), ...scripts] });
  }

  const commandEnvs = [...envOf.values()].map((commandEnv) => Object.entries(commandEnv ?? {}).toSorted(([a], [b]) => compareCodePoints(a, b)));
  const ignored = [config.output, config.cache.dir];
  let recordings = config.cache.mode === 'off' ? undefined : config.cache.store;

  // The trace cache's own file store, read-only, loaded only by a run with the result cache.
  if (config.cache.mode !== 'off' && recordings === undefined) {
    const { FileCacheStore, MAX_CACHE_WIRE_BYTES } = await import('@e2e-dev/core/lib/cache/store');
    recordings = new FileCacheStore({ directory: config.cache.dir, maxBytes: MAX_CACHE_WIRE_BYTES, writable: false });
  }

  const root = realpathOfExisting(config.projectRoot);
  const envKey = readEnvKey(root);
  const appRoots = [...apps.keys()].map(realpathOfExisting);
  const [key, read, { top, start }] = await Promise.all([
    cacheKey(config, framework, headed, envKey, commandEnvs),
    readRecord(outputLayout(config.output).resultCache),
    checkoutRoot(root).then(async (checkout) => {
      // A file system whose clock runs behind this process's, as a network
      // share's may, stamps a file changed after the run started with an
      // earlier time: the run starts at the earlier time of the two clocks.
      const marker = path.join(config.output, `.clock-${randomUUID()}`);
      const [taken, marked] = await Promise.all([
        takeSnapshot(checkout, ignored, routePathspecs({ apps: appRoots, traits }, checkout)),
        mkdir(config.output, { recursive: true })
          .then(() => writeFile(marker, ''))
          .then(() => stat(marker))
          .finally(() => rm(marker, { force: true })),
      ]);

      return { top: checkout, start: { ...taken, at: Math.min(taken.at, Math.floor(marked.mtimeMs)) } };
    }),
  ]);
  let record: RecordState = { status: 'kept' };
  let entries: ReadonlyMap<string, CacheEntry> = new Map();

  if (typeof read === 'string') {
    record = { status: read };
  } else if (read.key === key.key) {
    entries = read.entries;
  } else {
    const before = read.keyParts;
    const differs = isPlainObject(before) ? Object.entries(key.parts).filter(([name, digest]) => before[name] !== digest).map(([name]) => name) : undefined;

    // What the env key hashes differs whenever the key does, so a new key
    // names itself alone.
    record = { status: 'other-key', changed: differs?.includes('the env hash key was recreated') === true ? differs.filter((name) => name !== 'app command env' && name !== 'secrets and credentials') : differs };
  }

  const context: InputContext = { root, top, rootInCheckout: path.relative(top, root).split(path.sep).join('/'), apps: [...new Set(appRoots)], traits, env, envKey };

  return (collection, selection) => {
    let started: Analysis | undefined;

    const analyze = (): Analysis => {
      started ??= workerAnalysis({
        root: config.projectRoot,
        top,
        framework,
        testFiles: collection.files.map((file) => file.file),
        options: { ignored, configFile: config.configPath, apps: [...apps.values()] },
        start,
        env,
        envKey,
      });

      return started;
    };

    return {
      key: key.key,
      keyParts: key.parts,
      record,
      entries,
      analysis: analyze,
      close: async () => {
        await started?.close();
      },
      eligible: new Set(selection.pairs.filter((pair) => ineligibility(pair) === undefined).map((pair) => resultId(pair.test.id, pair.target.name, pair.agent))),
      recordings,
      context,
      start,
      apps: new Map(
        [...targets.map((target) => ({ target, selected: false })), ...selection.pairs.map(({ target }) => ({ target, selected: true }))].flatMap(({ target: { name, app }, selected }): [string, ManagedApp][] =>
          app.base === undefined || app.command === undefined ? [] : [[name, { origin: app.base.origin, root: app.root, reuseExisting: app.command.reuseExisting === true, envKnown: typeof app.command.env !== 'function', selected }]],
        ),
      ),
      redact,
      framework,
    };
  };
}

/**
 * The analysis `analysis-worker.ts` runs on a worker thread, asked once,
 * which rejects when it fails or the worker exits or errs before it
 * answers; `close` ends it.
 */
function workerAnalysis(data: AnalysisWorkerData): Analysis {
  const built = new URL('./analysis-worker.js', import.meta.url);
  const worker = new Worker(existsSync(built) ? built : new URL('./analysis-worker.ts', import.meta.url), { workerData: data });
  const answered = new Promise<readonly InputsAnswer[]>((resolve, reject) => {
    worker.on('message', (message: AnalysisMessage) => (message.type === 'answers' ? resolve(message.answers) : reject(new Error(message.message))));
    worker.on('error', reject);
    worker.on('exit', (code) => reject(new Error(`the dependency analysis stopped (exit code ${code})`)));
  });

  // A run that stops before it keeps any pass never asks: its rejection is no error of the run.
  answered.catch(() => undefined);

  return {
    inputs: (questions) => {
      // A worker thread's `postMessage` takes no target origin, which the rule asks of a window's.
      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      worker.postMessage(questions);
      return answered;
    },
    close: async () => {
      await worker.terminate();
    },
  };
}

/**
 * The digest of everything outside the test's inputs that decides
 * whether it passes: the config as its digest and its file's text read it,
 * the timeouts and screenshot and trace cache settings the run resolved,
 * a headed browser, the runner's version and its Node.js's, the OS and
 * CPU it runs on, whose builds of native packages differ, and each
 * target as the trace cache tells targets apart: its engine, app,
 * environment, and the engine's replay profile, such as the browser an
 * environment variable picked. A profile an engine cannot give rejects, and nothing is reused.
 * So does what the config resolved from env keys only e2e reads, which no
 * pass's env keys hold: whether CI is set, and the static secrets and
 * credential usernames, and the env each app command starts with
 * (`commandEnvs`, each sorted by name), by a hash keyed with `envKey` as
 * env values are. Without the key, no record holds under the run's key
 * when there are any. A digest of the key itself tells a key made anew
 * apart from a change of what it hashes.
 */
async function cacheKey(config: ResolvedRunConfig, framework: ResultCacheFramework, headed: boolean, envKey: string | undefined, commandEnvs: readonly (readonly (readonly [string, string])[])[]): Promise<CacheKey> {
  const configFile = config.configPath === undefined ? undefined : path.relative(config.projectRoot, config.configPath).split(path.sep).join('/');
  const configText = config.configPath === undefined ? undefined : sha256Hex(await readFile(config.configPath, 'utf8'));
  const secrets = [...[...config.allSecrets.values()].map(({ name, value }) => [name, typeof value === 'string' ? value : null]), ...[...config.credentials.values()].map(({ name, username }) => [`${name}.username`, username])];
  const keyed = (values: readonly unknown[]): string | null => (values.length === 0 ? null : envKey === undefined ? randomUUID() : createHmac('sha256', envKey).update(JSON.stringify(values)).digest('hex'));
  // Each part by what an explanation names it as once it changed.
  const parts = {
    '--result-cache mode': framework,
    'e2e version': runnerInfo().version,
    'Node.js version': process.version,
    platform: `${process.platform} ${process.arch}`,
    'resolved config': config.configDigest,
    'config path': configFile,
    'config file': configText,
    targets: config.targets.map((target) => replayIdentity(target)),
    timeout: config.timeout,
    'action timeout': config.actionTimeout,
    'assertion timeout': config.assertionTimeout,
    '--ignore-snapshots': config.ignoreSnapshots,
    'replay cache mode': config.cache.mode,
    '--headed': headed,
    'the env hash key was recreated': envKey === undefined ? null : createHmac('sha256', envKey).update('result cache env key').digest('hex'),
    'app command env': keyed(commandEnvs),
    CI: config.ci,
    'secrets and credentials': keyed(secrets),
  };

  return {
    key: sha256Hex(JSON.stringify(parts)),
    parts: Object.fromEntries(Object.entries(parts).map(([name, value]) => [name, sha256Hex(JSON.stringify(value) ?? 'undefined')])),
  };
}

/**
 * Why the cache may not reuse or keep a pair's pass, or undefined when it
 * may: a test of its own (no serial group, no session a setup saves, not
 * expected to fail), run once, keeping no trace or video of a passing
 * attempt, which a reused result could not show. Its engine reports the
 * app's requests, which the visited paths are read from. The app is at an
 * `http(s)` URL the run starts with its command, whose env is known before
 * it starts, and the target declares its root: an app served otherwise,
 * such as a staging server, runs code and an env the project's files may
 * not match.
 */
function ineligibility(pair: TestTargetPair): string | undefined {
  const { base, command } = pair.target.app;

  if (pair.test.kind !== 'test') return 'setup';
  if (pair.disposition !== 'run') return 'not run';
  if (pair.repeat !== 0) return 'repeat';
  if (pair.test.serialId !== undefined) return 'serial group';
  if (consumedSessions(pair.options).length > 0) return 'uses a saved session';
  if (pair.options.expectedFailure !== undefined) return 'expected to fail';
  if (pairRecording(pair, 'trace').mode === 'on') return 'trace: on';
  if (pairRecording(pair, 'video').mode === 'on') return 'video: on';
  if (pair.target.engine.requests !== true) return 'engine reports no requests';
  if (base === undefined || !/^https?:/u.test(base.href)) return 'app has no http(s) URL';
  if (command === undefined) return 'app has no command';
  if (typeof command.env === 'function') return 'app env is known only once its command starts';
  if (pair.target.app.root === undefined) return 'app declares no root';

  return undefined;
}

/**
 * The selection's pairs whose kept pass still holds, each with the result
 * that reports it, by `resultId` with its repeat: every input the record
 * keeps for it holds, each input checked once, and every recording its
 * agent steps replay is as it was. A kept result that holds a value the
 * run's redaction replaces now is not reused. With `explain`, says for each
 * test that runs why its pass is reused or not. When a test is left to
 * run, the analysis starts, so it runs while the tests do.
 */
export async function cachedResults(selection: Selection, cache: ResultCache, explain?: (line: string) => void): Promise<ReadonlyMap<string, ResultRecord>> {
  const hits = new Map<string, ResultRecord>();
  const say = (pair: TestTargetPair, outcome: string): void => explain?.(`result cache: ${testName(pair)}: ${outcome}`);
  const holds = new Map<InputRow, boolean>();

  const held = (row: InputRow): boolean =>
    memo(holds, row, () => {
      try {
        const now = readRow(cache.context, cache.start, row[0]);
        return typeof now !== 'string' && now[1] === row[1];
      } catch {
        // A path this cannot read now, such as a link that leads nowhere,
        // holds nothing the pass read: the test runs.
        return false;
      }
    });
  const changes = new Map<readonly InputRow[], readonly InputRow[]>();

  // Entries share each set of rows, so each set is checked once.
  const changedIn = (rows: readonly InputRow[]): readonly InputRow[] => memo(changes, rows, () => rows.filter((row) => !held(row)));
  const served = new Map<string, Promise<boolean>>();

  if (cache.record.status !== 'kept') {
    explain?.(`result cache: ${recordMiss(cache.record)}, running every test`);
  }

  let total = 0;
  let eligible = 0;

  for (const pair of selection.pairs) {
    if (pair.test.kind !== 'test' || pair.disposition !== 'run') {
      continue;
    }

    total++;
    const id = resultId(pair.test.id, pair.target.name, pair.agent);
    const entry = cache.entries.get(id);

    if (!cache.eligible.has(id)) {
      say(pair, `not cacheable: ${ineligibility(pair) ?? 'not eligible'}`);
      continue;
    }

    eligible++;

    if (entry === undefined) {
      say(pair, `miss: ${recordMiss(cache.record)}`);
      continue;
    }

    const needed = entry.targets.map((name) => cache.apps.get(name));

    if (needed.some((app) => app?.selected !== true)) {
      say(pair, 'miss: a target whose app it requested is not selected');
      continue;
    }

    // The run would reuse a server already on an app's port, which may
    // serve something else than what the pass ran against.
    if ((await Promise.all(needed.map((app) => app?.reuseExisting === true && memo(served, app.origin, () => listening(new URL(app.origin)))))).includes(true)) {
      say(pair, 'miss: a process the run did not start serves the app');
      continue;
    }

    const changed = [...new Set([...entry.sets, entry.inputs].flatMap(changedIn))];

    if (changed.length > 0) {
      const named = changed.slice(0, MAX_NAMED_FILES).map(([key]) => inputName(key));
      const more = changed.length > MAX_NAMED_FILES ? ` and ${changed.length - MAX_NAMED_FILES} more` : '';
      say(pair, `miss: changed: ${named.join(', ')}${more}`);
      continue;
    }

    const recording = await recordingProblem(cache, entry.attempts);

    if (recording !== undefined) {
      say(pair, `miss: ${recording}`);
      continue;
    }

    const text = JSON.stringify(entry.attempts);

    if (cache.redact(text) !== text) {
      say(pair, 'miss: saved result matches a redaction rule');
      continue;
    }

    const more = entry.paths.length > MAX_NAMED_FILES ? ` and ${entry.paths.length - MAX_NAMED_FILES} more` : '';
    const named = entry.paths.toSorted((a, b) => Number(FILE_PATH.test(a)) - Number(FILE_PATH.test(b))).slice(0, MAX_NAMED_FILES);
    say(pair, `hit: reused previous pass for ${named.join(', ')}${more}`);

    hits.set(resultId(pair.test.id, pair.target.name, pair.agent, pair.repeat), pairResult(pair, { status: 'passed', selected: true, attempts: [...entry.attempts], cached: true }));
  }

  if (hits.size < eligible) {
    cache.analysis();
  }

  explain?.(`result cache: reused ${hits.size} of ${total}, running ${total - hits.size}`);
  return hits;
}

/** A test as an explanation names it: its file, its title path, and its target and agent. */
function testName({ test, target, agent }: Pick<ResultRecord, 'test' | 'target' | 'agent'>): string {
  return `${test.file} > ${test.titlePath.join(' > ')} [${target.name}${agent === '' ? '' : `, ${agent}`}]`;
}

/** Why the record has no pass of a test to reuse, as the test's miss says it. */
function recordMiss(record: RecordState): string {
  switch (record.status) {
    case 'kept':
      return 'no reusable pass';
    case 'missing':
      return 'no record yet';
    case 'unreadable':
      return 'unreadable record';
    case 'other-key':
      return record.changed === undefined || record.changed.length === 0 ? 'changed settings' : `changed settings: ${record.changed.join(', ')}`;
  }
}

/** The app paths a pass asks the analysis for: `paths` without those a page requests by itself, sorted. */
function lookupPaths(cache: ResultCache, paths: Iterable<string>): string[] {
  return [...paths].filter((pathname) => !cache.context.traits.backgroundRequests.test(pathname)).toSorted(compareCodePoints);
}

/** `selection` without the pairs `hits` reuses, which no worker runs. */
export function withoutCached(selection: Selection, hits: ReadonlyMap<string, ResultRecord>): Selection {
  if (hits.size === 0) {
    return selection;
  }

  const keep = (pairs: readonly TestTargetPair[]): TestTargetPair[] => pairs.filter((pair) => !hits.has(resultId(pair.test.id, pair.target.name, pair.agent, pair.repeat)));

  return { pairs: keep(selection.pairs), perTarget: selection.perTarget.map(({ target, pairs }) => ({ target, pairs: keep(pairs) })) };
}

/**
 * Keeps `<output>/result-cache.json` (`recordPath`) in step with a run's
 * results. A run with the cache (`cache`) keeps each eligible test that
 * passed and owes no other run, with the paths it visited and its inputs,
 * the entries it reused, and every other entry of a test collection still
 * finds (`collected`, by test id); it drops the rest of the tests it ran,
 * also from what another run kept meanwhile. A pass is kept only when none
 * of its inputs changed since the run started: the analysis reads each
 * once as it is asked, from `document`, while the run writes its reports.
 * What a test owes is read again from `report`, the final report, so a
 * write that failed counts. A run without the cache only takes out of an
 * existing record the tests it owes a run, so a test this one saw fail is
 * not reused, and checks nothing else of the record. Like the timings
 * history the record only narrows a later run, so a failed write is said
 * on stderr and fails nothing. With `explain`, says why each eligible test
 * this run ran is not kept. An analysis that failed, so no pass is kept,
 * is said once with `notice`.
 */
export async function recordResultCache(
  recordPath: string,
  cache: ResultCache | undefined,
  results: readonly ResultRecord[],
  serialGroups: readonly SerialGroupRecord[],
  fixtureReads: readonly WorkerFixtureReads[],
  document: Report1Document,
  report: Promise<Report1Document>,
  collected: ReadonlySet<string>,
  owes: RunOwes,
  appReads: string | undefined,
  notice: (line: string) => void,
  explain?: (line: string) => void,
): Promise<void> {
  try {
    if (cache === undefined) {
      const owed = owedIds(await report, owes);

      if (owed.size > 0) {
        await writeChanges(recordPath, undefined, new Map(), owed);
      }

      return;
    }

    const owedSoFar = owedIds(document, owes);
    const reads = appReads === undefined ? undefined : await readAppReads(appReads);

    // A suite's afterAll runs once its last test in a worker is done, so
    // what it reads is noted for that test alone, and a run that selects
    // another test of the suite runs the afterAll after that one. So each
    // test of a file on a target counts the env keys and the requests any
    // test of the file read there, eligible or not, and what the app
    // requested up to the latest time the worker took the reads of one
    // (`end`). When what a test of the file read is
    // not known, or holds a read the runner does not know, no test of the
    // file on the target is kept: null. A serial group's members carry no
    // reads of their own, so the group holds what the worker noted by its end.
    const fileReads = new Map<string, { readonly env: Set<string>; readonly requests: Set<string>; end: number } | null>();

    const note = (file: string, target: string, snapshots: readonly (readonly string[] | undefined)[], end = 0): void => {
      const key = `${file}\0${target}`;
      const known = fileReads.get(key);

      if (known === null) {
        return;
      }

      const noted = snapshots.flatMap((keys) => keys ?? []);

      if (snapshots.some((keys) => keys === undefined) || noted.some((read) => !/^(?:env|request|listen):/u.test(read))) {
        fileReads.set(key, null);
        return;
      }

      const fileRead = known ?? { env: new Set<string>(), requests: new Set<string>(), end: 0 };

      for (const read of noted) {
        if (read.startsWith('env:')) {
          fileRead.env.add(read.slice('env:'.length));
        } else if (read.startsWith('request:')) {
          fileRead.requests.add(read.slice('request:'.length));
        }
      }

      fileRead.end = Math.max(fileRead.end, end);
      fileReads.set(key, fileRead);
    };

    for (const result of results) {
      // A test the run did not observe, as of an app with no URL, notes nothing.
      if (result.test.kind === 'test' && result.selected && result.cached !== true && result.target.app.base !== undefined) {
        note(result.test.file, result.target.name, result.attempts.map((attempt) => attempt.runtimeReads), Math.max(0, ...result.attempts.map((attempt) => attempt.readsEnd ?? 0)));
      }
    }

    for (const group of serialGroups) {
      note(group.file, group.targetId, [group.runtimeReads], group.readsEnd);
    }

    // A worker fixture's teardown runs once the worker's last test is done,
    // so what the worker noted by then counts for each file it ran.
    for (const { target, files, runtimeReads, end } of fixtureReads) {
      for (const file of files) {
        note(file, target, [runtimeReads], end);
      }
    }

    const ran = new Set<string>();
    const pending: { readonly id: string; readonly name: string; readonly question: InputsQuestion; readonly entry: Omit<CacheEntry, 'sets' | 'inputs'> }[] = [];

    for (const result of results) {
      if (result.test.kind !== 'test' || !result.selected || result.repeat !== 0 || result.cached === true) {
        continue;
      }

      const id = resultId(result.test.id, result.target.name, result.agent);
      ran.add(id);

      if (!cache.eligible.has(id)) {
        continue;
      }

      // A test the run owes another run is dropped below, so its entry is not worth the analysis.
      if (owedSoFar.has(id)) {
        explain?.(`result cache: ${testName(result)}: not kept: ${result.status === 'passed' ? 'a hook or the run failed' : 'did not pass'}`);
        continue;
      }

      const fileRead = fileReads.get(`${result.test.file}\0${result.target.name}`);

      if (fileRead === null) {
        explain?.(`result cache: ${testName(result)}: not kept: what a test or hook of its file read is unknown`);
        continue;
      }

      const prepared = await preparedEntry(result, cache, reads, fileRead ?? { env: new Set(), requests: new Set(), end: 0 });

      if (typeof prepared === 'string') {
        explain?.(`result cache: ${testName(result)}: not kept: ${prepared}`);
      } else {
        pending.push({ id, name: testName(result), ...prepared });
      }
    }

    const asked =
      pending.length === 0
        ? Promise.resolve([])
        : cache
            .analysis()
            .inputs(pending.map(({ question }) => question))
            .catch((cause: unknown) => {
              notice(`the result cache kept no pass this run: ${errorMessage(cause)}`);
              return [];
            });

    const owed = owedIds(await report, owes);

    // Every test the run ran, or owes another run, whose pass it does not
    // keep, which another run may have kept meanwhile, and every entry of a
    // test collection no longer finds.
    const removed = new Set([...owed, ...ran, ...[...cache.entries].filter(([, entry]) => !collected.has(entry.testId)).map(([id]) => id)]);
    const kept = new Map<string, CacheEntry>();
    const answers = await asked;

    for (const [index, { id, name, entry }] of pending.entries()) {
      const answer = answers[index];

      if (answer === undefined) {
        continue;
      }

      // A run error after the tests, such as a report that could not be
      // written, owes the tests another run.
      if (owed.has(id)) {
        explain?.(`result cache: ${name}: not kept: a hook or the run failed`);
        continue;
      }

      if ('reason' in answer) {
        explain?.(`result cache: ${name}: not kept: ${answer.reason}`);
        continue;
      }

      kept.set(id, { ...entry, sets: answer.sets, inputs: answer.rows });
      removed.delete(id);
    }

    // A run that kept nothing new and dropped nothing leaves the record as it was.
    if (removed.size > 0 || kept.size > 0) {
      await writeChanges(recordPath, cache, kept, removed);
    }
  } catch (cause) {
    process.stderr.write(`e2e: the result cache could not be written: ${errorMessage(cause)}\n`);
  }
}

/** Whether a process accepts connections on the port of `origin`; one that does not answer in time counts as one. */
function listening(origin: URL): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: origin.hostname.replace(/^\[|\]$/gu, ''), port: Number(origin.port || (origin.protocol === 'https:' ? 443 : 80)) });

    socket.setTimeout(1000);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/**
 * The entry a result leaves, without its inputs, with what to ask the
 * analysis of them, or why its pass is not one to reuse: every attempt is
 * one `unreusable` admits and knew every app path it visited and every env
 * key the worker read, and each recording its agent steps replayed is as
 * the replay read it. `fileRead` holds what the tests of its file on its
 * target read that counts for it as well.
 */
async function preparedEntry(result: ResultRecord, cache: ResultCache, reads: readonly AppRead[] | undefined, fileRead: FileRead): Promise<{ readonly question: InputsQuestion; readonly entry: Omit<CacheEntry, 'sets' | 'inputs'> } | string> {
  if (result.status !== 'passed' || result.attempts.length === 0) {
    return 'did not pass';
  }

  const paths = new Set<string>();

  for (const attempt of result.attempts) {
    const reason = unreusable(attempt, cache.recordings !== undefined);

    if (reason !== undefined) {
      return reason;
    }

    if (attempt.visited === undefined) {
      return 'visited paths unknown';
    }

    for (const visited of attempt.visited) {
      paths.add(visited);
    }
  }

  // A test that reached no app path, such as one that only fetched from the test side, shows nothing the analysis can vouch for.
  if (paths.size === 0) {
    return 'visited no app path';
  }

  const requestedOf = requestedPaths(result, cache, reads, paths, fileRead);

  if (typeof requestedOf === 'string') {
    return requestedOf;
  }

  const { requested, targets } = requestedOf;

  const attempts = result.attempts.map(reusable);

  // The store may hold another recording now than the one the replay read.
  const recording = await recordingProblem(cache, attempts);

  if (recording !== undefined) {
    return recording;
  }

  const requests = [...requested].map(([root, pathnames]): AppRequests => ({ root, paths: lookupPaths(cache, pathnames) }));

  return { question: { testFile: result.test.file, requests, env: [...fileRead.env] }, entry: { testId: result.test.id, paths: lookupPaths(cache, paths), targets: [...targets].toSorted(compareCodePoints), attempts } };
}

/**
 * The paths requested of each app, `paths` of the result's own among them,
 * by the app's root, with the names of the targets of those apps, or why
 * they are not known: what the workers of its file noted (`notedReads`),
 * which `fileRead` holds, and what the app requested up to the end of the
 * last attempt, or of the file (`fileRead.end`), as an afterAll after a
 * later test, or a serial group's, may request what a
 * page asks the app for. Only a process the run observed accounts for what an
 * app requested, so one of them must have served the app's port by then,
 * which a process the run reused, or one started without the preload, did
 * not, and the framework must read the app as that process serves it. A
 * local HTTP request to the app a target's command serves counts for that
 * app, and keeps no pass when the target declares no root for it, or when
 * the run does not select the target. One to another origin, another
 * local server included, is left out, as a database is.
 */
function requestedPaths(result: ResultRecord, cache: ResultCache, reads: readonly AppRead[] | undefined, paths: Set<string>, fileRead: FileRead): { readonly requested: ReadonlyMap<string, Set<string>>; readonly targets: ReadonlySet<string> } | string {
  const own = cache.apps.get(result.target.name);

  if (reads === undefined || own?.root === undefined) {
    return 'could not read the requests the app made';
  }

  const requests = new Set(fileRead.requests);
  const end = Math.max(fileRead.end, ...result.attempts.map((attempt) => Date.parse(attempt.startedAt) + attempt.durationMs));

  const problems = new Map<string, string | null>();

  // Why no process the run observed served `origin` as the framework reads it, or undefined when one did.
  const unserved = (origin: string): string | undefined =>
    memo(problems, origin, () => {
      const { port, protocol } = new URL(origin);
      const served = port === '' ? (protocol === 'https:' ? '443' : '80') : port;
      const servers = reads.filter(({ at, kind, value }) => kind === 'listen' && value === served && at <= end);

      return servers.length === 0 ? `no app process the run started and observed served ${origin}` : (servers.map(({ nodeEnv, argv }) => cache.context.traits.serverProblem(nodeEnv, argv ?? [])).find((problem) => problem !== undefined) ?? null);
    }) ?? undefined;

  const problem = unserved(own.origin);

  if (problem !== undefined) {
    return problem;
  }

  const requested = new Map([[own.root, paths]]);
  const targets = new Set([result.target.name]);

  for (const { at, kind, value } of reads) {
    if (kind === 'request' && at <= end) {
      requests.add(value);
    }
  }

  for (const url of requests) {
    const parsed = URL.parse(url);

    // A request whose Host header names another host than the one it
    // connects to went to a port not known, which may be the app's.
    if (parsed?.port === '0') {
      return 'a local request went to a port not known';
    }

    if (parsed === null) {
      continue;
    }

    // The query is not kept, so the app path a request names in it, as an
    // image optimizer's does, counts as requested as well.
    const source = assetPath(cache.context.traits, parsed);

    if (source !== undefined) {
      const named = new URL(source, parsed);
      requests.add(`${named.origin}${named.pathname}`);
    }

    const serving = [[result.target.name, own] as const, ...cache.apps].filter(([, { origin }]) => sameServer(parsed, origin));
    const [name, app] = serving.find(([, { selected }]) => selected) ?? serving[0] ?? [];

    if (name === undefined || app === undefined) {
      continue;
    }

    if (!app.selected) {
      return `requested ${app.origin}, the app of target "${name}", which this run does not select`;
    }

    if (app.root === undefined) {
      return `requested ${app.origin}, whose target declares no app.root`;
    }

    // The cache key holds no env of a command whose env is known only once it starts.
    if (!app.envKnown) {
      return `requested ${app.origin}, whose app env is known only once its command starts`;
    }

    const other = unserved(app.origin);

    if (other !== undefined) {
      return other;
    }

    targets.add(name);

    const pathname = parsed.pathname;

    if (!pathname.startsWith('/') || /[?#]/u.test(pathname) || cache.redact(pathname) !== pathname) {
      return 'cannot keep local request path';
    }

    try {
      const decoded = decodeURIComponent(pathname);

      if (cache.redact(decoded) !== decoded) {
        return 'local request path matches a redaction rule';
      }
    } catch {
      return 'malformed local request path';
    }

    requested.set(app.root, (requested.get(app.root) ?? new Set<string>()).add(pathname));
  }

  return { requested, targets };
}

/**
 * Each local request and listening port the app's processes noted in
 * `directory`, or undefined when an app process removed
 * `RUNTIME_READS_SENTINEL` on failing to note one, a log is not one
 * `runtime-reads-preload.ts` writes, or the logs are too large to read. No
 * log, as from an app the run did not start, is none.
 */
async function readAppReads(directory: string): Promise<readonly AppRead[] | undefined> {
  const reads: AppRead[] = [];
  let bytes = 0;

  try {
    const names = await readdir(directory);

    if (!names.includes(RUNTIME_READS_SENTINEL)) {
      return undefined;
    }

    for (const name of names.filter((candidate) => candidate !== RUNTIME_READS_SENTINEL)) {
      const text = await readFile(path.join(directory, name), 'utf8');
      bytes += text.length;

      if (bytes > MAX_RECORD_BYTES) {
        return undefined;
      }

      // The app may still run, and write a line as this reads: one with no
      // end yet notes what it did after the tests did.
      for (const line of text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter((candidate) => candidate !== '')) {
        const parsed: unknown = JSON.parse(line);

        if (!Array.isArray(parsed) || typeof parsed[0] !== 'number' || typeof parsed[2] !== 'string' || !(parsed[1] === 'request' ? parsed.length === 3 : parsed[1] === 'listen' && parsed.length === 5 && typeof parsed[3] === 'string' && Array.isArray(parsed[4]) && parsed[4].every((arg) => typeof arg === 'string'))) {
          return undefined;
        }

        reads.push({ at: parsed[0], kind: parsed[1], value: parsed[2], ...(parsed[1] === 'listen' ? { nodeEnv: parsed[3], argv: parsed[4] } : {}) });
      }
    }
  } catch {
    return undefined;
  }

  return reads;
}

/**
 * Why an attempt's pass may not be kept and reused, as the run recorded it
 * or as a record keeps it, or undefined when it may: a clean pass, not one
 * expected to fail, with nothing beside it, of the test's own steps alone,
 * none the paths cannot account for (`UNTRACKED_STEP`), and an agent step
 * only when it replays a recording the record can check (`replays`).
 */
function unreusable(attempt: AttemptRecord, replays: boolean): string | undefined {
  if (attempt.status !== 'passed' || attempt.expectedFailure !== undefined) return 'did not pass';
  if (attempt.cleanup !== 'complete' || attempt.secondaryErrors.length > 0) return 'secondary error or incomplete cleanup';

  for (const step of attempt.steps) {
    if (!isOwnStep(step)) return 'drives another session';
    if (UNTRACKED_STEP.test(step.api)) return `untracked ${step.api} step`;
    if (step.kind === 'agent' && !replays) return 'agent step with replay cache off';
    // A step that missed or handed off ran on the model, which this run may not answer the same.
    if (step.kind === 'agent' && (step.cache?.mode !== 'self-finalized' || step.cache.entry === undefined)) return 'agent step not replayed';
  }

  return undefined;
}

/**
 * Why a recording the agent steps of `attempts` replayed is not the one a
 * reuse would replay, or undefined when each is: the trace cache's store
 * reads each now, as the replay checks it, whichever store it is, and its
 * SHA-256 must be the one its step holds. One gone, or one the replay
 * would not accept, is missing.
 */
async function recordingProblem(cache: ResultCache, attempts: readonly AttemptRecord[]): Promise<string | undefined> {
  const replayed = new Map(attempts.flatMap((attempt) => attempt.steps.flatMap((step) => (step.cache?.entry === undefined ? [] : [[step.cache.entry, step.cache.recording] as const]))));
  const store = cache.recordings;

  if (replayed.size === 0) {
    return undefined;
  }

  if (store === undefined) {
    return 'agent recording missing';
  }

  const { readTraceEntry } = await import('@e2e-dev/core/lib/cache/trace-read');
  const hashes = await Promise.all(
    [...replayed.keys()].map(async (entry) => {
      const read = await store.read(entry).catch(() => undefined);
      const recording = read?.status === 'hit' ? readTraceEntry(read.entry) : undefined;

      return recording === undefined ? undefined : sha256Hex(JSON.stringify(recording));
    }),
  );

  if (hashes.includes(undefined)) {
    return 'agent recording missing';
  }

  return [...replayed.values()].some((hash, index) => hash !== hashes[index]) ? 'agent recording changed' : undefined;
}

/**
 * An attempt as a reused result reports it, in the shape report-1 admits
 * an attempt in: a clean pass without its files, which the next run clears,
 * its trace, or the paths it visited.
 */
function reusable(attempt: AttemptRecord): AttemptRecord {
  const { id, index, status, startedAt, durationMs, steps, appLog, secondaryErrors, cleanup, environment } = attempt;

  return {
    id,
    index,
    status,
    startedAt,
    durationMs,
    steps: steps.map((step) => ({ ...reportedStep(step), artifacts: [] })),
    ...(appLog === undefined ? {} : { appLog }),
    artifacts: [],
    secondaryErrors,
    cleanup,
    ...(environment === undefined ? {} : { environment }),
  };
}

/** Whether `value` is a list of indexes into a list of `length` items. */
function isIndexList(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.every((index) => Number.isInteger(index) && index >= 0 && index < length);
}

/**
 * The `result-cache-5` record at `recordPath`: `'missing'` when there is no
 * file, `'unreadable'` when it is too large, no JSON, or no such record, or
 * its digest does not hold. The digest is of what this wrote, so a record
 * whose digest holds is one this wrote, and its rows are not checked again.
 */
async function readRecord(recordPath: string): Promise<DecodedRecord | 'missing' | 'unreadable'> {
  let document: unknown;

  try {
    if ((await stat(recordPath)).size > MAX_RECORD_BYTES) {
      return 'unreadable';
    }

    document = JSON.parse(await readFile(recordPath, 'utf8'));
  } catch (cause) {
    return cause instanceof Error && 'code' in cause && cause.code === 'ENOENT' ? 'missing' : 'unreadable';
  }

  if (!isPlainObject(document) || document.schemaVersion !== SCHEMA_VERSION || typeof document.key !== 'string' || !isPlainObject(document.entries)) {
    return 'unreadable';
  }

  const { digest, ...rest } = document;
  const { inputs, sets } = document;

  if (digest !== sha256Hex(JSON.stringify(rest)) || !Array.isArray(inputs) || !inputs.every(isInputRow) || !Array.isArray(sets) || !sets.every((set) => isIndexList(set, inputs.length))) {
    return 'unreadable';
  }

  const rowSets = sets.map((set) => set.map((index) => inputs[index]).filter((row) => row !== undefined));
  const entries = new Map<string, CacheEntry>();

  for (const [id, value] of Object.entries(document.entries)) {
    if (!isPlainObject(value) || typeof value.testId !== 'string' || !Array.isArray(value.paths) || !Array.isArray(value.targets) || !Array.isArray(value.attempts) || !isIndexList(value.sets, rowSets.length) || !isIndexList(value.inputs, inputs.length)) {
      return 'unreadable';
    }

    entries.set(id, {
      testId: value.testId,
      paths: value.paths,
      targets: value.targets,
      attempts: value.attempts,
      sets: value.sets.map((index) => rowSets[index]).filter((rows) => rows !== undefined),
      inputs: value.inputs.map((index) => inputs[index]).filter((row) => row !== undefined),
    });
  }

  return { key: document.key, keyParts: document.keyParts, entries };
}

/**
 * Takes `removed` out of the record at `recordPath` and puts `kept` in, on
 * the record as another run may have left it since this one read it, under
 * the record's lock. A run with the cache writes under its own key, onto
 * no entries when the record is gone or no longer one under that key, as
 * another run may have taken out of it a test it saw fail. A run without
 * the cache only takes its tests out of a record there is.
 */
async function writeChanges(recordPath: string, cache: ResultCache | undefined, kept: ReadonlyMap<string, CacheEntry>, removed: ReadonlySet<string>): Promise<void> {
  await withFileLock(`${recordPath}.lock`, RECORD_LOCK_WAIT_MS, () => new Error('another run kept the record locked'), async () => {
    const read = await readRecord(recordPath);
    const latest = typeof read === 'string' ? undefined : read;
    const key = cache === undefined ? latest : { key: cache.key, keyParts: cache.keyParts };

    if (key === undefined) {
      return;
    }

    const base = latest?.key === key.key ? latest.entries : new Map<string, CacheEntry>();

    if (latest?.key === key.key && kept.size === 0 && ![...removed].some((id) => base.has(id))) {
      return;
    }

    await writeRecord(recordPath, key, new Map([...[...base].filter(([id]) => !removed.has(id)), ...kept]));
  });
}

/**
 * Writes `entries` under `key` as a `result-cache-5` document, with the
 * digest of each part of the key, and each input row and each set of rows
 * of the entries once, which each entry names by its index. A record past
 * `MAX_RECORD_BYTES` is one a later run cannot read, so it runs every
 * test.
 */
async function writeRecord(recordPath: string, { key, keyParts }: Pick<DecodedRecord, 'key' | 'keyParts'>, entries: ReadonlyMap<string, CacheEntry>): Promise<void> {
  const inputs: InputRow[] = [];
  const sets: number[][] = [];
  const rowIndex = indexer(inputs, (row: InputRow) => row);

  // Entries share each set object, and a set read from the record and one
  // the analysis answered may hold the same rows.
  const setIndex = indexer(sets, (set: readonly InputRow[]) => set.map(rowIndex));
  const stored = [...entries].map(([id, { sets: shared, inputs: rows, ...entry }]): [string, StoredEntry] => [id, { ...entry, sets: shared.map(setIndex), inputs: rows.map(rowIndex) }]);

  const document = { schemaVersion: SCHEMA_VERSION, key, keyParts, inputs, sets, entries: Object.fromEntries(stored.toSorted(([a], [b]) => compareCodePoints(a, b))) };

  // Compact: indented, a record near the size cap would pass it.
  await writeTextReport(recordPath, `${JSON.stringify({ ...document, digest: sha256Hex(JSON.stringify(document)) })}\n`);
}

/**
 * The index in `list` of what `store` makes of an item, added once: an item
 * seen before by its identity, and another whose stored form is the same
 * as one in the list by its JSON.
 */
function indexer<Item extends object, Stored>(list: Stored[], store: (item: Item) => Stored): (item: Item) => number {
  const byItem = new Map<Item, number>();
  const byText = new Map<string, number>();

  return (item) =>
    memo(byItem, item, () => {
      const stored = store(item);
      return memo(byText, JSON.stringify(stored), () => list.push(stored) - 1);
    });
}
