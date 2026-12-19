/**
 * The inputs a pass the result cache keeps depends on, each one row of the
 * record: its key `<kind>:<rest>` and the hash of what it held, read from
 * what Git says of the checkout (`Snapshot`) where Git vouches for it.
 * Paths are project-relative with `/` separators, `..` in front for one
 * outside the project but inside the checkout.
 *
 * - `file`: a file's content as its Git blob hash: the one Git's index holds
 *   for a regular file Git tracks whose working copy matches it, else the
 *   hash of the file as it is, such as one Git ignores, as an env file or a
 *   workspace package's build, or of the file a symbolic link leads to. A
 *   missing file holds `MISSING`.
 * - `list`: the names of the files Git lists, tracked or untracked and not
 *   ignored, under an app's root, or in the package at the path, by the
 *   nearest package.json above each, which a file added, removed, or
 *   renamed there changes.
 * - `output`: a build output file as the framework's `outputHash` reads it.
 * - `env:<names>`: the values of the env keys the test and its hooks used,
 *   by their names, each URI-encoded, joined by commas. A name that ends in
 *   `*` stands for every key it is the prefix of, and `*` for the whole env.
 *
 * An env row holds the HMAC-SHA-256 of the values under a random key kept
 * apart from the output directory, as `readEnvKey` reads it: a record
 * uploaded with the reports then does not let anyone find a value by
 * hashing the ones it may be.
 */

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readlinkSync, statSync, writeFileSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { errorMessage } from '@e2e-dev/core/lib/internal/errors';
import { compareCodePoints } from '@e2e-dev/core/lib/internal/globs';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { isStrictlyInside, onDiskPath, realpathOfExisting } from '@e2e-dev/core/lib/internal/paths';
import { GitFailure, gitOutput, repositoryRoot } from '../internal/git.ts';
import type { FrameworkTraits } from './dependencies/index.ts';

/** One input of a pass: its key and the hash of what it held. */
export type InputRow = readonly [key: string, value: string];

/** What reading an input needs: the project's and the checkout's real roots, the real root of each app the config declares, the framework, the env the test workers start with, and the key env rows are hashed with. */
export type InputContext = {
  readonly root: string;
  readonly top: string;
  /** `root` relative to `top`, with `/` separators: empty when they are one. */
  readonly rootInCheckout: string;
  readonly apps: readonly string[];
  readonly traits: FrameworkTraits;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** From `readEnvKey`: undefined when it could not be read, and then no env row holds or is kept. */
  readonly envKey: string | undefined;
};

/** What Git said of the checkout at one moment, each path relative to the checkout with `/` separators. */
export type Snapshot = {
  /** When it was taken, in milliseconds. */
  readonly at: number;
  /** The blob hash Git's index holds for each regular file Git tracks whose working copy matches it, and whose changes Git does not leave out. */
  readonly clean: ReadonlyMap<string, string>;
  /** Every file Git lists that is there: tracked, or untracked and not ignored. */
  readonly listed: ReadonlySet<string>;
  /** Every file Git tracks that is gone from the working copy. */
  readonly deleted: ReadonlySet<string>;
  /** The hash Git names its objects by. */
  readonly algorithm: 'sha1' | 'sha256';
  /** Every file Git ignores that the route pathspecs given to `takeSnapshot` match. */
  readonly ignoredRoutes: readonly string[];
  /** Every folder that is a Git repository of its own, a submodule or a clone Git does not track, whose files Git lists none of. */
  readonly nested: readonly string[];
};

/** Past this a file is not hashed, and a pass that used it is not kept or reused. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;

/**
 * How long before a snapshot a path may have last changed for what it
 * holds then to be taken as what it holds now: a file system clock may lag
 * a little, and one that keeps whole seconds may round a time down by up
 * to two seconds.
 */
const SLACK_MS = 100;
const COARSE_SLACK_MS = 2000;

