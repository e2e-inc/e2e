/**
 * What a test's result depends on, for reusing the result of a test whose
 * inputs did not change: the test file and what it imports, the files that
 * serve each path it requested and what they import, the files every path
 * of those apps depends on, and the files every test depends on. The config
 * names each app's root, and a framework module reads the app there and
 * turns a URL path into the files that serve it. This module walks imports and lists the input files. A file
 * added, removed, or renamed shows in the names of the files of its
 * package (`result-inputs.ts`).
 *
 * A project file that no route or test imports, or that is no script or
 * stylesheet, is an input of every path of the app it is in, or of every
 * test outside any app, since a page may read it at runtime (a font, a file
 * read with `fs`, a file in `public/`). It counts by its content alone. A
 * file a bundler alias leads
 * to counts with what it imports, as a package may import it by the alias.
 * A file Git ignores is no input, even one a page reads at runtime. One
 * a tool of the framework looks for by its name (`FrameworkTraits.toolFiles`)
 * in an app's directory, or in one above it up to the project's, counts
 * with what it imports for every path of the app, even when a route
 * imports it as well, as PostCSS looks for its config from the app's
 * directory up. So do the
 * lockfiles, manifests, and install state files of the app and the
 * project and above, and the files the module graph read to resolve
 * imports, such as tsconfigs and package manifests. The e2e config, which the runner loads for every
 * test, counts with what it imports. A test that itself imports a module
 * named only at runtime (`import(name)`), or one this cannot find, or whose
 * config does, depends on every file of the repository. When such a module
 * is in what an app serves instead, the test depends on every file of the
 * repository except those only test files import.
 *
 * A server component, or the test itself, may fetch a path of an app
 * where the browser does not see it: the files that serve that path are
 * inputs too. A URL known only at runtime counts when a worker or managed
 * app observes the request.
 *
 * The module graph and the framework load only when a run analyzes, so a
 * run without the result cache does not load the parser they need.
 */

import { lstatSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareCodePoints } from '@e2e-dev/core/lib/internal/globs';
import { isStrictlyInside, realpathOfExisting } from '@e2e-dev/core/lib/internal/paths';
import { memo, type Snapshot } from '../result-inputs.ts';
import type { Closure, ModuleGraph } from './graph.ts';
import { NEXTJS_FRAMEWORKS } from './nextjs-traits.ts';

/** What serving one URL path of an app depends on. */
export type AppResolution = {
  /** The files that may serve it, absolute; none for a path the framework serves itself, such as a build asset. */
  readonly files: readonly string[];
  /** The build output files that serve it, absolute, such as a prerendered page. */
  readonly outputs?: readonly string[];
  /** Whether any route of the app may serve it, such as through a rewrite whose destination is not known. */
  readonly everyRoute: boolean;
  /** Whether any route of any app may serve it, such as through a rewrite to another origin on this computer. */
  readonly everyApp: boolean;
  /** Whether the framework serves it itself, such as a build asset, so that no file of the app's own counts for it. */
  readonly framework: boolean;
  /** Why what serves it is not all known, such as a build output the build does not name, which keeps no pass that requested it. */
  readonly unread?: string;
};

/** One app of a framework, as the analysis reads it. Paths are absolute. */
export type FrameworkApp = {
  /** The app's directory: a file below it that no route or test imports is an input of this app's paths alone. */
  readonly root: string;
  /** Every file a route serves from: these and what they import belong to the paths that resolve to them. */
  readonly entries: readonly string[];
  /** Files every path of the app depends on, with what they import, such as config and env files, whether they are there or not. */
  readonly shared: readonly string[];
  /** Why the app's config, and so its routing, is not known, as said after `the config of the app in <root>`, or undefined when it is. */
  readonly configProblem: string | undefined;
  /** Whether where the app's imports lead is not all known, as with bundler rules its config holds that cannot be read: any file of the repository but a test file may then serve any path of it. */
  readonly unknownImports: boolean;
  /** Whether the app may read any file as it starts, as a config that reads files does: every file of the project then counts for every path of it. */
  readonly readsAnyFile: boolean;
  /** The build output files every path of the app depends on, such as its manifests; none for an app served from source. */
  readonly outputs: readonly string[];
  /** The build output files any route of the app may serve a path from, such as each page's prerendered responses; none for an app served from source. */
  readonly routeOutputs: readonly string[];
  /** Why the build output any route of the app serves from is not all known, which keeps no pass that may reach every route. */
  readonly routeUnread?: string;
  /** What serving `pathname` depends on, or undefined when the app does not serve it, such as a path outside its basePath. */
  resolve(pathname: string): AppResolution | undefined;
};

