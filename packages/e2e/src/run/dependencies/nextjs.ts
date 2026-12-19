/**
 * The Next.js apps in a project and which of their files serve a URL path.
 * An app is the directory a target's `app.root` names, with an App Router
 * or Pages Router directory (`app/`, `pages/`, or either under `src/`). A
 * monorepo can hold several.
 *
 * Both modes find the routes in the app's files and match a path against
 * each route's pattern. `nextjs` reads the routing (basePath, rewrites,
 * middleware matchers) from the config as `next dev` loads it, and
 * `nextjs-build` from the production build in `.next`, with the files each
 * page's server output reads at runtime by the build's trace.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { isStrictlyInside } from '@e2e-dev/core/lib/internal/paths';
import type { AppResolution, DeclaredApp, Framework, FrameworkApp } from './index.ts';
import type { ModuleGraph } from './graph.ts';
import { DIST_DIR, readNextBuild, type BuildPage, type NextBuild } from './nextjs-build.ts';
import { DEFAULT_PAGE_EXTENSIONS, readConfig, type Config, type Rewrite } from './nextjs-config.ts';
import { middlewareMatcher, middlewareMayRewrite } from './nextjs-middleware.ts';
import { MIDDLEWARE_NAMES, SHARED_MODULES } from './nextjs-names.ts';
import { LOOPBACK_HOST } from '../runtime-reads.ts';

/** A URL pattern, one item per path segment (`blog`, `[slug]`, `[...rest]`), and the files that serve it, absolute. */
type Route = {
  readonly pattern: readonly string[];
  readonly files: readonly string[];
  /** The file that names it, project-relative: a page, route handler, metadata file, or Pages Router page. */
  readonly file: string;
  /** The build's name for it, such as `blog/[slug]/page`, or `/blog/[slug]` for the Pages Router; none for one the build names otherwise, such as a metadata file or a page in a slot. */
  readonly entry?: string;
};

/** An App Router file that renders pages: a page, or a layout or another file Next.js renders around one. */
type AppModule = {
  readonly file: string;
  /** Its directory's segments below the app directory, route groups and slots included. */
  readonly segments: readonly string[];
  readonly page: boolean;
};

/** An app found by its directories, before its routing is read. */
type AppLayout = {
  /** Project-relative, `.` for the project root. */
  readonly root: string;
  /** The next.config file Next.js loads, project-relative, if any. */
  readonly configs: readonly string[];
  /** Where in the checkout Next.js looks for a config, absolute, from the root up to the one it finds: one may appear there. */
  readonly configPaths: readonly string[];
  /** The directory that holds the router directories, project-relative, where the middleware is. */
  readonly routerRoot: string;
  readonly appDirectory: string | undefined;
  readonly pagesDirectory: string | undefined;
};

/** The routes of an app as its files name them, which both modes read. Paths are project-relative. */
type AppRoutes = {
  readonly routes: readonly Route[];
  /** Every file a route serves from, absolute. */
  readonly entries: readonly string[];
  /** The modules that run for every request, and the intercepting routes a client navigation may render on any path. */
  readonly shared: readonly string[];
  /** The files a path no route serves renders. */
  readonly notFound: readonly string[];
  readonly middleware: string | undefined;
  /** Whether the app has an instrumentation hook beside its router directories. */
  readonly instrumentation: boolean;
  /** The files of the public directory, relative to it. */
  readonly publicFiles: ReadonlySet<string>;
};

/** What the analysis takes of the config of an app routed by its build, which holds the rest. */
const BUILT: Config = { problem: undefined, basePath: undefined, i18n: false, fileSystemRoutes: true, pageExtensions: undefined, rewrites: [], middleware: new Map(), unreadable: false, aliases: new Map(), modules: [] };

/** The config files Next.js looks for in a directory, in its order. */
const CONFIG_NAMES = ['next.config.js', 'next.config.mjs', 'next.config.ts', 'next.config.mts'];