/** A path with a `..`, `.`, or empty segment, or a separator or drive other than `/`. */
const UNPLAIN_PATH = /(?:^|\/)\.{0,2}(?:\/|$)|[\\:]/u;

/** The project root of each context, relative to its checkout with `/` separators. */
/** How many links a path may lead through before it counts as a loop, as Linux allows. */
const MAX_LINK_HOPS = 40;

const SHA256 = /^[a-f0-9]{64}$/u;

/**
 * Git's file modes of a regular file, which the index holds the blob of its
 * content for. A symbolic link's blob holds where it leads, not what the
 * file there holds.
 */
const FILE_MODES: ReadonlySet<string> = new Set(['100644', '100755']);

/** The value of a path that is not there. */
const MISSING = sha256Hex('\0none');

/** The value of a path that is there but is no file. */
const NOT_A_FILE = sha256Hex('\0not a file');

const GIT_TIMEOUT_MS = 30_000;

/** What a snapshot lists, by package: worked out once per snapshot. */
type Packages = {
  /** Every file the snapshot lists, sorted. */
  readonly sorted: readonly string[];
  /** The names of the files of each package whose package.json Git lists, and of the checkout's root, by its directory. */
  readonly lists: ReadonlyMap<string, readonly string[]>;
  /** The directory of the package that holds the files of `directory`, both relative to the checkout: the nearest one at or above it in `lists`. */
  owner(directory: string): string;
};

const packageLists = new WeakMap<Snapshot, Packages>();

/** The `list` key of the files of each directory, by snapshot. */
const directoryListKeys = new WeakMap<Snapshot, Map<string, string>>();

/**
 * The key of the project at `root` that env rows are hashed with, made on
 * first use: undefined when it cannot be made. It is in
 * `node_modules/.cache`, which projects ignore, so it stays on this
 * computer. Throws when there is one this cannot read, so the run says
 * why it reuses no pass.
 */
export function readEnvKey(root: string): string | undefined {
  const file = path.join(root, 'node_modules', '.cache', 'e2e', 'result-cache-env.key');

  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  } catch {
    // The key a run made before stays: `wx` does not write over it. One
    // that cannot be made cannot be read either.
  }

  let key: string;

  try {
    key = readFileSync(file, 'utf8');
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') {
      return undefined;
    }

    throw new Error(`could not read ${file}, the key env values are hashed with: ${errorMessage(cause)}`, { cause });
  }

  if (!SHA256.test(key)) {
    throw new Error(`${file}, the key env values are hashed with, holds no key: delete it, and the next run makes another`);
  }

  return key;
}

/** `file` relative to `root`, with `/` separators. */
export function projectPath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/') || '.';
}

/** Whether `row` has the shape of a row: a key and a value. */
export function isInputRow(row: unknown): row is InputRow {
  return Array.isArray(row) && row.length === 2 && typeof row[0] === 'string' && typeof row[1] === 'string';
}

/** How a miss names `key`: its path, with what of it counts when that is not its content. */
export function inputName(key: string): string {
  const separator = key.indexOf(':');
  const kind = key.slice(0, separator);
  const rest = key.slice(separator + 1);

  switch (kind) {
    case 'file':
      return rest;
    case 'list':
      return `the files in ${rest} (added, removed, or renamed)`;
    case 'output':
      return `${rest} (build output)`;
    case 'env':
      return `env ${rest.split(',').map(decodeURIComponent).join(', ')}`;
    case 'routes':
      return `the route files Git ignores in ${rest} (added, removed, renamed, or changed)`;
    default:
      return key;
  }
}

/** The root from which both the Git listing and change queries must be made. */
export async function checkoutRoot(projectRoot: string): Promise<string> {
  try {
    return realpathOfExisting(await repositoryRoot(projectRoot, AbortSignal.timeout(GIT_TIMEOUT_MS)));
  } catch (error) {
    if (error instanceof GitFailure) {
      throw new Error(`the project's files could not be listed with git, which needs the project in a git repository: ${error.message}`, { cause: error });
    }

    throw error;
  }
}