/** A framework's apps in a project. */
export type Framework = {
  /** The root directory of each app, absolute, whose tsconfig the bundler resolves `paths` aliases by. */
  readonly appRoots: readonly string[];
  /** The bundler aliases of each app, by its root: where each specifier may also lead, an absolute path or a package. */
  readonly aliases: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
  /** Whether the absolute `file` is no input: a build output, or a repository document outside what an app serves. */
  excluded(file: string): boolean;
  /** The apps, read with the module graph for what their middleware and routes import. */
  apps(graph: ModuleGraph): readonly FrameworkApp[];
};

/**
 * An app the config declares: its root, absolute, the env its command
 * starts with, undefined when not known before it starts, and the paths
 * its command's executable and arguments name, absolute, any of which may
 * be a script it runs, such as a custom server or a seed script.
 */
export type DeclaredApp = {
  readonly root: string;
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly scripts: readonly string[];
};

/** The URL paths a test requested of the app at `root`, absolute. */
export type AppRequests = {
  readonly root: string;
  readonly paths: readonly string[];
};

/** Reads a framework's apps at the roots `apps` declares, from the project's files, project-relative with `/` separators, in the checkout `top`. */
export type DiscoverFramework = (projectRoot: string, files: readonly string[], options: { readonly apps: readonly DeclaredApp[]; readonly top: string }) => Promise<Framework>;

/** What the runner knows of a framework before the analysis reads the project. */
export type FrameworkTraits = {
  /**
   * The paths a page requests by itself, at a time no test decides, such as
   * the dev server's hot reload updates. The framework serves them itself,
   * so they enter no app the page did not enter.
   */
  readonly backgroundRequests: RegExp;
  /** The at-rules, beyond CSS's `@import` and Sass's `@use` and `@forward`, a stylesheet names a file with, as the framework's CSS tools read them. */
  readonly styleAtRules: readonly string[];
  /** The calls the framework's bundlers load the files of a directory with, as `require.context(directory, recursive, filter)` names them. */
  readonly contextCalls: readonly (`require.${string}` | `import.meta.${string}`)[];
  /** The calls the framework's bundlers load the files a list of globs matches with, as `import.meta.glob(globs, options)` names them. */
  readonly globCalls: readonly (`require.${string}` | `import.meta.${string}`)[];
  /** Why the directory `root`, absolute, holds no app of the framework, or undefined when it holds one. */
  appRootProblem(root: string): string | undefined;
  /** Where an app keeps its route files, and the files that decide its routes, such as its config, as Git glob pathspecs relative to its root with `/` separators. */
  readonly routeGlobs: readonly string[];
  /** The files of an app the framework may serve a route from, or that decide its routes, by their path relative to the app's root with `/` separators, such as a page or the config. */
  readonly routeFile: RegExp;
  /**
   * The names of the files the framework and its tools look for in an
   * app's directory, or in one above it up to the project's, and load with
   * what they import for every path of the app, such as a CSS tool's config.
   */
  readonly toolFiles: RegExp;
  /** The app path a request to `url` names for the framework to serve from, as its image optimizer's does, which the visited paths take in; undefined for any other request. */
  assetSource(url: URL): string | undefined;
  /** The request headers, by lower-case name, the browser engine reports for `isPrefetch`. */
  readonly requestHeaders: readonly string[];
  /**
   * Whether the framework's client asked for `request` ahead of use, beyond
   * the browser prefetches the engine marks itself. A prefetch shows nothing
   * the pages that use it do not, so it adds no dependency.
   */
  isPrefetch(request: { readonly headers: Readonly<Record<string, string>>; readonly redirectedFrom: string | undefined }): boolean;
  /**
   * The SHA-256 of what of the build output `file`, absolute, decides how
   * the app serves, without what each build makes anew, such as its id;
   * undefined when it cannot be read.
   */
  outputHash(file: string): string | undefined;
  /** Why a process that serves the app with `NODE_ENV` set to `nodeEnv`, started with `argv` after Node's own arguments, serves it in a way this mode does not read, or undefined when it does. */
  serverProblem(nodeEnv: string | undefined, argv: readonly string[]): string | undefined;
};

