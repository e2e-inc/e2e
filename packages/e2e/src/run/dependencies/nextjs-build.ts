/**
 * A Next.js app's production build, as `next build` writes it to `.next`:
 * the routing Next.js resolved from the config however it is written
 * (basePath, locales, page extensions, rewrites with the basePath in their
 * patterns, the middleware's matchers), the pages, and the files each
 * page's server output reads at runtime. Prerendered pages count by their
 * served content, ignoring the build id in Next.js metadata. No project
 * code runs.
 *
 * A missing, malformed, development, or unsupported build throws: the
 * caller cannot tell which pages it serves without one.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { isStrictlyInside, realpathOfExisting } from '@e2e-dev/core/lib/internal/paths';
import type { Rewrite } from './nextjs-config.ts';

/** The build directory Next.js writes without `distDir`, the only one this reads. */
export const DIST_DIR = '.next';

/** A page of the build: an App Router page, route handler or metadata route, or a Pages Router page or API route. */
export type BuildPage = {
  /** For the App Router, its entry below the app directory, such as `(shop)/blog/[slug]/page`; for the Pages Router, its URL pattern, such as `/blog/[slug]`. */
  readonly entry: string;
  readonly router: 'app' | 'pages';
  /** Whether Next.js builds it without a source file when the app has none, such as `_not-found` or `/_error`. */
  readonly builtin: boolean;
  /** The project files its server output reads at runtime besides the build and packages, such as a JSON file read with `fs`, absolute. */
  readonly traced: readonly string[];
  /** The build output files that serve it, absolute: its trace, and its emitted entry and chunks when the build names them. */
  readonly outputs: readonly string[];
  /** Why the build output that serves it is not all known, such as a page whose client assets the build does not name. */
  readonly unread?: string;
};

/** An app's production build. */
export type NextBuild = {
  /** The build output files every path depends on, absolute, such as the manifests. */
  readonly outputs: readonly string[];
  readonly pageExtensions: readonly string[];
  /** `''` without one. */
  readonly basePath: string;
  /** Whether the build has Pages Router `i18n`, which may serve any path from any page. */
  readonly i18n: boolean;
  readonly rewrites: readonly Rewrite[];
  /** The regexes the middleware (`middleware` or `proxy`) runs by; undefined without middleware. */
  readonly middleware: readonly RegExp[] | undefined;
  /** Whether the build has an instrumentation hook. */
  readonly instrumentation: boolean;
  readonly pages: readonly BuildPage[];
  /** The output files of each prerendered response, absolute, by its path, such as a page's HTML and navigation data, whether the build wrote them or not. */
  readonly prerendered: ReadonlyMap<string, readonly string[]>;
  /** The output files of each dynamic route's fallback, absolute, which serves a path the build did not prerender, by the regex of its paths. */
  readonly fallbacks: readonly { readonly regex: RegExp; readonly files: readonly string[] }[];
};

const STRINGS = z.array(z.string());

const RULES = z.array(z.object({ regex: z.string(), destination: z.string() }));

const MATCHERS = z.array(z.object({ regexp: z.string() }));

const ATTACHED = z.array(z.object({ filePath: z.string() }));

/** An Edge function or middleware of the middleware manifest. */
const EDGE_ENTRY = z.object({ files: STRINGS, wasm: ATTACHED.optional(), assets: ATTACHED.optional(), matchers: MATCHERS.optional() });

const SERVER_FILES = z.object({
  appDir: z.string(),
  config: z.object({ distDir: z.string(), output: z.string().nullish(), useFileSystemPublicRoutes: z.boolean().optional(), pageExtensions: STRINGS }),
});

const ROUTES = z.object({
  version: z.number(),
  basePath: z.string(),
  caseSensitive: z.boolean().optional(),
  i18n: z.unknown().optional(),
  rewrites: z.union([RULES, z.object({ beforeFiles: RULES, afterFiles: RULES, fallback: RULES })]),
});

const MIDDLEWARE = z.object({ middleware: z.record(z.string(), EDGE_ENTRY), functions: z.record(z.string(), EDGE_ENTRY).default({}) });

const FUNCTIONS = z.object({ functions: z.record(z.string(), z.object({ runtime: z.string().optional(), matchers: MATCHERS.optional() })) });

const OUTPUTS = z.record(z.string(), z.string());

const ASSETS = z.object({ pages: z.record(z.string(), z.unknown()) });

