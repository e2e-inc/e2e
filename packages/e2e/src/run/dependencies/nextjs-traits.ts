/**
 * What the runner knows of Next.js before the analysis reads the project,
 * and the modes result reuse reads a Next.js project in. It is apart from
 * `nextjs.ts`, which a run loads only when it analyzes.
 */

import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import type { DiscoverFramework, FrameworkTraits } from './index.ts';
import { MIDDLEWARE_NAMES, SHARED_MODULES } from './nextjs-names.ts';

/** The build directory Next.js writes without `distDir`, the only one result reuse reads. */
const DIST_DIR = '.next';

/** The manifests, by build path, that list the assets in the build id's directory, as `static/<id>/`. */
const BUILD_MANIFESTS = new Set(['build-manifest.json', 'server/middleware-build-manifest.js']);

/** The directories of an app, relative to its root, Next.js serves routes from. */
const ROUTE_DIRECTORIES = ['app', 'src/app', 'pages', 'src/pages'];

/** The modules beside the router directories that run for a request, by name: the middleware, and those every request runs. */
const BESIDE_ROUTERS = [...MIDDLEWARE_NAMES, ...SHARED_MODULES];

/** The traits both Next.js modes share. */
const NEXTJS_TRAITS: Omit<FrameworkTraits, 'serverProblem'> = {
  backgroundRequests: /^\/_next\/(?:webpack-hmr|hmr)$|^\/_next\/static\/.+\.hot-update\.(?:js|json)$/u,
  // Tailwind CSS loads the file each of these names. Its `@source` names
  // files to scan for class names, often by glob, which no reference
  // resolves, so it adds none.
  styleAtRules: ['config', 'plugin', 'reference'],
  // webpack and Turbopack load a directory's files with `require.context`,
  // webpack with `import.meta.webpackContext` too, and Turbopack the files
  // of a glob with `import.meta.glob`.
  contextCalls: ['require.context', 'import.meta.webpackContext'],
  globCalls: ['import.meta.glob'],
  // Next.js loads its config, and its CSS and Babel compilers load theirs,
  // from the app's directory: Tailwind CSS, as a PostCSS plugin, as well.
  toolFiles: /^(?:(?:next|postcss|tailwind|babel)\.config\.[^.]+|\.(?:postcss|babel)rc(?:\.[^.]+)?)$/u,
  requestHeaders: ['rsc', 'next-router-prefetch'],
  // The config counts too: one Git ignores routes the app as well. So does
  // a router directory itself, which a link Git ignores may be.
  routeGlobs: ['next.config.*', ...ROUTE_DIRECTORIES.flatMap((directory) => [directory, `${directory}/**`]), ...['', 'src/'].flatMap((directory) => BESIDE_ROUTERS.map((name) => `${directory}${name}.*`))],
  // A page extension the config adds may be any, so any file in `pages` with
  // one counts: a dotfile such as `.DS_Store` has none.
  routeFile: new RegExp(
    String.raw`^(?:next\.config\.[^/]+|(?:src\/)?(?:(?:${BESIDE_ROUTERS.join('|')})\.[^/]+|app\/(?:.+\/)?(?:page|route|layout|template|default|loading|error|global-error|not-found|global-not-found|forbidden|unauthorized|robots|sitemap|manifest|favicon|(?:icon|apple-icon|opengraph-image|twitter-image)\d*)\.[^/]+|pages\/(?:.+\/)?[^/]+\.[^/]+))$`,
    'u',
  ),

  appRootProblem: (root) =>
    ROUTE_DIRECTORIES.some((directory) => statSync(path.join(root, directory), { throwIfNoEntry: false })?.isDirectory() === true)
      ? undefined
      : 'it has no app, src/app, pages, or src/pages directory, where a Next.js app keeps its routes',

  // `next/image` asks `<basePath>/_next/image?url=<path>` for the image at the path.
  assetSource: (url) => (url.pathname.endsWith('/_next/image') ? (url.searchParams.get('url') ?? undefined) : undefined),

  /**
   * A router prefetch sends `RSC: 1` with `Next-Router-Prefetch: 1`. Other
   * values of that header mark runtime stages, one of them a navigation's,
   * so they count. So does a full prefetch, which sends the same request as
   * a navigation: a request that may be either is kept as needed. A request
   * a redirect led to always counts, whatever headers it kept from the one
   * before it: a click may later show where a prefetch was redirected to
   * with no request of its own.
   */
  isPrefetch: (request) => request.redirectedFrom === undefined && request.headers['rsc'] === '1' && request.headers['next-router-prefetch'] === '1',

  /**
   * Each build writes a fresh build id into its pages and manifests, and
   * fresh preview mode keys into its prerender manifest, which serve no
   * test: those are left out, so a build of the same sources serves the
   * same. So is the HTML size the prerender manifest lists for each page,
   * which the page's own HTML output holds. The id is left out only where Next.js writes it, as the segment
   * of an asset or data path under `/_next/`, or under `static/` in the
   * build manifests that list the assets, as the first `b` field of an
   * App Router page's RSC payload, JSON-escaped in its HTML, before the page's own
   * data, and as the last `buildId` field of a Pages Router page's HTML,
   * after its props: an id set by `generateBuildId` may be a word a page
   * also holds, or a field a route handler answers with. Latin-1 keeps
   * each byte of a binary file.
   */
  outputHash: (file) => {
    const parts = file.split(path.sep);
    const distDir = parts.slice(0, parts.lastIndexOf(DIST_DIR) + 1).join(path.sep);

    try {
      const buildId = readFileSync(path.join(distDir, 'BUILD_ID'), 'utf8').trim();

      if (file === path.join(distDir, 'BUILD_ID')) {
        return sha256Hex('');
      }

      const text = readFileSync(file, 'latin1');
      const manifest: unknown = path.basename(file) === 'prerender-manifest.json' ? JSON.parse(text) : undefined;
      const routes = isPlainObject(manifest) && isPlainObject(manifest['routes']) ? manifest['routes'] : undefined;

      const sized = routes === undefined ? undefined : Object.fromEntries(Object.entries(routes).map(([route, entry]) => [route, isPlainObject(entry) ? { ...entry, htmlSize: null } : entry]));
      const content = isPlainObject(manifest) ? JSON.stringify({ ...manifest, preview: null, ...(sized === undefined ? {} : { routes: sized }) }) : text;
      if (buildId === '') {
        return sha256Hex(content);
      }

      const id = buildId.replace(/[$()*+.?[\\\]^{|}]/gu, '\\$&');
      const page = path.relative(distDir, file).split(path.sep).join('/');
      const asset = BUILD_MANIFESTS.has(page) ? String.raw`/_next/(?:static|data)/|"static/` : String.raw`/_next/(?:static|data)/`;
      const segments = content.replace(new RegExp(String.raw`(?<=${asset})${id}(?=/)`, 'gu'), '');

      const field = `"buildId":"${buildId}"`;
      const pagesHtml = /^server\/pages\/.*\.html$/u.test(page);

      // An App Router app renders its error pages into `server/pages` too.
      if (/^server\/app\/.*\.(?:html|rsc)$/u.test(page) || (pagesHtml && !segments.includes(field))) {
        return sha256Hex(segments.replace(new RegExp(String.raw`(?<=\\?"b\\?":\\?")${id}(?=\\?")`, 'u'), ''));
      }

      const at = pagesHtml ? segments.lastIndexOf(field) : -1;

      return sha256Hex(at === -1 ? segments : `${segments.slice(0, at)}${segments.slice(at + field.length)}`);
    } catch {
      return undefined;
    }
  },
};