/** App Router files a page in their segment or below renders with, by name without extension. */
const SEGMENT_FILES = new Set([
  'layout',
  'template',
  'loading',
  'error',
  'not-found',
  'forbidden',
  'unauthorized',
  'default',
  'global-error',
  'global-not-found',
  'icon',
  'apple-icon',
  'favicon',
  'opengraph-image',
  'twitter-image',
  'manifest',
]);

/** App Router metadata files, which Next.js serves at their own URL as well. */
const METADATA_FILES = new Set(['icon', 'apple-icon', 'favicon', 'opengraph-image', 'twitter-image', 'manifest', 'robots', 'sitemap']);

/** An image metadata file of several in a segment (`icon1`), which counts as the one without its number. */
const NUMBERED_METADATA = /^(icon|apple-icon|opengraph-image|twitter-image)\d+$/u;

/**
 * A route segment of a metadata file (`meta:icon`), which serves `icon`,
 * `icon.png`, a generated `icon-abc123`, and the segments below one, as
 * `generateSitemaps` and `generateImageMetadata` serve (`sitemap/0.xml`).
 */
const METADATA_SEGMENT = 'meta:';

/** Pages Router error pages, which any page may render in its place. */
const ERROR_PAGES = new Set(['404', '500']);

/** The env files Next.js may load in an app's root, in any phase, which Git usually ignores: one made later changes what the app reads. */
const ENV_FILES = ['', '.local', '.development', '.development.local', '.production', '.production.local', '.test', '.test.local'].map((suffix) => `.env${suffix}`);

/** The files a middleware file may be, by name, before its page extensions are known. */
const MIDDLEWARE_FILE = new RegExp(`^(?:${MIDDLEWARE_NAMES.join('|')})\\.[^/]+$`, 'u');

/** The modules a config that reads any file imports. */
const FS_MODULE = /^(?:node:)?fs(?:\/promises)?$/u;

