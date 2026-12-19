/**
 * Loads a Next.js app's config with the app's own Next.js, as `next dev`
 * does, in a process of its own, and sends what the analysis reads of it
 * to the parent: its routing options, its rewrites with the regex Next.js
 * matches each by, the regexes of the middleware's matcher, its bundler
 * aliases, the modules it names, and whether its bundler resolves imports
 * in a way this cannot read. Run by `nextjs-config.ts` with the app root, the `TURBOPACK`
 * value the CLI sets, empty as webpack runs, and the `config.matcher` of
 * each middleware file as written, by its path, in the env of the app's
 * command.
 */

import module from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [root = '', turbopack = '', matchers = '{}'] = process.argv.slice(2);

const appRequire = module.createRequire(path.join(root, 'package.json'));
const nextRoot = path.dirname(appRequire.resolve('next/package.json'));
const nextRequire = module.createRequire(path.join(nextRoot, 'package.json'));
const loadConfig = nextRequire('./dist/server/config.js').default;
const constants = nextRequire('./dist/shared/lib/constants.js');
const { loadEnvConfig } = nextRequire('@next/env');
const loadCustomRoutes = nextRequire('./dist/lib/load-custom-routes.js').default;
const { buildCustomRoute } = nextRequire('./dist/lib/build-custom-route.js');

// What the Next.js CLI sets before it loads the config: a wrapper may pick
// what it adds by the bundler.
process.env.NODE_ENV ||= 'development';
process.env.NEXT_RUNTIME = 'nodejs';

if (turbopack !== '') {
  process.env.TURBOPACK ??= turbopack;
} else {
  delete process.env.TURBOPACK;
}

loadEnvConfig(root, true, { info: () => undefined, error: () => undefined });

const config = await loadConfig(constants.PHASE_DEVELOPMENT_SERVER, root, { silent: true });
const { webpack, ...rest } = config;
const { rewrites } = await loadCustomRoutes(config);
const turbo = rest.turbopack ?? rest.experimental?.turbo ?? {};

// Turbopack's own extensions, or a tsconfig other than tsconfig.json,
// whose paths alias imports, resolve in a way this cannot read.
let unreadable = turbo.resolveExtensions !== undefined || (rest.typescript?.tsconfigPath ?? 'tsconfig.json') !== 'tsconfig.json';
const aliases: (readonly [string, readonly string[]])[] = [];

// An alias leads an import to its target as well as where it led: a path
// in the app, absolute, or a package. Webpack's `false` ignores the
// module. A Turbopack `*` pattern, or a target that is no string, is not
// read.
const addAliases = (pairs: readonly (readonly [string, readonly unknown[]])[]): void => {
  for (const [key, targets] of pairs) {
    const found = targets.filter((target) => target !== false).map((target) => (typeof target !== 'string' ? undefined : target.startsWith('.') ? path.resolve(root, target) : target));

    if (key.includes('*') || found.some((target) => target === undefined)) {
      unreadable = true;
    } else {
      aliases.push([key, found.filter((target) => target !== undefined)]);
    }
  }
};

/** Runs `webpack` for one compiler on an empty config, and reads what it did to resolution. */
const probe = async (isServer: boolean, nextRuntime: string | undefined): Promise<void> => {
  const resolve = { alias: {}, fallback: {}, modules: ['node_modules'], extensions: ['.js'], plugins: [], conditionNames: [], mainFields: [] };
  const entry = async () => ({});
  const before = JSON.stringify({ ...resolve, alias: null, fallback: null, conditionNames: null });
  let out;

  try {
    out = await webpack(
      { resolve, plugins: [], module: { rules: [] }, externals: [], entry, output: {}, optimization: {}, experiments: {} },
      { buildId: 'probe', dev: true, isServer, nextRuntime, config, dir: root, defaultLoaders: { babel: {} }, totalPages: 0, webpack: nextRequire('./dist/compiled/webpack/webpack.js').webpack },
    );
  } catch {
    // A function that reads the rules Next.js gives it, such as one that
    // finds its SVG rule, may throw on the probe's empty config: what it
    // does to resolution is then not known.
    unreadable = true;
    return;
  }

  const { alias = {}, fallback = {} } = out?.resolve ?? {};
  // The probe passes no plugins, so each one the config holds after is one
  // the function added, whether it pushed it onto the list it was given.
  const replaces = (out?.plugins ?? []).some(
    (plugin: { constructor: { name: string }; definitions?: Record<string, unknown> }) =>
      ['NormalModuleReplacementPlugin', 'ContextReplacementPlugin'].includes(plugin.constructor.name) ||
      (plugin.constructor.name === 'ProvidePlugin' && Object.values(plugin.definitions ?? {}).some((value) => /^[./]/u.test(String([value].flat()[0])))),
  );

  // A plugin of the resolver, a function alias, a change to any other
  // resolve option, or entries of its own lead an import where this cannot
  // follow. The conditions it adds pick no file the analysis leaves out: it
  // counts every file a package's fields name, whatever the conditions.
  if (Array.isArray(alias) || JSON.stringify({ ...out?.resolve, alias: null, fallback: null, conditionNames: null }) !== before || replaces || out?.entry !== entry) {
    unreadable = true;
    return;
  }

  addAliases(Object.entries({ ...fallback, ...alias }).map(([key, value]) => [key, [value].flat()]));
};

addAliases(Object.entries(turbo.resolveAlias ?? {}).map(([key, value]) => [key, (typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.values(value) : [value]).flat()]));

if (typeof webpack === 'function') {
  await Promise.all([probe(false, undefined), probe(true, 'nodejs'), probe(true, 'edge')]);
}

// The modules the config names that the app loads whatever path it serves:
// the image loader, absolute once loaded, which the bundler loads for
// `next/image`, and the cache handlers the server imports. A relative
// handler is in a build directory the dev server picks.
const handlers: unknown[] = [rest.cacheHandler, ...Object.values(rest.cacheHandlers ?? {})].filter((handler) => handler !== undefined && handler !== null);
const modules = [rest.images?.loaderFile, ...handlers].flatMap((named) => {
  const file = typeof named === 'string' && named.startsWith('file://') ? fileURLToPath(named) : named;

  if (typeof file !== 'string' || file === '') {
    return [];
  }

  unreadable ||= !path.isAbsolute(file);
  return [file];
});

process.send?.(
  {
    basePath: rest.basePath.replace(/\/$/u, ''),
    i18n: rest.i18n != null,
    useFileSystemPublicRoutes: rest.useFileSystemPublicRoutes,
    pageExtensions: rest.pageExtensions,
    rewrites: [...rewrites.beforeFiles, ...rewrites.afterFiles, ...rewrites.fallback].map((rule: { readonly destination: unknown }) => ({ regex: buildCustomRoute('rewrite', rule).regex, destination: rule.destination })),
    // Loaded only for a matcher: it is slow to load.
    middleware: Object.fromEntries(Object.entries(JSON.parse(matchers)).map(([file, matcher]) => [file, nextRequire('./dist/build/analysis/get-page-static-info.js').getMiddlewareMatchers(matcher, config).map(({ regexp }: { readonly regexp: unknown }) => regexp)])),
    aliases,
    modules,
    unreadable,
  },
  () => process.exit(0),
);
