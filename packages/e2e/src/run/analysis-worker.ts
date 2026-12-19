/**
 * The dependency analysis of a run with the result cache, on a worker
 * thread: the analysis reads and parses files synchronously for seconds,
 * which on the run's own thread would stall the scheduler and every app
 * and engine that starts meanwhile. Started once a test is to run, so it
 * runs while the tests do. Once the run ends, it answers, for each test
 * that passed, the rows of every input the analysis finds for it, of the
 * route files Git ignores in each app it requested, and of the env keys it
 * used (`result-inputs.ts`), each read once, as Git sees
 * the checkout then, and only while it held the same as when the run
 * started.
 */

import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { errorMessage } from '@e2e-dev/core/lib/internal/errors';
import { compareCodePoints } from '@e2e-dev/core/lib/internal/globs';
import { isStrictlyInside, realpathOfExisting } from '@e2e-dev/core/lib/internal/paths';
import { analyzeDependencies, frameworkTraits, INSTALL_FILES, INSTALL_STATE_PATH, type AnalysisOptions, type AppRequests, type ResultCacheFramework } from './dependencies/index.ts';
import { heldSince, inputName, listKey, memo, projectPath, readRow, routePathspecs, takeSnapshot, timesHeld, type InputContext, type InputRow, type Snapshot } from './result-inputs.ts';
import { isInOwnPackage, NOISE_SEGMENT } from './runtime-reads.ts';

/** What the run hands the worker: the analysis's arguments, Git's view of the checkout as the run started, and the env the test workers start with. */
export type AnalysisWorkerData = {
  readonly root: string;
  readonly top: string;
  readonly framework: ResultCacheFramework;
  readonly testFiles: readonly string[];
  readonly options: Omit<AnalysisOptions, 'top' | 'snapshot'>;
  readonly start: Snapshot;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly envKey: string | undefined;
};

/** A test whose pass the run keeps: its file, the paths it requested of each app, and the env keys it and its hooks used. */
export type InputsQuestion = {
  readonly testFile: string;
  readonly requests: readonly AppRequests[];
  readonly env: readonly string[];
};

/** The rows of a test's inputs, those it shares with other tests as the same arrays, or why there are none to keep. */
export type InputsAnswer = { readonly sets: readonly (readonly InputRow[])[]; readonly rows: readonly InputRow[] } | { readonly reason: string };

/** What the worker posts: each answer, in the order of the questions, or why the analysis failed. */
export type AnalysisMessage = { readonly type: 'answers'; readonly answers: readonly InputsAnswer[] } | { readonly type: 'failed'; readonly message: string };

/** A file Git vouched for as the run started: its absolute path, its path in the checkout, and the blob Git vouched for. */
type StartBlob = { readonly file: string; readonly inCheckout: string; readonly blob: string };

/** A tsconfig or jsconfig, such as one a lookup up the directories finds or one it extends. */
const TSCONFIG = /^[jt]sconfig(?:\..+)?\.json$/u;

/**
 * The `file` keys of `files`, absolute, with the `list` keys of the
 * packages that hold them, as `snapshot` lists them. An install holds no input:
 * the lockfile and the install state stand for it. Nor does a manifest,
 * lockfile, or tsconfig outside the checkout, as a lookup up the
 * directories, of the workspace, or of what a tsconfig extends finds: the
 * files that use it are what counts, nor a package of e2e's own linked from
 * elsewhere, which the record's e2e version covers. Any other file outside
 * the checkout, such as a module of a package linked from another
 * repository, keeps its key, which `readRow` refuses: a record names no
 * path outside it. `known` holds the keys of each file worked out before
 * in `snapshot`, none for a file that holds no input: tests share most files.
 * `blobs` gets each file key whose file Git vouched for in `snapshot`, with
 * the file and its blob.
 */
function fileKeys(context: InputContext, snapshot: Snapshot, known: Map<string, readonly string[]>, blobs: Map<string, StartBlob>, files: readonly string[]): string[] {
  // Most files are below the project, where a prefix places them quicker
  // than `path.relative`, but on Windows, where paths compare in any case.
  const prefixed = process.platform !== 'win32';
  const rootPrefix = `${context.root}${path.sep}`;
  const topPrefix = `${context.top}${path.sep}`;

  const keys = files.map((file) =>
    memo(known, file, () => {
      const relative = prefixed && file.startsWith(rootPrefix) ? file.slice(rootPrefix.length) : projectPath(context.root, file);
      const inside = file === context.top || (prefixed ? file.startsWith(topPrefix) : isStrictlyInside(context.top, file));
      const input = inside ? !NOISE_SEGMENT.test(relative) || INSTALL_STATE_PATH.test(relative) : !TSCONFIG.test(path.basename(file)) && !INSTALL_FILES.some((name) => file.split(path.sep).join('/').endsWith(`/${name}`)) && !isInOwnPackage(path.dirname(file));
      const inCheckout = prefixed ? file.slice(topPrefix.length) : path.relative(context.top, file).split(path.sep).join('/');
      const blob = input && inside ? snapshot.clean.get(inCheckout) : undefined;

      if (blob !== undefined) {
        blobs.set(`file:${relative}`, { file, inCheckout, blob });
      }

      return !input ? [] : inside ? [`file:${relative}`, listKey(context, snapshot, path.dirname(file))] : [`file:${relative}`];
    }),
  );

  return [...keys.flatMap(([file]) => file ?? []), ...new Set(keys.flatMap(([, list]) => list ?? []))];
}