/** The inputs of one test as the analysis reads them, absolute. */
export type DependencyInputs = {
  /** Sets of files whose content counts that many tests share, each the same object in all of them. */
  readonly shared: readonly ReadonlySet<string>[];
  /** The other files whose content counts, whether they are there or not, such as the test's and what serves its paths, sorted. */
  readonly files: readonly string[];
  /** The build output files whose content counts, as `FrameworkTraits.outputHash` reads it, sorted. */
  readonly outputs: readonly string[];
  /** The directories whose files count once added, removed, or renamed, as one a `require.context` lists, absolute, though it matched none of them. */
  readonly directories: readonly string[];
};

/**
 * The inputs of a test file and the paths it requested of each app, as the
 * analysis read the project, or why the analysis cannot vouch for them.
 */
export type DependencyAnalysis = {
  inputs(testFile: string, requests: readonly AppRequests[]): DependencyInputs | string;
};

/** How `analyzeDependencies` reads a project, besides its root, framework, and test files. */
export type AnalysisOptions = {
  /** Directories left out, absolute, such as the run's output. */
  readonly ignored: readonly string[];
  /** The e2e config file, absolute, which the runner loads for every test; undefined without one. */
  readonly configFile?: string | undefined;
  /** The apps the config declares, each read in the env of its command: without one, its config is not known. */
  readonly apps: readonly DeclaredApp[];
  /** The root of the Git checkout that holds the project, absolute. */
  readonly top: string;
  /** What Git said of the checkout as the run started, whose files the analysis reads. */
  readonly snapshot: Pick<Snapshot, 'clean' | 'listed' | 'deleted' | 'nested'>;
};

/** An app with what every one of its routes reaches, and the inputs every path of it shares. */
type AppInputs = {
  readonly app: FrameworkApp;
  readonly routes: Closure;
  /** The app's shared files, with what they import, and the files in it no route or test imports. */
  readonly shared: Closure;
};

/** What serving a test's paths reaches: the apps in scope, those whose every route it reaches, and the files it serves, or why that is not all known. */
type Served = {
  readonly scope: ReadonlySet<AppInputs>;
  readonly everyRoute: ReadonlySet<AppInputs>;
  readonly closures: readonly Closure[];
  readonly outputs: ReadonlySet<string>;
  readonly unread: string | undefined;
};

const FRAMEWORKS = NEXTJS_FRAMEWORKS;

/** The frameworks result reuse can analyze. */
export type ResultCacheFramework = keyof typeof FRAMEWORKS;

/** The names of the frameworks result reuse can analyze. */
export const RESULT_CACHE_FRAMEWORKS: readonly string[] = Object.keys(FRAMEWORKS);

/** Whether `value` names a framework result reuse can analyze. */
export function isResultCacheFramework(value: unknown): value is ResultCacheFramework {
  return typeof value === 'string' && Object.hasOwn(FRAMEWORKS, value);
}

/** What the runner knows of `framework` before the analysis reads the project. */
export function frameworkTraits(framework: ResultCacheFramework): FrameworkTraits {
  return FRAMEWORKS[framework];
}

/** A file the module graph reads the imports of: a script, a stylesheet, or MDX. Any other file a route reaches may also be read at runtime by another. */
const PARSED_FILE = /\.(?:[cm]?[jt]sx?|css|scss|sass|less|mdx)$/u;

/** The text of a script Node runs: one with no `#!` line, or one that names Node. */
const NODE_SCRIPT = /^(?:#!.*\bnode\b|(?!#!))/u;

/** The lockfiles a package manager installs by. */
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];

/**
 * The files a package manager writes as it installs, which show what is
 * installed now: an install that did not follow the lockfile, or one of
 * another lockfile, changes one.
 */