const PRERENDERED = z.object({
  version: z.literal(4),
  routes: z.record(z.string(), z.object({ dataRoute: z.string().nullish() })),
  dynamicRoutes: z.record(z.string(), z.object({ routeRegex: z.string(), fallback: z.union([z.string(), z.literal(false)]).nullish() })),
});

const TRACE = z.object({ files: STRINGS });

const META = z.object({ segmentPaths: STRINGS.optional() });

/** App Router entries Next.js builds without a source file when the app has none. */
const BUILTIN_APP_ENTRIES = new Set(['_not-found/page', '_global-error/page']);

/** Pages Router pages Next.js builds without a source file when the app has none. */
const BUILTIN_PAGES = new Set(['/404', '/500', '/_error', '/_app', '/_document']);

/**
 * Reads the production build of the Next.js app in `appRoot`, absolute and
 * with symlinks resolved, in the project at `projectRoot`. `projectFiles`
 * holds the project's files, absolute: a file a page's trace names counts
 * only when it is one, so a trace cannot add a file outside the project,
 * an installed package, or a generated one.
 */
export function readNextBuild(projectRoot: string, appRoot: string, projectFiles: ReadonlySet<string>): NextBuild {
  const distDir = path.join(appRoot, DIST_DIR);
  const realDistDir = realpathOfExisting(distDir);
  const where = `the Next.js app in ${path.relative(projectRoot, appRoot).split(path.sep).join('/') || '.'}`;

  const fail = (problem: string): Error => new Error(`${where} has ${problem}: run \`next build\` for the app before the tests, as result reuse with \`nextjs-build\` reads the production build in ${DIST_DIR}`);
  const unsupported = (problem: string): Error => new Error(`${where} ${problem}, which result reuse with \`nextjs-build\` does not read`);
  const malformed = (relative: string, what: string): Error => new Error(`${where} has a malformed ${DIST_DIR}/${relative}: ${what}`);

  // A file a manifest names must be in the build directory: a manifest is
  // not trusted to name a file elsewhere, even through a symlink.
  const buildFile = (relative: string): string => {
    const file = path.resolve(distDir, relative);

    if (!isStrictlyInside(distDir, file) || !isStrictlyInside(realDistDir, realpathOfExisting(file))) {
      throw malformed(relative, 'it names a file outside the build directory');
    }

    return file;
  };

  // Each file read, so what every path depends on is what no page's own
  // outputs hold.
  const read = new Set<string>();

  const text = (relative: string): string | undefined => {
    const file = buildFile(relative);

    if (!existsSync(file)) {
      return undefined;
    }

    read.add(file);
    return readFileSync(file, 'utf8');
  };

  // The manifest `relative` as `schema` reads it, or `fallback`, when one
  // is given, for a build without it.
  const manifest = <Schema extends z.ZodType, Fallback = never>(relative: string, schema: Schema, ...fallback: [Fallback] | []): z.output<Schema> | Fallback => {
    const content = text(relative);

    if (content === undefined) {
      if (fallback.length === 1) {
        return fallback[0];
      }

      throw fail(`no ${DIST_DIR}/${relative}`);
    }

    let value: unknown;

    try {
      value = JSON.parse(content);
    } catch {
      throw malformed(relative, 'it is not JSON');
    }

    const parsed = schema.safeParse(value);

    if (!parsed.success) {
      throw malformed(relative, z.prettifyError(parsed.error));
    }

    return parsed.data;
  };

  // `next dev` writes no BUILD_ID or required-server-files.json, and an
  // older one writes `development` as the build id.
  const buildId = text('BUILD_ID')?.trim();

  if (buildId === undefined || buildId === '' || buildId === 'development') {
    throw fail(`no production build in ${DIST_DIR}, only a development one`);
  }

  const { appDir, config } = manifest('required-server-files.json', SERVER_FILES);

  if (realpathOfExisting(appDir) !== appRoot) {
    throw fail(`a build in ${DIST_DIR} made for another directory`);
  }

  if (config.distDir !== DIST_DIR) {
    throw unsupported(`builds to a distDir other than ${DIST_DIR}`);
  }

  if (config.output === 'export') {
    throw unsupported("builds a static export (`output: 'export'`), which `next start` does not serve");
  }

  if (config.useFileSystemPublicRoutes === false) {
    throw unsupported('turns off `useFileSystemPublicRoutes`, so a custom server routes its requests');
  }

  const routes = manifest('routes-manifest.json', ROUTES);

  if (routes.version !== 3) {
    throw unsupported(`has a ${DIST_DIR}/routes-manifest.json from before Next.js 13.4`);
  }

  // Next.js writes its patterns for regular expressions without the `u`
  // flag, where `\-` is a valid escape, and matches rewrites in any case
  // unless the config asks otherwise.
  const rules = Array.isArray(routes.rewrites) ? routes.rewrites : [...routes.rewrites.beforeFiles, ...routes.rewrites.afterFiles, ...routes.rewrites.fallback];
  const rewrites = rules.map(({ regex, destination }) => ({ regex: new RegExp(regex, routes.caseSensitive === true ? '' : 'i'), destination }));

  // Middleware: `middleware.ts` on the edge runtime, or `proxy.ts` and a
  // Node.js runtime middleware in the functions config since Next.js 15.
  const edge = manifest('server/middleware-manifest.json', MIDDLEWARE);
  const node = manifest('server/functions-config-manifest.json', FUNCTIONS, undefined)?.functions['/_middleware'];
  const middleware = [...Object.values(edge.middleware), ...(node === undefined ? [] : [node])];

  // The files an Edge function or middleware runs, which hold what it was
  // built with, such as `NEXT_PUBLIC_*` values, with its WebAssembly and
  // assets.
  const edgeOutputs = (entry: z.output<typeof EDGE_ENTRY>): string[] => [...entry.files, ...[...(entry.wasm ?? []), ...(entry.assets ?? [])].map((attached) => attached.filePath)].map(buildFile);

  if (node?.runtime !== undefined && node.runtime !== 'nodejs') {
    throw unsupported(`runs its middleware on the ${node.runtime} runtime`);
  }

  // A Node.js middleware or proxy runs `server/middleware.js`, `proxy.js`
  // renamed to it by the build, and the server runs the instrumentation
  // hook in `server/instrumentation.js` as it starts, each with the chunks
  // its trace names.
  const tracedOutputs = (name: string): string[] => [name, ...manifest(`server/${name}.nft.json`, TRACE).files].map((file) => path.resolve(distDir, 'server', file)).filter((file) => isStrictlyInside(distDir, file) && /\.(?:c?js|mjs|css|wasm)$/u.test(file)).map((file) => buildFile(path.relative(distDir, file)));
  const nodeOutputs = node === undefined ? [] : tracedOutputs('middleware.js');
  const instrumentation = existsSync(buildFile('server/instrumentation.js'));

  const clientFiles = (assets: z.output<typeof ASSETS> | undefined, key: string): readonly string[] | undefined => {
    const files = assets?.pages[key];
    return Array.isArray(files) && files.length > 0 && files.every((file) => typeof file === 'string' && file.startsWith('static/')) ? files : undefined;
  };

  const page = (entry: string, router: BuildPage['router'], key: string, output: string, client: readonly string[] | undefined): BuildPage => {
    const builtin = router === 'app' ? BUILTIN_APP_ENTRIES.has(entry) : BUILTIN_PAGES.has(entry);
    const edgeFunction = edge.functions[key];

    if (edgeFunction !== undefined) {
      return { entry, router, builtin, traced: [], outputs: edgeOutputs(edgeFunction) };
    }

    const relative = router === 'app' ? `server/${output}.nft.json` : `server/pages${entry === '/' ? '/index' : entry}.js.nft.json`;
    const trace = manifest(relative, TRACE, undefined);

    if (trace === undefined) {
      // A page Next.js builds itself and prerenders, such as `/404`, may
      // have no trace: its HTML serves it.
      if (builtin) {
        const html = buildFile(`server/${output}`);
        return { entry, router, builtin, traced: [], outputs: existsSync(html) ? [html] : [] };
      }

      throw fail(`no ${DIST_DIR}/${relative}, the trace of what a page reads at runtime`);
    }

    const traceFile = buildFile(relative);
    const files = trace.files.map((file) => path.resolve(path.dirname(traceFile), file));
    const traced = files.filter((file) => projectFiles.has(file) && path.basename(file) !== 'package.json' && !file.split(path.sep).some((part) => part === 'node_modules' || part === DIST_DIR));

    if (!/^(?:pages|app)\/.+\.(?:js|html)$/u.test(output)) {
      return { entry, router, builtin, traced, outputs: [traceFile] };
    }

    const server = files.filter((file) => isStrictlyInside(distDir, file) && /\.(?:c?js|mjs|css|wasm)$/u.test(file)).map((file) => path.relative(distDir, file));
    const outputs = [traceFile, ...[`server/${output}`, ...server, ...(client ?? [])].map(buildFile)];

    // A server trace alone says nothing about code sent to the browser.
    // Only server-only handlers, and the pages Next.js builds itself, such
    // as `_document`, which renders on the server alone, need no client
    // asset list. An App Router page's client reference manifest, which
    // Next.js 16 writes in place of the list, names the content-hashed
    // chunks the browser loads.
    const referenced = server.some((file) => file.endsWith('_client-reference-manifest.js'));
    return client === undefined && !referenced && !builtin ? { entry, router, builtin, traced, outputs, unread: `the build names no client assets of ${output}` } : { entry, router, builtin, traced, outputs };
  };

  const appAssets = manifest('app-build-manifest.json', ASSETS, undefined);
  const pageAssets = manifest('build-manifest.json', ASSETS, undefined);

  const pages = [
    ...Object.entries(manifest('server/app-paths-manifest.json', OUTPUTS, {})).map(([key, output]) => {
      const entry = key.replace(/^\//u, '');
      return page(entry, 'app', key, output, entry === 'route' || entry.endsWith('/route') ? [] : clientFiles(appAssets, key));
    }),
    ...Object.entries(manifest('server/pages-manifest.json', OUTPUTS, {})).map(([key, output]) => page(key, 'pages', key, output, key === '/api' || key.startsWith('/api/') ? [] : clientFiles(pageAssets, key))),
  ];

  // A single source such as articles/[slug] can produce many distinct
  // responses, each kept in files of its own, the data used on client
  // navigation included. A route handler's is its body and its metadata.
  const prerendered = new Map<string, readonly string[]>();
  const { routes: prerenderedRoutes, dynamicRoutes } = manifest('prerender-manifest.json', PRERENDERED);

  // An App Router response is kept with its metadata, and with the data of
  // each segment the metadata names, which a prefetch of the path reads.
  const segmentFiles = (base: string): string[] => {
    const meta = manifest(`${base}.meta`, META, undefined);
    return meta === undefined ? [] : [buildFile(`${base}.meta`), ...(meta.segmentPaths ?? []).map((segment) => buildFile(`${base}.segments${segment}.segment.rsc`))];
  };

  for (const [pathname, { dataRoute }] of Object.entries(prerenderedRoutes)) {
    const name = pathname === '/' ? '/index' : pathname;

    if (dataRoute === null) {
      prerendered.set(pathname, ['body', 'meta'].map((extension) => buildFile(`server/app${name}.${extension}`)).filter((file) => existsSync(file)));
    } else if (dataRoute?.endsWith('.rsc') === true || dataRoute?.endsWith('.json') === true) {
      const base = `server/${dataRoute.endsWith('.rsc') ? 'app' : 'pages'}${name}`;
      prerendered.set(pathname, [buildFile(`${base}.html`), buildFile(`${base}${path.extname(dataRoute)}`), ...(dataRoute.endsWith('.rsc') ? segmentFiles(base) : [])]);
    }
  }

  // A dynamic route with a fallback, such as one of `fallback: true`,
  // serves a path the build did not prerender with HTML the build rendered.
  const fallbacks = Object.entries(dynamicRoutes).flatMap(([route, { routeRegex, fallback }]) => {
    if (typeof fallback !== 'string') {
      return [];
    }

    const found = ['app', 'pages'].map((directory) => `server/${directory}${fallback}`).filter((relative) => existsSync(buildFile(relative)));

    if (found.length === 0) {
      throw malformed('prerender-manifest.json', `the fallback of ${route} is not in the build`);
    }

    return [{ regex: new RegExp(routeRegex), files: found.flatMap((relative) => [buildFile(relative), ...(relative.startsWith('server/app/') ? segmentFiles(relative.replace(/\.html$/u, '')) : [])]) }];
  });

  const own = new Set([...pages.flatMap((built) => built.outputs), ...[...prerendered.values()].flat(), ...fallbacks.flatMap((fallback) => fallback.files)]);

  return {
    pageExtensions: config.pageExtensions,
    basePath: routes.basePath.replace(/\/$/u, ''),
    i18n: routes.i18n !== undefined && routes.i18n !== null,
    rewrites,
    middleware: middleware.length === 0 ? undefined : middleware.flatMap((entry) => entry.matchers ?? [{ regexp: '' }]).map(({ regexp }) => new RegExp(regexp)),
    instrumentation,
    pages,
    prerendered,
    fallbacks,
    outputs: [...[...read].filter((file) => !own.has(file)), ...Object.values(edge.middleware).flatMap(edgeOutputs), ...nodeOutputs, ...(instrumentation ? tracedOutputs('instrumentation.js') : [])],
  };
}