const port = parentPort;

if (port !== null) {
  const data: AnalysisWorkerData = workerData;
  const post = (message: AnalysisMessage): void => port.postMessage(message);
  const realRoot = realpathOfExisting(data.root);
  const context: InputContext = { root: realRoot, top: data.top, rootInCheckout: path.relative(data.top, realRoot).split(path.sep).join('/'), apps: data.options.apps.map((app) => realpathOfExisting(app.root)), traits: frameworkTraits(data.framework), env: data.env, envKey: data.envKey };
  const analysis = analyzeDependencies(data.root, data.framework, data.testFiles, { ...data.options, top: data.top, snapshot: data.start });

  // A run that ends before it asks never awaits the analysis: its failure is said when the run asks.
  analysis.catch(() => undefined);

  port.once('message', async (questions: readonly InputsQuestion[]) => {
    try {
      // What each test depends on does not wait for Git to say what the
      // checkout holds now.
      const ending = takeSnapshot(data.top, data.options.ignored, routePathspecs(context, data.top));
      ending.catch(() => undefined);

      // Nor do the keys of its inputs: Git's view as the run started places
      // each file in a package. One a package.json added or removed during
      // the run moves holds no pass: the list of the package above it
      // changed too.
      const analyzed = await analysis;
      const known = new Map<string, readonly string[]>();
      const blobs = new Map<string, StartBlob>();
      const setKeys = new Map<ReadonlySet<string>, readonly string[]>();
      const asked = questions.map(({ testFile, requests, env }) => {
        const inputs = analyzed.inputs(testFile, requests);

        return typeof inputs === 'string'
          ? inputs
          : {
              shared: inputs.shared.map((files) => [files, memo(setKeys, files, () => fileKeys(context, data.start, known, blobs, [...files].toSorted()))] as const),
              own: [
                ...fileKeys(context, data.start, known, blobs, inputs.files),
                ...inputs.outputs.map((file) => `output:${projectPath(context.root, file)}`),
                ...new Set(inputs.directories.filter((directory) => directory === context.top || isStrictlyInside(context.top, directory)).map((directory) => listKey(context, data.start, directory))),
                ...new Set(requests.map(({ root }) => `routes:${projectPath(context.root, realpathOfExisting(root))}`)),
                ...(env.length === 0 ? [] : [`env:${[...new Set(env)].toSorted(compareCodePoints).map(encodeURIComponent).join(',')}`]),
              ],
            };
      });

      // While Git says what the checkout holds now, each file it vouched for
      // as the run started is checked by its times, or else why it cannot be.
      const timed = new Map<string, boolean | string>(
        [...blobs].map(([key, { file }]) => {
          try {
            return [key, timesHeld(file, data.start.at)];
          } catch (error) {
            return [key, errorMessage(error)];
          }
        }),
      );
      const end = await ending;
      const rows = new Map<string, InputRow | string>();
      const sets = new Map<ReadonlySet<string>, readonly InputRow[] | string>();

      // Each input is read once, as it is at the end of the run, and is kept
      // only while it held the same since the run started: every test of the
      // run then read it as it is.
      const row = (key: string): InputRow | string =>
        memo(rows, key, () => {
          const held = timed.get(key);
          const started = blobs.get(key);

          if (typeof held === 'string') {
            return `${inputName(key)} could not be read: ${held}`;
          }

          try {
            const found: InputRow | string = started !== undefined && end.clean.get(started.inCheckout) === started.blob ? [key, started.blob] : readRow(context, end, key);

            if (typeof found === 'string') {
              return found;
            }

            return (held === undefined ? heldSince(context, data.start, found) : held && found[1] === started?.blob) ? found : `${inputName(key)} changed during the run`;
          } catch (error) {
            // A path this cannot read, such as a link that leads nowhere,
            // keeps no pass that used it, and fails no other.
            return `${inputName(key)} could not be read: ${errorMessage(error)}`;
          }
        });

      const rowsOf = (keys: readonly string[]): InputRow[] | string => {
        const found: InputRow[] = [];

        for (const key of keys) {
          const read = row(key);

          if (typeof read === 'string') {
            return read;
          }

          found.push(read);
        }

        return found;
      };

      const answers = asked.map((inputs): InputsAnswer => {
        if (typeof inputs === 'string') {
          return { reason: inputs };
        }

        const shared: (readonly InputRow[])[] = [];

        for (const [files, keys] of inputs.shared) {
          // A set many tests share is read into rows once, and posted once.
          const found = memo(sets, files, () => rowsOf(keys));

          if (typeof found === 'string') {
            return { reason: found };
          }

          shared.push(found);
        }

        const own = rowsOf(inputs.own);

        return typeof own === 'string' ? { reason: own } : { sets: shared, rows: own };
      });

      post({ type: 'answers', answers });
    } catch (cause) {
      post({ type: 'failed', message: errorMessage(cause) });
    }
  });
}