const INSTALL_STATE = ['node_modules/.modules.yaml', 'node_modules/.pnpm/lock.yaml', 'node_modules/.package-lock.json', 'node_modules/.yarn-integrity', 'node_modules/.yarn-state.yml', '.yarn/install-state.gz', '.pnp.cjs'];

/** Files above the project root that change what the project installs. */
export const INSTALL_FILES = ['package.json', 'pnpm-workspace.yaml', ...LOCKFILES, ...INSTALL_STATE];

/** A project path of an install state file (`INSTALL_STATE`), which is an input though it is in `node_modules`. */
export const INSTALL_STATE_PATH = new RegExp(`(?:^|/)(?:${INSTALL_STATE.map((file) => file.replaceAll('.', '\\.')).join('|')})$`, 'u');

/** The lockfiles, manifests, and install state files in `directory`. */
function installFilesIn(directory: string): string[] {
  return INSTALL_FILES.map((name) => path.join(directory, name)).filter((file) => statSync(file, { throwIfNoEntry: false })?.isFile() === true);
}

/** The directories from `directory` up to `top`, both included, or to the file system's root. */
function directoriesUp(directory: string, top = path.parse(directory).root): string[] {
  const directories = [directory];

  for (let current = directory; current !== top && path.dirname(current) !== current; current = path.dirname(current)) {
    directories.push(path.dirname(current));
  }

  return directories;
}

/**
 * Reads the project at `root`, as `options` says, for result reuse, and
 * returns the inputs of a test: `testFile` (project-relative, one of
 * `testFiles`) with what it imports, the files that serve each path of
 * `requests` (URL pathnames the test requested) in its app, with what
 * they import, those apps' shared inputs, and the inputs of every test. A
 * path the framework serves itself adds nothing. Instead of the inputs it
 * says why there are none for a path its app does not serve, a test that
 * requests and fetches no path but the framework's own, a test file that
 * is gone, an app whose config did not load, and a project with no
 * lockfile or install state. Throws for a project whose declared app
 * root holds no app.
 *
 * Every test file of the config should be in `testFiles`: a test file left
 * out counts as a file no route or test imports.
 */