/** The modes result reuse reads a Next.js project in, each with how it finds the apps: from source as `next dev` serves them, or from the production build. */
export const NEXTJS_FRAMEWORKS = {
  nextjs: {
    ...NEXTJS_TRAITS,
    // A standalone server runs with `NODE_ENV=production`, `next dev` with
    // `development`, and `next start` with `production` unless the env sets
    // another, as `test`: it serves the build all the same.
    serverProblem: (nodeEnv, [script, command]) => (nodeEnv === 'production' || (path.basename(script ?? '') === 'next' && command === 'start') ? 'the app runs a production build, which --result-cache nextjs does not read: use --result-cache nextjs-build for an app built before the tests' : undefined),
    discover: async () => (await import('./nextjs.ts')).discoverNextjs.bind(undefined, false),
  },
  'nextjs-build': {
    ...NEXTJS_TRAITS,
    // `next dev` writes to `.next/dev`, and leaves the production build of
    // another time in `.next`.
    serverProblem: (nodeEnv, [script, command]) => (nodeEnv === 'development' || (path.basename(script ?? '') === 'next' && command === 'dev') ? 'the app runs a dev server, which --result-cache nextjs-build does not read: use --result-cache nextjs for an app that next dev serves' : undefined),
    discover: async () => (await import('./nextjs.ts')).discoverNextjs.bind(undefined, true),
  },
} satisfies Record<string, FrameworkTraits & { readonly discover: () => Promise<DiscoverFramework> }>;