/**
 * The Git pathspecs of where each app of `context` keeps its route files,
 * in the checkout `top`, with `/` separators and the special characters
 * of an app's path escaped.
 */
export function routePathspecs(context: Pick<InputContext, 'apps' | 'traits'>, top: string): string[] {
  return context.apps.flatMap((app) => {
    const relative = path.relative(top, app).split(path.sep).join('/').replace(/[*?[\\]/gu, (special) => `\\${special}`);
    return context.traits.routeGlobs.map((glob) => `:(glob)${relative === '' ? '' : `${relative}/`}${glob}`);
  });
}

/**
 * The route files Git ignores in the app at `app`, relative to the
 * checkout, which `snapshot` lists, with each link there, as one to a
 * folder of pages, and each path that is gone.
 */
function ignoredRoutesIn(context: InputContext, snapshot: Snapshot, app: string): string[] {
  const relative = path.relative(context.top, app).split(path.sep).join('/');
  const prefix = relative === '' ? '' : `${relative}/`;

  return snapshot.ignoredRoutes.filter((file) => {
    if (!file.startsWith(prefix)) {
      return false;
    }

    return context.traits.routeFile.test(file.slice(prefix.length)) || lstatSync(path.join(context.top, file), { throwIfNoEntry: false })?.isSymbolicLink() !== false;
  });
}

/** The files `git ls-files` prints with `args` in the checkout `top`. */
async function gitFiles(top: string, args: readonly string[]): Promise<string[]> {
  const output = await gitOutput(top, ['ls-files', '-z', ...args], AbortSignal.timeout(GIT_TIMEOUT_MS));
  return output.split('\0').filter((line) => line !== '');
}

/**
 * What Git says of the checkout at `top` now: the blob hash of each file
 * whose working copy matches the index, and every file it lists, but those
 * under the `ignored` directories, which the run writes. Git compares the
 * content of a file whose times changed but its size did not, so one
 * touched alone is still clean. Git does not check a file marked
 * `--assume-unchanged` or `--skip-worktree` (`ls-files -v` tags it other
 * than `H`), so its blob vouches for nothing. It lists the files Git
 * ignores that the pathspecs `routes` match as well (`routePathspecs`).
 */
export async function takeSnapshot(top: string, ignored: readonly string[], routes: readonly string[] = []): Promise<Snapshot> {
  const at = Date.now();

  // The scans for files Git does not track take the longest: the index is
  // read while they run.
  const others = Promise.all([gitFiles(top, ['--others', '--exclude-standard']), routes.length === 0 ? [] : gitFiles(top, ['--others', '--ignored', '--exclude-standard', '--', ...routes])]);
  others.catch(() => undefined);

  const lines = (await gitFiles(top, ['--stage', '-v', '--modified', '--deleted'])).map((line) => {
    const tab = line.indexOf('\t');
    const [tag = '', mode = '', oid = '', stage = ''] = line.slice(0, tab).split(' ');
    return { tag, mode, oid, stage, file: line.slice(tab + 1) };
  });
  const prefixes = ignored.map((directory) => `${path.relative(top, onDiskPath(directory)).split(path.sep).join('/')}/`);
  const written = (file: string): boolean => prefixes.some((prefix) => file.startsWith(prefix));

  // After each file of the index, Git prints a line tagged `C` for one it
  // finds modified, and `R` as well as `C` for one deleted: no index entry
  // is tagged either.
  const changed = new Set(lines.filter(({ tag }) => tag === 'C').map(({ file }) => file));
  const gone = new Set(lines.filter(({ tag }) => tag === 'R').map(({ file }) => file));
  const clean = new Map<string, string>();
  const tracked: string[] = [];
  const nested: string[] = [];
  let algorithm: Snapshot['algorithm'] = 'sha1';

  for (const { tag, mode, oid, stage, file } of lines) {
    if (tag === 'C' || tag === 'R') {
      continue;
    }

    if (oid.length === 64) {
      algorithm = 'sha256';
    }

    if (written(file)) {
      continue;
    }

    if (mode === '160000') {
      nested.push(file);
    }

    if (!gone.has(file)) {
      tracked.push(file);
    }

    if (tag === 'H' && FILE_MODES.has(mode) && stage === '0' && !changed.has(file)) {
      clean.set(file, oid);
    }
  }

  const [untracked, ignoredRoutes] = await others;
  const listed = new Set([...untracked.filter((file) => !written(file)), ...tracked]);

  // Git lists a clone it does not track as its folder, with a `/` after it.
  nested.push(...[...listed].filter((file) => file.endsWith('/')).map((file) => file.slice(0, -1)));

  return { at, clean, listed, deleted: new Set([...gone].filter((file) => !written(file))), algorithm, ignoredRoutes, nested };
}

/**
 * The packages of `snapshot` with the names of their files. A package's
 * package.json is in the list of the package above it too, as adding or
 * removing one moves where the files below it belong.
 */
function listsOf(snapshot: Snapshot): Packages {
  return memo(packageLists, snapshot, () => {
    const sorted = [...snapshot.listed].toSorted(compareCodePoints);
    const lists = new Map<string, string[]>([['.', []], ...sorted.filter((file) => path.posix.basename(file) === 'package.json').map((file): [string, string[]] => [path.posix.dirname(file), []])]);
    const owners = new Map<string, string>();
    const owner = (directory: string): string => memo(owners, directory, () => (lists.has(directory) ? directory : owner(path.posix.dirname(directory))));

    for (const file of sorted) {
      lists.get(owner(path.posix.dirname(file)))?.push(file);

      if (path.posix.basename(file) === 'package.json' && path.posix.dirname(file) !== '.') {
        lists.get(owner(path.posix.dirname(path.posix.dirname(file))))?.push(file);
      }
    }

    return { sorted, lists, owner };
  });
}

/**
 * The `list` key of the files in `directory`, absolute and inside the
 * checkout, in `snapshot`: of the deepest app root that holds it, whose
 * list holds every file under it, a package's below it included, or else
 * of the package that holds it.
 */
export function listKey(context: InputContext, snapshot: Snapshot, directory: string): string {
  return memo(memo(directoryListKeys, snapshot, () => new Map<string, string>()), directory, () => {
    const [app] = context.apps.filter((root) => root === directory || isStrictlyInside(root, directory)).toSorted((a, b) => b.length - a.length);
    return `list:${projectPath(context.root, app ?? path.join(context.top, listsOf(snapshot).owner(path.relative(context.top, directory).split(path.sep).join('/') || '.')))}`;
  });
}

/**
 * The row of `key` as `snapshot` and the files are now, or why it is not
 * one to keep: a path outside the checkout, a file too large to read, or
 * build output that cannot be read.
 */
export function readRow(context: InputContext, snapshot: Snapshot, key: string): InputRow | string {
  const separator = key.indexOf(':');
  const kind = key.slice(0, separator);
  const rest = key.slice(separator + 1);

  if (kind === 'env') {
    if (context.envKey === undefined) {
      return 'the key env values are hashed with could not be read';
    }

    // Windows matches env names case-insensitively, as an app command's env does.
    const fold = (name: string): string => (process.platform === 'win32' ? name.toUpperCase() : name);
    const entries = Object.entries(context.env)
      .flatMap(([name, value]) => (value === undefined ? [] : [[fold(name), value] as const]))
      .toSorted(([a], [b]) => compareCodePoints(a, b));
    const values = rest
      .split(',')
      .map((name) => fold(decodeURIComponent(name)))
      .map((name) => (name.endsWith('*') ? entries.filter(([entry]) => entry.startsWith(name.slice(0, -1))) : (entries.find(([entry]) => entry === name)?.[1] ?? null)));

    return [key, createHmac('sha256', context.envKey).update(JSON.stringify(values)).digest('hex')];
  }

  // Most keys name a file of the project Git vouched for: one with no
  // `..`, `.`, or empty segment, and no separator but `/`, is in the
  // checkout below the project.
  if (kind === 'file' && !UNPLAIN_PATH.test(rest)) {
    const oid = snapshot.clean.get(context.rootInCheckout === '' ? rest : `${context.rootInCheckout}/${rest}`);

    if (oid !== undefined) {
      return [key, oid];
    }
  }

  const file = path.join(context.root, rest);
  const inCheckout = path.relative(context.top, file).split(path.sep).join('/');

  if (file !== context.top && !isStrictlyInside(context.top, file)) {
    return `${rest} is outside the checkout`;
  }

  // Git allows a newline in a file name, and no NUL.
  if (kind === 'list') {
    const { sorted, lists } = listsOf(snapshot);
    const names = context.apps.includes(file) ? sorted.filter((name) => inCheckout === '' || name.startsWith(`${inCheckout}/`)) : (lists.get(inCheckout === '' ? '.' : inCheckout) ?? []);
    return [key, sha256Hex(names.join('\0'))];
  }

  // The route files Git ignores in an app count by their names and
  // contents: the analysis reads none, though one may serve a path in place
  // of the file the analysis read.
  if (kind === 'routes') {
    const routes: [string, string][] = [];

    for (const route of ignoredRoutesIn(context, snapshot, file)) {
      const stats = statSync(path.join(context.top, route), { throwIfNoEntry: false });

      if (stats !== undefined && stats.size > MAX_FILE_BYTES) {
        return `${route} is too large`;
      }

      routes.push([route, stats === undefined ? MISSING : stats.isFile() ? createHash('sha256').update(readFileSync(path.join(context.top, route))).digest('hex') : NOT_A_FILE]);
    }

    return [key, sha256Hex(JSON.stringify(routes))];
  }

  const oid = kind === 'file' ? snapshot.clean.get(inCheckout) : undefined;

  if (oid !== undefined) {
    return [key, oid];
  }

  // A link counts by where it leads as well as by what the file there
  // holds: a bundler resolves the imports of the file from there.
  const destinations: string[] = [];

  if (kind === 'file') {
    for (let target = file; destinations.length < MAX_LINK_HOPS && lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() === true; ) {
      const destination = readlinkSync(target);
      destinations.push(destination);
      target = path.resolve(path.dirname(target), destination);
    }
  }

  const row = (value: string): InputRow => [key, destinations.length === 0 ? value : sha256Hex(JSON.stringify([...destinations, value]))];
  const stats = statSync(file, { throwIfNoEntry: false });

  if (stats === undefined || !stats.isFile()) {
    return kind === 'output' ? `${rest} cannot be read as build output` : row(stats === undefined ? MISSING : NOT_A_FILE);
  }

  if (stats.size > MAX_FILE_BYTES) {
    return `${rest} is too large`;
  }

  if (kind === 'output') {
    const hash = context.traits.outputHash(file);
    return hash === undefined ? `${rest} cannot be read as build output` : [key, hash];
  }

  const content = readFileSync(file);

  // As Git hashes a blob, so the row of a clean file is the blob Git's index holds.
  return row(createHash(snapshot.algorithm).update(`blob ${content.length}\0`).update(content).digest('hex'));
}

/** Whether `stats` changed at or after `since`, less the slack: `SLACK_MS`, or `COARSE_SLACK_MS` for a time in whole seconds. */
function changedSince(stats: BigIntStats, since: number): boolean {
  return [stats.ctimeNs, stats.mtimeNs].some((time) => time >= BigInt(since - (time % 1_000_000_000n === 0n ? COARSE_SLACK_MS : SLACK_MS)) * 1_000_000n);
}

/**
 * Whether `row`, read from the snapshot `end` as a run ends, held the same
 * as the run started, at `start`: the path did not change since, by its
 * times and those of each link on the way from it, nor by the blob Git vouched for then,
 * and a path missing now was not there then, as Git listed no such file.
 * A package has
 * the same names. A run's env does not change while it runs.
 */
export function heldSince(context: InputContext, start: Snapshot, row: InputRow): boolean {
  const [key, value] = row;
  const kind = key.slice(0, key.indexOf(':'));

  if (kind === 'env') {
    return true;
  }

  // For routes, the same route files, none of them, nor a link on the way
  // from one, changed since the run started.
  if (kind === 'list' || kind === 'routes') {
    const before = readRow(context, start, key);

    return typeof before !== 'string' && before[1] === value && (kind === 'list' || ignoredRoutesIn(context, start, path.join(context.root, key.slice(key.indexOf(':') + 1))).every((route) => {
      const file = path.join(context.top, route);
      const stats = lstatSync(file, { bigint: true, throwIfNoEntry: false });

      return stats !== undefined && linksHeld(file, stats, start.at);
    }));
  }

  const rest = key.slice(key.indexOf(':') + 1);
  const file = path.join(context.root, rest);
  const inCheckout = UNPLAIN_PATH.test(rest) ? path.relative(context.top, file).split(path.sep).join('/') : context.rootInCheckout === '' ? rest : `${context.rootInCheckout}/${rest}`;
  const oid = kind === 'file' ? start.clean.get(inCheckout) : undefined;
  const link = lstatSync(file, { bigint: true, throwIfNoEntry: false });

  // FIXME: a file Git ignores that was there as the run started, and was
  // deleted during it, holds as missing: the snapshot lists no such file.
  if (link === undefined) {
    return oid === undefined && !start.listed.has(inCheckout);
  }

  return (link.isSymbolicLink() || oid === undefined || oid === value) && linksHeld(file, link, start.at);
}

/**
 * Whether `file`, which Git vouched for as the run started, held since
 * `since` by its times, as `heldSince` checks it: its blob as the run ends
 * must still be the one Git vouched for.
 */
export function timesHeld(file: string, since: number): boolean {
  const link = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return link !== undefined && linksHeld(file, link, since);
}

/**
 * Whether `file`, whose own stats are `stats`, held since `since`, with
 * each link on the way from it to the file it leads to, by their times.
 */
function linksHeld(file: string, stats: BigIntStats, since: number): boolean {
  let target = file;
  let hop: BigIntStats | undefined = stats;

  for (let hops = 0; hop !== undefined; hops++) {
    if (hops > MAX_LINK_HOPS || changedSince(hop, since)) {
      return false;
    }

    if (!hop.isSymbolicLink()) {
      return true;
    }

    target = path.resolve(path.dirname(target), readlinkSync(target));
    hop = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  }

  // A link that leads nowhere now may have led to a file as the run
  // started: removing it changed the nearest directory above it that is
  // still there.
  let directory = path.dirname(target);

  while (statSync(directory, { throwIfNoEntry: false })?.isDirectory() !== true && path.dirname(directory) !== directory) {
    directory = path.dirname(directory);
  }

  const parent = statSync(directory, { bigint: true, throwIfNoEntry: false });

  return parent !== undefined && !changedSince(parent, since);
}

/**
 * The value `cache` holds for `key`, made by `make` the first time it is
 * asked for. A value of undefined is made again each time.
 */
export function memo<Key, Value>(cache: { get(key: Key): Value | undefined; set(key: Key, value: Value): unknown }, key: Key, make: () => Value): Value {
  let value = cache.get(key);

  if (value === undefined) {
    value = make();
    cache.set(key, value);
  }

  return value;
}