export async function analyzeDependencies(root: string, framework: ResultCacheFramework, testFiles: readonly string[], { configFile, apps: declared, top, snapshot }: AnalysisOptions): Promise<DependencyAnalysis> {
  // Package resolution answers with symlinks resolved, so a root reached
  // through a symlink (macOS `/tmp`, a linked checkout) is resolved too.
  // Otherwise a project file found through a package would look outside it.
  const projectRoot = realpathOfExisting(root);
  const nested = snapshot.nested.map((relative) => path.join(top, relative)).find((folder) => isStrictlyInside(projectRoot, folder));

  if (nested !== undefined) {
    throw new Error(`${path.relative(projectRoot, nested).split(path.sep).join('/')} is a Git repository of its own, so Git lists none of its files`);
  }

  // Every file of the repository the snapshot lists, with those Git tracks
  // that are gone, but TypeScript build info files, and the regular files and links of those in the project,
  // project-relative with `/` separators and absolute. A link to a folder
  // counts by where it leads as a file nothing imports: the graph follows
  // an import through it to the file there, and not the link.
  const repository = new Set<string>();
  const project: string[] = [];
  const projectFiles: string[] = [];

  // Git's paths are below the checkout with `/` separators: the project
  // holds those that start with its path, as `isStrictlyInside` finds, but
  // on Windows, where paths compare in any case.
  const relativeRoot = path.relative(top, projectRoot).split(path.sep).join('/');
  const projectPrefix = process.platform === 'win32' || relativeRoot === '..' || relativeRoot.startsWith('../') || path.isAbsolute(relativeRoot) ? undefined : relativeRoot === '' ? '' : `${relativeRoot}/`;

  for (const relative of [...snapshot.listed, ...snapshot.deleted].toSorted(compareCodePoints)) {
    const file = path.join(top, relative);

    if (relative.endsWith('.tsbuildinfo')) {
      continue;
    }

    repository.add(file);

    if (!snapshot.listed.has(relative) || !(projectPrefix === undefined ? isStrictlyInside(projectRoot, file) : relative.startsWith(projectPrefix))) {
      continue;
    }

    const stats = snapshot.clean.has(relative) ? undefined : statSync(file, { throwIfNoEntry: false });

    if (stats === undefined ? snapshot.clean.has(relative) : stats.isFile() || (stats.isDirectory() && lstatSync(file).isSymbolicLink())) {
      project.push(projectPrefix === undefined ? path.relative(projectRoot, file).split(path.sep).join('/') : relative.slice(projectPrefix.length));
      projectFiles.push(file);
    }
  }

  const [discover, { ModuleGraph: Graph }] = await Promise.all([FRAMEWORKS[framework].discover(), import('./graph.ts')]);
  const testEntries = new Set(testFiles.map((testFile) => path.join(projectRoot, testFile)));
  const { styleAtRules, contextCalls, globCalls, toolFiles } = FRAMEWORKS[framework];
  const realApps = declared.map((app) => ({ ...app, root: realpathOfExisting(app.root), scripts: app.scripts.map((named) => path.join(realpathOfExisting(path.dirname(named)), path.basename(named))) }));
  const configPath = configFile === undefined ? undefined : realpathOfExisting(configFile);
  const discovering = discover(projectRoot, project, { apps: realApps, top });

  // A command runs a script named without an extension as JavaScript, as
  // `node server` runs a file named `server`, but one whose `#!` line names
  // another program.
  const commands = new Set(realApps.flatMap((app) => app.scripts).filter((file) => path.extname(file) === '' && isStrictlyInside(top, file) && statSync(file, { throwIfNoEntry: false })?.isFile() === true && NODE_SCRIPT.test(readFileSync(file, 'latin1'))).map(realpathOfExisting));
  const found = await discovering;
  const graph = new Graph(projectRoot, { ...found, styleAtRules, contextCalls, globCalls }, repository, commands);
  const frameworkApps = found.apps(graph);

  const apps = frameworkApps.map((app) => ({
    app,
    entries: graph.closure(app.entries),
    sharedImports: graph.closure(app.shared),
  }));
  const testClosures = new Map(testFiles.map((testFile) => [testFile, graph.closure(path.join(projectRoot, testFile))]));
  const config = configPath === undefined ? { files: new Set<string>(), directories: new Set<string>(), unknown: false } : graph.closure(configPath);
  const owned = new Set([...config.files, ...apps.flatMap(({ entries, sharedImports }) => [...entries.files, ...sharedImports.files]), ...[...testClosures.values()].flatMap((closure) => [...closure.files])]);

  // A file a tool of the framework looks for by its name in an app's
  // directory, or in one above it up to the project's, is walked as the
  // tool's for every path of the app, even when a route imports it as
  // well: a tool such as PostCSS looks for its config from the app's
  // directory up, and loads it for every path all the same. One the app's
  // shared files reach is walked with them already. One in the project's
  // directory counts for every test as well.
  const candidates = projectFiles.filter((file) => !found.excluded(file) && !testEntries.has(file) && file !== configPath);
  const tools = new Map<string, string[]>();

  for (const file of candidates.filter((candidate) => toolFiles.test(path.basename(candidate)))) {
    tools.set(path.dirname(file), [...(tools.get(path.dirname(file)) ?? []), file]);
  }

  // The files of each app, or outside every app, walked for every path of
  // it, or for every test. A file a bundler alias of the app leads to is
  // walked for every path of the app as well, even when a route imports
  // it: a package the app installs, which the graph does not walk, may
  // import it by the alias on any path, as a plugin's runtime imports the
  // module the plugin names. So is a script of the checkout the app's
  // command runs, in the project or not, and whether Git lists it or not,
  // which serves or prepares every path. A path without an extension names
  // the file Node finds for it, as `node server` runs `server.js`, or the
  // file itself.
  const scripts = new Map(
    realApps.map((app) => [
      app.root,
      app.scripts.flatMap((file) => {
        const runs = path.extname(file) === '' && isStrictlyInside(top, file) ? graph.resolve(pathToFileURL(file).href, path.join(app.root, 'package.json')) : [file];

        return runs === 'unknown' ? [] : runs.filter((script) => (PARSED_FILE.test(script) || commands.has(script)) && isStrictlyInside(top, script) && statSync(script, { throwIfNoEntry: false })?.isFile() === true);
      }),
    ]),
  );
  const walked = new Map<FrameworkApp | undefined, string[]>([
    [undefined, tools.get(projectRoot) ?? []],
    ...apps.map(({ app, sharedImports }): [FrameworkApp, string[]] => [
      app,
      [
        ...directoriesUp(app.root, projectRoot)
          .flatMap((directory) => tools.get(directory) ?? [])
          .filter((file) => !sharedImports.files.has(file)),
        ...[...(found.aliases.get(app.root)?.values() ?? [])]
          .flat()
          .filter((target) => path.isAbsolute(target))
          .flatMap((target) => {
            const resolution = graph.resolve(target, path.join(app.root, 'package.json'));
            return resolution === 'unknown' ? [] : resolution.filter((file) => isStrictlyInside(projectRoot, file) && !sharedImports.files.has(file));
          }),
        ...(scripts.get(app.root) ?? []),
      ],
    ]),
  ]);
  const anyWalked = new Set([...walked.values()].flat());
  const byDepth = apps.toSorted((a, b) => b.app.root.length - a.app.root.length);

  // Any other file belongs to the deepest app it is in, or to every test,
  // and counts by its content alone when nothing imports it: what loads it
  // does so outside any import, as a test that runs it with `node` does,
  // and what it imports is not followed. A file that is no script or
  // stylesheet counts so even when something imports it, as a page may
  // read it with `fs` on any path.
  const unowned = new Map<FrameworkApp | undefined, string[]>([[undefined, []], ...apps.map(({ app }): [FrameworkApp, string[]] => [app, []])]);

  for (const file of candidates) {
    if (!PARSED_FILE.test(file) || (!owned.has(file) && !anyWalked.has(file))) {
      unowned.get(byDepth.find((candidate) => isStrictlyInside(candidate.app.root, file))?.app)?.push(file);
    }
  }

  // The install files count whole, even when a route imports one: they
  // change what every module of the app may load.
  const installs = directoriesUp(projectRoot).flatMap(installFilesIn);
  const scopeInputs = (app: FrameworkApp | undefined, shared: Closure): Closure => {
    const tool = graph.closure(walked.get(app) ?? []);
    return { files: new Set([...shared.files, ...tool.files, ...(app === undefined ? installs : installFilesIn(app.root)), ...(unowned.get(app) ?? [])]), directories: new Set([...shared.directories, ...tool.directories]), unknown: shared.unknown || tool.unknown, unlisted: shared.unlisted ?? tool.unlisted };
  };

  const appInputs = apps.map(({ app, entries: routes, sharedImports }): AppInputs => ({ app, routes, shared: scopeInputs(app, sharedImports) }));
  const global = scopeInputs(undefined, { files: new Set(), directories: new Set(), unknown: false });

  // With a module named only at runtime anywhere, a test may depend on any
  // file of the repository. An app serves no test file, so the app's
  // uncertainty leaves the test files out: editing one test does not rerun
  // every other. A module a test file imports stays in, as an app may load
  // it as well.
  const application = new Set([...repository].filter((file) => !found.excluded(file) && !testEntries.has(file)));

  const withTests = new Set([...application, ...testEntries]);
  const installed = installs.some((file) => LOCKFILES.includes(path.basename(file)) || INSTALL_STATE_PATH.test(file.split(path.sep).join('/')));

  // What serving `requests`, the paths a test requested of each app,
  // depends on. A path that may reach another app, such as through a
  // rewrite to another origin on this computer, may reach every route of
  // every app. Undefined when the app a test requested does not serve one
  // of its paths, or when only the framework serves them.
  const serve = (requests: readonly AppRequests[]): Served | undefined => {
    const scope = new Set<AppInputs>();
    const everyRoute = new Set<AppInputs>();
    const resolved: AppResolution[] = [];
    const outputs = new Set<string>();

    for (const { root: appRoot, paths } of requests) {
      const app = appInputs.find((candidate) => candidate.app.root === appRoot);

      for (const pathname of paths) {
        const resolution = app?.app.resolve(pathname);

        if (app === undefined || resolution === undefined) {
          return undefined;
        }

        for (const reached of resolution.everyApp ? appInputs : resolution.everyRoute ? [app] : []) {
          scope.add(reached);
          everyRoute.add(reached);
        }

        if (!resolution.framework || resolution.files.length > 0 || (resolution.outputs?.length ?? 0) > 0) {
          scope.add(app);
        }

        resolved.push(resolution);
      }
    }

    // A path that may reach any route of an app may be served by any of the
    // app's route outputs, and a file every route of an app reaches is in
    // that app's routes already.
    for (const output of [...resolved.flatMap((resolution) => resolution.outputs ?? []), ...[...everyRoute].flatMap(({ app }) => app.routeOutputs)]) {
      outputs.add(output);
    }

    const files = new Set(resolved.flatMap((resolution) => resolution.files).filter((file) => ![...everyRoute].some(({ routes }) => routes.files.has(file))));
    const unread = [...resolved.map((resolution) => resolution.unread), ...[...everyRoute].map(({ app }) => app.routeUnread)].find((reason) => reason !== undefined);

    return scope.size === 0 ? undefined : { scope, everyRoute, closures: [...files].map((file) => graph.closure(file)), outputs, unread };
  };

  // Many tests request the same paths: each set of paths is served once.
  const served = new Map<string, Served | null>();

  // The files the graph read to decide imports, as one set while no later
  // test adds to them, so tests share it.
  let decisive: ReadonlySet<string> = new Set();

  const inputs = (testFile: string, requests: readonly AppRequests[]): DependencyInputs | string => {
    const test = testClosures.get(testFile);

    // A test file the analysis did not read has no inputs.
    if (test === undefined) {
      return 'its test file is gone';
    }

    // What a package holds counts by the lockfile or what the package
    // manager installed, so without either it is not known.
    if (!installed) {
      return 'the project has no lockfile or install state';
    }

    const sorted = requests.map(({ root: app, paths }) => ({ root: realpathOfExisting(app), paths: [...new Set(paths)].toSorted() })).toSorted((a, b) => compareCodePoints(a.root, b.root));
    const serving = memo(served, JSON.stringify(sorted), () => serve(sorted) ?? null);

    if (serving === null) {
      return 'its app does not serve one of its paths';
    }

    if (serving.unread !== undefined) {
      return serving.unread;
    }

    const scope = [...serving.scope];
    const unread = scope.find(({ app }) => app.configProblem !== undefined);

    if (unread !== undefined) {
      return `the config of the app in ${path.relative(projectRoot, unread.app.root) || '.'} ${unread.app.configProblem}`;
    }

    const everyRoute = [...serving.everyRoute];
    const closures = [test, ...serving.closures, ...everyRoute.map(({ routes }) => routes), ...scope.map(({ shared }) => shared), global, config];
    const unlisted = closures.find((closure) => closure.unlisted !== undefined)?.unlisted;

    if (unlisted !== undefined) {
      return `${path.relative(projectRoot, unlisted)}, which Git does not list, loads a module named only at runtime`;
    }

    const uncertain = closures.some((closure) => closure.unknown) || scope.some(({ app }) => app.unknownImports);
    const fallback = test.unknown || config.unknown || scope.some(({ app }) => app.readsAnyFile) ? withTests : uncertain ? application : new Set<string>();

    if (graph.decisiveFiles().size !== decisive.size) {
      decisive = new Set(graph.decisiveFiles());
    }

    // A file beside the test in an app the test requested nothing of, such
    // as data the test reads, counts as well: it belongs to that app.
    const holding = appInputs.filter(({ app }) => isStrictlyInside(app.root, path.join(projectRoot, testFile)));
    const shared = [...new Set([...everyRoute.map(({ routes }) => routes.files), ...[...scope, ...holding].map((app) => app.shared.files), global.files, config.files, fallback, decisive])].filter((files) => files.size > 0);
    const files = new Set([test, ...serving.closures].flatMap((closure) => [...closure.files]).filter((file) => !shared.some((set) => set.has(file))));

    return {
      shared,
      files: [...files].toSorted(),
      outputs: [...new Set([...serving.outputs, ...scope.flatMap(({ app }) => app.outputs)])].toSorted(),
      directories: [...new Set(closures.flatMap((closure) => [...closure.directories]))].toSorted(),
    };
  };

  return { inputs };
}