/** A destination path that names its page as written: no parameter, pattern, or query. */
const LITERAL_DESTINATION = /^\/[^:()*+?#{}]*$/u;

/** The suffixes of an App Router RSC request (`/blog.rsc`, `/blog.segments/_tree.segment.rsc`) on its page path. */
const RSC_SUFFIX = /(?:\.segments\/.+\.segment\.rsc|\.rsc)$/u;

/**
 * A Next.js data request for a page (`/_next/data/<build id>/blog/post.json`),
 * with what is in front of it. Any other `/_next/` path, and a dev endpoint
 * (`/__nextjs_original-stack-frame`), is Next.js's own: it resolves to no
 * files, since it serves the pages the test visited.
 */
const DATA_REQUEST = /^(.*?)\/_next\/data\/[^/]+\/(.+)\.json$/u;

/** An intercepting route, such as `(.)photo` or `(..)(..)photo`, which renders in place of another route on a client navigation. */
function isInterceptor(segment: string): boolean {
  return segment.startsWith('(.');
}

/** Whether `prefix` is `segments` or a parent of it. */
function isPrefix(prefix: readonly string[], segments: readonly string[]): boolean {
  return prefix.length <= segments.length && prefix.every((segment, index) => segment === segments[index]);
}

/** Whether the module renders with the page in `segments`: a file of its segment or a parent one, or any file of a slot of those. */
function rendersWith(module: AppModule, segments: readonly string[]): boolean {
  const slot = module.segments.findIndex((segment) => segment.startsWith('@'));

  if (slot === -1) {
    return !module.page && isPrefix(module.segments, segments);
  }

  return isPrefix(module.segments.slice(0, slot), segments);
}

/** `part` decoded, or as it is when it is not valid percent-encoding. */
function decodeSegment(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** The URL segments of App Router `segments`, without route groups, such as `(marketing)`, and slots, decoded as Next.js serves `%5Fname` at `_name`. */
function urlSegments(segments: readonly string[]): string[] {
  return segments.filter((segment) => !(segment.startsWith('(') && segment.endsWith(')')) && !segment.startsWith('@')).map(decodeSegment);
}

/** The decoded segments of `pathname`. */
function pathParts(pathname: string): string[] {
  return pathname.split('/').filter((part) => part !== '').map(decodeSegment);
}

/** Whether the route `pattern` serves a path whose decoded segments are `parts`. */
function routeMatches(pattern: readonly string[], parts: readonly string[]): boolean {
  for (const [index, segment] of pattern.entries()) {
    const part = parts[index];

    if (segment.startsWith('[[...')) {
      return true;
    }

    if (part === undefined) {
      return false;
    }

    if (segment.startsWith('[...')) {
      return true;
    }

    if (segment.startsWith(METADATA_SEGMENT)) {
      const name = segment.slice(METADATA_SEGMENT.length);
      return part === name || part.startsWith(`${name}.`) || part.startsWith(`${name}-`);
    }

    if (!segment.startsWith('[') && segment !== part) {
      return false;
    }
  }

  return parts.length === pattern.length;
}

/**
 * The routes of the app in `layout`, from `files`, the project's files,
 * by its page extensions. Next.js looks for its middleware beside the
 * router directories, in `src/` when they are there, and for the modules
 * that run for every request there or in the app's root, as `@next/mdx`
 * tries both, and skips type declarations as pages when `ts` is a page
 * extension. Throws for a module in a router directory Git ignores, such
 * as a generated page, or a link there to a folder, or for a
 * middleware or a module that runs for every request Git ignores beside
 * them: the routes come from Git's list of files, so they would leave it
 * out.
 */
function readRoutes(projectRoot: string, files: readonly string[], { root, routerRoot, appDirectory, pagesDirectory }: AppLayout, pageExtensions: readonly string[]): AppRoutes {
  const absolute = (relative: string): string => path.join(projectRoot, relative);
  const extensions = pageExtensions.toSorted((a, b) => b.length - a.length);
  const moduleName = (file: string): string | undefined => {
    const base = path.posix.basename(file);
    const extension = extensions.find((candidate) => base.endsWith(`.${candidate}`));
    return extension === undefined || (base.endsWith('.d.ts') && extensions.includes('ts')) ? undefined : base.slice(0, -extension.length - 1);
  };

  const listed = new Set(files);
  const walks = [
    ...[appDirectory, pagesDirectory].flatMap((directory) => (directory === undefined ? [] : [{ directory, recursive: true, counts: (): boolean => true }])),
    { directory: routerRoot, recursive: false, counts: (name: string): boolean => MIDDLEWARE_NAMES.includes(name) || SHARED_MODULES.includes(name) },
    { directory: root, recursive: false, counts: (name: string): boolean => SHARED_MODULES.includes(name) },
  ];

  for (const { directory, recursive, counts } of walks) {
    for (const entry of readdirSync(absolute(directory), { recursive, withFileTypes: true })) {
      const file = path.relative(projectRoot, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
      const name = moduleName(file);

      // Git lists no file in a folder a link leads to.
      if (recursive && entry.isSymbolicLink() && statSync(absolute(file), { throwIfNoEntry: false })?.isDirectory() === true) {
        throw new Error(`${file} is a link to a folder, so the routes it may add are not known`);
      }

      if ((entry.isFile() || entry.isSymbolicLink()) && name !== undefined && counts(name) && !listed.has(file)) {
        throw new Error(`Git ignores ${file}, so the routes it may add are not known`);
      }
    }
  }

  const shared = files.filter((file) => (path.posix.dirname(file) === routerRoot || path.posix.dirname(file) === root) && SHARED_MODULES.includes(moduleName(file) ?? ''));
  const routes: Route[] = [];
  const entries: string[] = [];
  const notFound: string[] = [];

  if (appDirectory !== undefined) {
    const modules: AppModule[] = [];

    for (const file of files) {
      if (!file.startsWith(`${appDirectory}/`)) {
        continue;
      }

      const segments = path.posix.dirname(path.posix.relative(appDirectory, file)).split('/').filter((segment) => segment !== '.');
      const name = moduleName(file);
      const metadata = path.posix.parse(file).name;

      if (segments.some((segment) => segment.startsWith('_'))) {
        continue;
      }

      if (segments.some(isInterceptor)) {
        shared.push(file);
        continue;
      }

      if (name === 'route') {
        routes.push({ pattern: urlSegments(segments), files: [absolute(file)], file, entry: [...segments, name].join('/') });
      } else if (name === 'page') {
        modules.push({ file, segments, page: true });
      } else if (SEGMENT_FILES.has((name ?? metadata).replace(NUMBERED_METADATA, '$1'))) {
        modules.push({ file, segments, page: false });
      }

      if (METADATA_FILES.has(metadata.replace(NUMBERED_METADATA, '$1'))) {
        routes.push({ pattern: [...urlSegments(segments), `${METADATA_SEGMENT}${metadata}`], files: [absolute(file)], file });
      }
    }

    // A page renders with no other page but one in a slot, so each page is
    // checked against those alone: an app has far more pages than layouts.
    const shells = modules.filter((module) => !module.page || module.segments.some((segment) => segment.startsWith('@')));

    for (const page of modules.filter((module) => module.page)) {
      const rendered = [page, ...shells.filter((module) => module !== page && rendersWith(module, page.segments))].map((module) => absolute(module.file));
      const slot = page.segments.some((segment) => segment.startsWith('@'));

      routes.push({ pattern: urlSegments(page.segments), files: rendered, file: page.file, ...(slot ? {} : { entry: [...page.segments, 'page'].join('/') }) });
    }

    // A path no page serves may render each not-found module, at any
    // depth, and each module at the root of the URL space, as in a route
    // group, which may hold a root layout, with every module each of those
    // renders with, such as the layouts of its route group.
    const boundaries = modules.filter((module) => !module.page && (urlSegments(module.segments).length === 0 || moduleName(module.file) === 'not-found'));

    notFound.push(...modules.filter((module) => !module.page && boundaries.some((boundary) => rendersWith(module, boundary.segments))).map((module) => module.file));
    entries.push(...modules.map((module) => module.file));
  }

  if (pagesDirectory !== undefined) {
    const common: string[] = [];
    const pages: { readonly file: string; readonly pattern: readonly string[] }[] = [];

    for (const file of files) {
      const name = file.startsWith(`${pagesDirectory}/`) ? moduleName(file) : undefined;

      if (name === undefined) {
        continue;
      }

      const relative = path.posix.join(path.posix.dirname(path.posix.relative(pagesDirectory, file)), name).replace(/^\.\//u, '');
      const pattern = relative.split('/');

      if (!relative.includes('/') && (relative.startsWith('_') || ERROR_PAGES.has(relative))) {
        common.push(file);
      } else {
        pages.push({ file, pattern: pattern.at(-1) === 'index' ? pattern.slice(0, -1) : pattern });
      }
    }

    for (const page of pages) {
      const api = page.pattern[0] === 'api';
      routes.push({ pattern: page.pattern, files: [page.file, ...(api ? [] : common)].map(absolute), file: page.file, entry: `/${page.pattern.join('/')}` });
    }

    notFound.push(...common);
    entries.push(...common);
  }

  const beside = files.filter((file) => path.posix.dirname(file) === routerRoot);
  const publicDirectory = `${path.posix.join(root, 'public')}/`;

  return {
    routes,
    entries: [...new Set([...routes.flatMap((route) => route.files), ...entries.map(absolute)])],
    shared,
    notFound,
    middleware: MIDDLEWARE_NAMES.map((name) => beside.find((file) => moduleName(file) === name)).find((file) => file !== undefined),
    instrumentation: beside.some((file) => moduleName(file) === 'instrumentation'),
    publicFiles: new Set(files.filter((file) => file.startsWith(publicDirectory)).map((file) => file.slice(publicDirectory.length))),
  };
}

/**
 * The app in `layout` with its routing: from `config`, or from `build`, its
 * production build, when there is one. Throws when the build and the
 * sources disagree on the pages, the middleware, or the instrumentation
 * hook, as after a page is
 * added, moved, or deleted without a new build.
 */
function readApp(projectRoot: string, files: readonly string[], layout: AppLayout, config: Config, graph: ModuleGraph, build: NextBuild | undefined): FrameworkApp {
  const absolute = (relative: string): string => path.join(projectRoot, relative);
  const appRoot = absolute(layout.root);
  const app = readRoutes(projectRoot, files, layout, build?.pageExtensions ?? config.pageExtensions ?? DEFAULT_PAGE_EXTENSIONS);
  const middleware = app.middleware === undefined ? undefined : absolute(app.middleware);
  const stale = (problem: string): Error => new Error(`the production build of the Next.js app in ${layout.root} is out of date: ${problem}. Run \`next build\` for the app before the tests`);

  if (build !== undefined && (build.middleware !== undefined) !== (middleware !== undefined)) {
    throw stale(middleware === undefined ? 'the build has middleware, and the app has no middleware or proxy file' : `the build has no middleware, and the app has ${app.middleware}`);
  }

  if (build !== undefined && build.instrumentation !== app.instrumentation) {
    throw stale(app.instrumentation ? 'the build has no instrumentation hook, and the app has an instrumentation file' : 'the build has an instrumentation hook, and the app has no instrumentation file');
  }

  // The basePath is undefined when not known, which serves any path from
  // any page, as does Pages Router i18n. The middleware runs for every
  // path without matchers.
  const basePath = build === undefined ? config.basePath : build.basePath;
  const anyRoute = build === undefined ? config.i18n : build.i18n;
  const rewrites = build === undefined ? config.rewrites : build.rewrites;
  const matchers = build === undefined ? (middleware === undefined ? undefined : config.middleware.get(middleware)) : build.middleware;

  // The build's pages by the route they serve. A page no route names, such
  // as `_app` or an intercepting route, may render on any path, and the
  // not-found page on any path no route serves.
  const pagesOf = new Map<Route, BuildPage[]>();
  const anyPath: BuildPage[] = [];
  const notFoundPages: BuildPage[] = [];
  const byEntry = new Map(app.routes.flatMap((route) => (route.entry === undefined ? [] : [[route.entry, route] as const])));
  const byFile = new Map(app.routes.map((route) => [route.file, route]));

  for (const page of build?.pages ?? []) {
    let route = byEntry.get(page.entry);

    // The build names a metadata route by its source file in its directory,
    // generated or static, as `blog/opengraph-image-1a2b3c/route` or
    // `robots.txt/route`.
    if (route === undefined && page.router === 'app') {
      const segments = page.entry.split('/').slice(0, -1).filter((segment) => segment !== '[__metadata_id__]');
      const name = path.posix.parse(segments.pop() ?? '').name;
      const directory = path.posix.join(layout.appDirectory ?? '', ...segments);
      const inDirectory = files.filter((file) => path.posix.dirname(file) === directory);

      route = byFile.get(inDirectory.find((file) => path.posix.parse(file).name === name) ?? inDirectory.find((file) => path.posix.parse(file).name === name.replace(/-\w+$/u, '')) ?? '');
    }

    if (page.entry === '_not-found/page' || page.entry === '/404') {
      notFoundPages.push(page);
    } else if (route !== undefined) {
      pagesOf.set(route, [...(pagesOf.get(route) ?? []), page]);
    } else if (page.builtin || page.entry.split('/').some(isInterceptor)) {
      anyPath.push(page);
    } else {
      throw stale(`the build has ${page.entry}, and the app has no file for it`);
    }
  }

  for (const route of build === undefined ? [] : byEntry.values()) {
    if (!pagesOf.has(route)) {
      throw stale(`${route.file} is not in the build`);
    }
  }

  const middlewareRewrites = middleware !== undefined && middlewareMayRewrite(graph, middleware);
  const publicDirectory = `${path.posix.join(layout.root, 'public')}/`;

  const resolve = (requested: string): AppResolution | undefined => {
    // A config that did not load serves any path from any page.
    if (basePath === undefined) {
      return { files: [], everyRoute: true, everyApp: false, framework: false };
    }

    if (requested !== basePath && !requested.startsWith(`${basePath}/`)) {
      return undefined;
    }

    const served = new Set<string>();
    const outputs = new Set<string>();
    let everyRoute = anyRoute;
    let everyApp = false;
    let mayMiss = false;
    let unread: string | undefined;

    const render = (sources: readonly string[], pages: readonly BuildPage[]): void => {
      for (const file of [...sources, ...pages.flatMap((page) => page.traced)]) {
        served.add(file);
      }

      for (const file of pages.flatMap((page) => page.outputs)) {
        outputs.add(file);
      }

      unread ??= pages.find((page) => page.unread !== undefined)?.unread;
    };

    // The middleware runs for a request as it came, or decoded, by matchers
    // Next.js compiled with the basePath and the paths of a page's data and
    // RSC payload. Whatever it imports counts on a path it runs for.
    if (middleware !== undefined && (matchers === undefined || matchers.some((matcher) => matcher.test(requested) || matcher.test(decodeSegment(requested))))) {
      served.add(middleware);
      everyRoute ||= middlewareRewrites;
    }

    // A data request asks for its page path in its own, an App Router RSC
    // request with a suffix, and one for the root page for `/index.rsc`. A
    // data request names the root page `index`, and puts `/index` in front
    // of a path that starts with it: one under `/index/` asks for the path
    // without it, or, for a dynamic route, as written.
    const data = DATA_REQUEST.exec(requested);
    const named = `/${data?.[2] ?? ''}`;
    const dataPaths = named === '/index' ? ['/'] : named.startsWith('/index/') ? [named.slice('/index'.length), named] : [named];
    const pending = (data === null ? [requested] : dataPaths.map((name) => `${data[1] ?? ''}${name}`)).flatMap((page) => {
      const transport = page.replace(RSC_SUFFIX, '');
      const start = transport.slice(basePath.length) || '/';
      const [first] = pathParts(start);

      return first === '_next' || first?.startsWith('__nextjs_') === true ? [] : [start === '/index' && transport !== page ? '/' : start];
    });
    const framework = pending.length === 0;

    // A rewrite may not apply, so the path it rewrites is served by its own
    // routes as well as by those of its destination. A path no route or
    // public file serves may render the not-found page.
    for (const pathname of pending) {
      const parts = pathParts(pathname);
      const routed = app.routes.filter(({ pattern }) => routeMatches(pattern, parts));
      const publicFile = app.publicFiles.has(parts.join('/'));

      for (const route of routed) {
        render(route.files, pagesOf.get(route) ?? []);
      }

      for (const file of [...[pathname, `/${parts.join('/')}`].flatMap((name) => build?.prerendered.get(name) ?? []), ...(build?.fallbacks ?? []).filter(({ regex }) => regex.test(pathname)).flatMap((fallback) => fallback.files)]) {
        outputs.add(file);
      }

      if (publicFile) {
        served.add(absolute(`${publicDirectory}${parts.join('/')}`));
      }

      mayMiss ||= routed.length === 0 && !publicFile;

      const withBasePath: string = `${basePath}${pathname === '/' && basePath !== '' ? '' : pathname}`;
      const matching: readonly Rewrite[] = rewrites.filter(({ regex }) => regex.test(withBasePath));

      for (const { destination } of matching) {
        // A rewrite to another origin on this computer, or to a host a
        // parameter names, may reach any app. One to another host serves no
        // page of this one.
        if (!destination.startsWith('/')) {
          const url = URL.parse(destination);
          everyApp ||= url === null || LOOPBACK_HOST.test(url.hostname);
        } else if (!LITERAL_DESTINATION.test(destination)) {
          everyRoute = true;
        } else if (destination === basePath || destination.startsWith(`${basePath}/`)) {
          // A destination under `/_next/` is one of Next.js's own assets, as an `assetPrefix` rewrites to.
          const next = destination.slice(basePath.length) || '/';

          if (!next.startsWith('/_next/') && !pending.includes(next)) {
            pending.push(next);
          }
        } else {
          everyApp = true;
        }
      }
    }

    if (mayMiss) {
      render(app.notFound.map(absolute), notFoundPages);

      for (const file of ['/_not-found', '/404'].flatMap((name) => build?.prerendered.get(name) ?? [])) {
        outputs.add(file);
      }
    }

    return { files: [...served], outputs: [...outputs], everyRoute, everyApp, framework, ...(unread === undefined ? {} : { unread }) };
  };

  const pages = build?.pages ?? [];
  const routeUnread = pages.find((page) => page.unread !== undefined)?.unread;

  return {
    root: appRoot,
    entries: [...app.entries, ...[...pagesOf.values(), notFoundPages].flat().flatMap((page) => page.traced), ...(middleware === undefined ? [] : [middleware])],
    shared: [...[...layout.configs, ...app.shared].map(absolute), ...config.modules, ...layout.configPaths, ...anyPath.flatMap((page) => page.traced), ...ENV_FILES.map((name) => path.join(appRoot, name))],
    configProblem: config.problem,
    unknownImports: config.unreadable,
    // The app may read any file as it starts when its config, or what the config imports, imports `fs`.
    readsAnyFile: layout.configs.some((configFile) => [...graph.closure(absolute(configFile)).files].some((file) => graph.externalImports(file).some((specifier) => FS_MODULE.test(specifier)))),
    outputs: [...(build?.outputs ?? []), ...anyPath.flatMap((page) => page.outputs)],
    routeOutputs: [...new Set([...pages.flatMap((page) => page.outputs), ...[...(build?.prerendered.values() ?? [])].flat(), ...(build?.fallbacks ?? []).flatMap((fallback) => fallback.files)])],
    ...(routeUnread === undefined ? {} : { routeUnread }),
    resolve,
  };
}

/**
 * The Next.js apps at the roots `options` declares in the project at
 * `projectRoot`, from `files`, its project-relative files, routed by the
 * config as `next dev` loads it, in the checkout `top`; throws for a root
 * that holds no app or pages directory, or a next.config file Git ignores
 * or outside the project. Like Next.js, it takes the config of the nearest
 * directory up from the root that has one, and the first router directory
 * there is, `app` before `src/app`.
 *
 * A path resolves to every page whose pattern fits it, not only the one
 * Next.js picks first, so a page added beside the matched one changes the
 * digest. It also resolves to each page a rewrite to a literal path may
 * serve it from, and to the middleware where its matcher runs it. A
 * rewrite to a destination with parameters, Pages Router i18n, or
 * middleware that may rewrite, serves it from any page, and a rewrite to
 * another origin on this computer from any page of any app. A path no page
 * serves resolves to the app's not-found page. A page renders with the
 * files of its segment and parent segments, route groups included, and
 * with every file of a parallel route slot of those. Config,
 * instrumentation, env files and intercepting routes are shared by every
 * path of the app: a client navigation may render an intercepting route.
 * Route handlers, API routes and metadata files are matched by their path.
 *
 * With `build`, each app is routed by its production build in `.next`
 * instead, with the basePath, rewrites, middleware matchers and page
 * extensions it resolved from the config. A page's files are those found
 * from source, with the project files its server output reads at runtime
 * by the build's trace. Throws for an app without a production build this
 * can read.
 */
export async function discoverNextjs(build: boolean, projectRoot: string, files: readonly string[], options: { readonly apps: readonly DeclaredApp[]; readonly top: string }): Promise<Framework> {
  const environments = new Map(options.apps.map((app) => [app.root, app.env]));
  const layouts = [...environments.keys()].map((absolute): AppLayout => {
    const root = path.relative(projectRoot, absolute).split(path.sep).join('/') || '.';
    const inRoot = (relative: string): string => path.posix.join(root, relative);
    const directory = (candidates: readonly string[]): string | undefined => candidates.find((candidate) => statSync(path.join(projectRoot, candidate), { throwIfNoEntry: false })?.isDirectory() === true);
    const appDirectory = directory([inRoot('app'), inRoot('src/app')]);
    const pagesDirectory = directory([inRoot('pages'), inRoot('src/pages')]);

    if (appDirectory === undefined && pagesDirectory === undefined) {
      throw new Error(`the app root ${root} has no app, src/app, pages, or src/pages directory`);
    }

    // Next.js takes the first config there is in the root, or else in a
    // directory above it, up to the file system's root.
    const configPaths: string[] = [];
    let config: string | undefined;

    for (let current = absolute; config === undefined; current = path.dirname(current)) {
      const candidates = CONFIG_NAMES.map((name) => path.join(current, name));

      configPaths.push(...candidates.filter((file) => isStrictlyInside(options.top, file)));
      config = candidates.find((file) => statSync(file, { throwIfNoEntry: false })?.isFile() === true);

      if (path.dirname(current) === current) {
        break;
      }
    }

    const routerRoot = path.posix.dirname(appDirectory ?? pagesDirectory ?? path.posix.join(root, 'app'));

    if (config === undefined) {
      return { root, configs: [], configPaths, routerRoot, appDirectory, pagesDirectory };
    }

    const relative = path.relative(projectRoot, config).split(path.sep).join('/');

    if (!isStrictlyInside(projectRoot, config)) {
      throw new Error(`Next.js loads ${relative}, outside the project, as the config of the app root ${root}`);
    }

    if (!files.includes(relative)) {
      throw new Error(`Git ignores ${relative}, so the config of the app is not known`);
    }

    return { root, configs: [relative], configPaths, routerRoot, appDirectory, pagesDirectory };
  });

  // Each app's config is loaded as its dev server loads it, with the app's
  // own Next.js. The matcher of a middleware file Next.js compiles with the
  // config, so each file that may be one is read now, before the config
  // gives the page extensions that pick it. A build holds what it resolved
  // from the config, and its output what an alias or a plugin of the
  // bundler led an import to: its config is not loaded, and an import only
  // an alias leads somewhere is not known.
  const apps = await Promise.all(
    layouts.map(async (layout) => {
      const root = path.join(projectRoot, layout.root);

      if (build) {
        return { layout, root, config: BUILT };
      }

      const matchers = new Map(
        files
          .filter((file) => path.posix.dirname(file) === layout.routerRoot && MIDDLEWARE_FILE.test(path.posix.basename(file)))
          .map((file) => path.join(projectRoot, file))
          .flatMap((file) => {
            const matcher = middlewareMatcher(file, readFileSync(file, 'utf8'));
            return matcher === undefined ? [] : [[file, matcher] as const];
          }),
      );
      const config = await readConfig(root, layout.configs.map((file) => path.join(projectRoot, file)), environments.get(root), matchers);

      if (!config.fileSystemRoutes) {
        throw new Error(`the Next.js app in ${layout.root} turns off \`useFileSystemPublicRoutes\`, so a custom server routes its requests, which result reuse with \`nextjs\` does not read`);
      }

      return { layout, root, config };
    }),
  );
  const generated = new Set(layouts.map((layout) => path.join(projectRoot, layout.root, 'next-env.d.ts')));
  const projectFiles = new Set(files.map((file) => path.join(projectRoot, file)));

  return {
    appRoots: layouts.map((layout) => path.join(projectRoot, layout.root)),
    aliases: new Map(apps.map(({ root, config }) => [root, config.aliases])),
    excluded: (file) => file.split(path.sep).includes(DIST_DIR) || generated.has(file),
    apps: (graph) => apps.map(({ layout, root, config }) => readApp(projectRoot, files, layout, config, graph, build ? readNextBuild(projectRoot, root, projectFiles) : undefined)),
  };
}
