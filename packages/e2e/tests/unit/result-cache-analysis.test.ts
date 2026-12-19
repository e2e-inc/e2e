import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeDependencies, frameworkTraits, type DeclaredApp, type ResultCacheFramework } from '../../src/run/dependencies/index.ts';
import { NEXTJS_FRAMEWORKS } from '../../src/run/dependencies/nextjs-traits.ts';
import { checkoutRoot, heldSince, readRow, routePathspecs, takeSnapshot, type Snapshot } from '../../src/run/result-inputs.ts';
import { runGit, useTempDirs } from '../helpers/git-repo.ts';

const tempDir = useTempDirs();

const TEST_FILE = 'tests/home.e2e.ts';

/** The Next.js the web benchmark installs, which loads each project's config. */
const NEXT = path.dirname(createRequire(new URL('../../../../apps/web-benchmark/package.json', import.meta.url)).resolve('next/package.json'));

/** A git checkout of a Next.js project holding `files`, besides a package.json that depends on next, a lockfile, an install of it, and the test file. */
function nextProject(files: Readonly<Record<string, string>>): string {
  const root = tempDir();
  runGit(root, 'init', '--quiet');
  writeFiles(root, { '.gitignore': 'node_modules\n.e2e\n', 'package.json': JSON.stringify({ dependencies: { next: '16.0.0' } }), 'package-lock.json': '{}\n', [TEST_FILE]: 'export {};\n', ...files });
  mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  symlinkSync(NEXT, path.join(root, 'node_modules', 'next'));
  return root;
}

/** The key a run hashes the env values of a config record with. */
const ENV_KEY = 'a'.repeat(64);

/** The analysis of the project at `root` with `apps`, as a run reads it with Git's view of the checkout as it starts, leaving out `ignored`. */
async function analyze(root: string, framework: ResultCacheFramework, ignored: readonly string[], apps: readonly DeclaredApp[]): ReturnType<typeof analyzeDependencies> {
  const top = await checkoutRoot(root);

  return analyzeDependencies(root, framework, [TEST_FILE], { ignored, apps, top, snapshot: await takeSnapshot(top, ignored) });
}

/** Writes `files` under `root`, project-relative. */
function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [relative, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    writeFileSync(path.join(root, relative), content);
  }
}

/**
 * The project-relative files whose change reruns the test that visited
 * `paths` of the app at `app`, project-relative, as an analysis of the
 * project reads them, with the app started in `env` unless it is null.
 * Throws why when the analysis cannot vouch for the test.
 */
async function inputsOf(root: string, paths: readonly string[], env: Readonly<Record<string, string>> | null = { PATH: process.env.PATH ?? '' }, app = '.'): Promise<{ files: string[] }> {
  const output = path.join(root, '.e2e');
  const appRoot = path.join(root, app);
  const analysis = await analyze(root, 'nextjs', [output], [{ root: appRoot, env: env ?? undefined, scripts: [] }]);
  const inputs = analysis.inputs(TEST_FILE, [{ root: appRoot, paths }]);
  const real = realpathSync(root);

  if (typeof inputs === 'string') {
    throw new Error(inputs);
  }

  return { files: [...inputs.shared.flatMap((files) => [...files]), ...inputs.files].map((file) => path.relative(real, file)) };
}

/**
 * A workspace with the e2e project in `apps/web`, whose `/` imports the
 * package `kit` with `manifest`, and whose other page imports a panel the
 * kit's sources import too. Its build in `dist`, which Git ignores, holds
 * no import of the panel.
 */
function kitProject(manifest: Readonly<Record<string, unknown>>, files: Readonly<Record<string, string>>): string {
  const root = nextProject({
    '.gitignore': 'node_modules\n.e2e\ndist\n',
    'package.json': JSON.stringify({ workspaces: ['apps/*', 'packages/*'], dependencies: { next: '16.0.0' } }),
    'packages/kit/package.json': JSON.stringify({ name: 'kit', ...manifest }),
    'packages/kit/src/index.ts': "export { Panel } from '../../../apps/web/components/panel';\nexport const kit = 1;\n",
    'packages/kit/dist/index.js': "export { kit } from './chunk.js';\n",
    'packages/kit/dist/chunk.js': 'export const kit = 1;\n',
    'apps/web/components/panel.tsx': 'export const Panel = () => <section>one</section>;\n',
    'apps/web/app/other/page.tsx': "import { Panel } from '../../components/panel';\n\nexport default function Page() {\n  return <Panel />;\n}\n",
    'apps/web/package.json': JSON.stringify({ dependencies: { next: '16.0.0', kit: '*' } }),
    'apps/web/app/page.tsx': "import { kit } from 'kit';\n\nexport default function Page() {\n  return <p>{kit}</p>;\n}\n",
    [`apps/web/${TEST_FILE}`]: 'export {};\n',
    ...files,
  });
  symlinkSync(path.join(root, 'packages', 'kit'), path.join(root, 'node_modules', 'kit'));
  return root;
}

/** The files, relative to the workspace root, the test of `/` in the e2e project `apps/web` of `root` depends on. */
async function kitInputs(root: string): Promise<string[]> {
  const project = path.join(root, 'apps', 'web');
  const found = (await analyze(project, 'nextjs', [], [{ root: project, env: { PATH: process.env.PATH ?? '' }, scripts: [] }])).inputs(TEST_FILE, [{ root: project, paths: ['/'] }]);

  if (typeof found === 'string') {
    throw new Error(found);
  }

  return [...found.shared.flatMap((files) => [...files]), ...found.files].map((file) => path.relative(realpathSync(root), file));
}

/** A page that renders the `Panel` of `components/panel.tsx`. */
const PANEL_PAGE = "import { Panel } from '../../components/panel';\n\nexport default function Page() {\n  return <Panel />;\n}\n";

const page = (text: string): string => `export default function Page() {\n  return <p>${text}</p>;\n}\n`;

describe('result cache dependency analysis', () => {
  it('reruns a test of a rewritten route when the config changes', async () => {
    const root = nextProject({
      'next.config.mjs': "export default {\n  async rewrites() {\n    return [{ source: '/old', destination: '/new' }];\n  },\n};\n",
      'app/page.tsx': page('home'),
      'app/old/page.tsx': page('old'),
      'app/new/page.tsx': page('new'),
    });

    const inputs = await inputsOf(root, ['/old']);

    expect(inputs.files).toContain('next.config.mjs');
    expect(inputs.files).toContain('app/old/page.tsx');
    expect(inputs.files).not.toContain('app/page.tsx');
  });

  it('reruns a test of a route a rewrite serves only as a Turbopack flag of the command sets it', async () => {
    const root = nextProject({
      'next.config.mjs': "export default {\n  async rewrites() {\n    return process.env.TURBOPACK === '1' ? [{ source: '/old', destination: '/new' }] : [];\n  },\n};\n",
      'app/page.tsx': page('home'),
      'app/old/page.tsx': page('old'),
      'app/new/page.tsx': page('new'),
    });

    expect((await inputsOf(root, ['/old'])).files).toContain('app/new/page.tsx');
  });

  it('reruns a test of a rewritten route when the installed package that gives the rewrite changes', async () => {
    const installed = (destination: string, version: number): Record<string, string> => ({
      'node_modules/rewrite-rules/package.json': JSON.stringify({ name: 'rewrite-rules', type: 'module', exports: './index.js' }),
      'node_modules/rewrite-rules/index.js': `export const rules = [{ source: '/old', destination: '${destination}' }];\n`,
      'node_modules/.package-lock.json': JSON.stringify({ version }),
    });
    const root = nextProject({
      'next.config.mjs': "import { rules } from 'rewrite-rules';\n\nexport default {\n  async rewrites() {\n    return rules;\n  },\n};\n",
      'app/old/page.tsx': page('old'),
      'app/new/page.tsx': page('new'),
      'app/other/page.tsx': page('other'),
      ...installed('/new', 1),
    });

    expect((await inputsOf(root, ['/old'])).files).not.toContain('app/other/page.tsx');

    writeFiles(root, installed('/other', 2));

    expect((await inputsOf(root, ['/old'])).files).toContain('app/other/page.tsx');
  });

  it.each([
    ['Turbopack', "turbopack: { resolveAlias: { 'ui-kit': './components/button.tsx' } }"],
    ['webpack', "webpack(config) {\n    config.resolve.alias['ui-kit'] = path.resolve(import.meta.dirname, 'components/button.tsx');\n    return config;\n  }"],
  ])('reruns every test of the app when the target of a %s alias changes, as an installed package may import it on any path', async (_bundler, option) => {
    const root = nextProject({
      'next.config.mjs': `import path from 'node:path';\n\nexport default {\n  ${option},\n};\n`,
      'node_modules/ui-kit/package.json': JSON.stringify({ name: 'ui-kit', main: 'index.js' }),
      'node_modules/ui-kit/index.js': 'export const Button = () => null;\n',
      'components/button.tsx': 'export const Button = () => <button>one</button>;\n',
      'app/page.tsx': "import { Button } from 'ui-kit';\n\nexport default function Page() {\n  return <Button />;\n}\n",
      'app/settings/page.tsx': page('settings'),
    });

    expect((await inputsOf(root, ['/'])).files).toContain('components/button.tsx');
    expect((await inputsOf(root, ['/settings'])).files).toContain('components/button.tsx');
  });

  it('reruns a test of a route when the target of an app alias that a module outside the app imports changes', async () => {
    const root = nextProject({
      'apps/web/next.config.mjs': "export default {\n  turbopack: { resolveAlias: { 'ui-kit': './components/button.tsx' } },\n};\n",
      'node_modules/ui-kit/package.json': JSON.stringify({ name: 'ui-kit', main: 'index.js' }),
      'node_modules/ui-kit/index.js': 'export const Button = () => null;\n',
      'lib/shared.ts': "export { Button } from 'ui-kit';\n",
      'apps/web/components/button.tsx': 'export const Button = () => <button>one</button>;\n',
      'apps/web/app/page.tsx': "import { Button } from '../../../lib/shared';\n\nexport default function Page() {\n  return <Button />;\n}\n",
      'apps/web/app/other/page.tsx': "import { Button } from '../../components/button';\n\nexport default function Page() {\n  return <Button />;\n}\n",
    });

    const inputs = await inputsOf(root, ['/'], undefined, 'apps/web');

    expect(inputs.files).toContain('apps/web/components/button.tsx');
    expect(inputs.files).not.toContain('apps/web/app/other/page.tsx');
  });

  it('reruns a test of a route that imports a workspace package when the build its exports name changes, and once a missing build appears', async () => {
    const root = kitProject({ exports: './dist/index.js' }, {});
    const inputs = await kitInputs(root);

    expect(inputs).toEqual(expect.arrayContaining(['packages/kit/package.json', 'packages/kit/dist/index.js', 'packages/kit/dist/chunk.js']));
    expect(inputs).not.toContain('packages/kit/src/index.ts');
    expect(inputs).not.toContain('apps/web/components/panel.tsx');

    rmSync(path.join(root, 'packages', 'kit', 'dist', 'index.js'));
    const missing = await kitInputs(root);

    expect(missing).toContain('packages/kit/dist/index.js');
    expect(missing).not.toContain('apps/web/app/other/page.tsx');
  });

  it('reruns a test of a route that imports a workspace package when its sources change, once the app resolves the condition that picks them', async () => {
    const root = kitProject(
      { exports: { source: './src/index.ts', default: './dist/index.js' } },
      { 'apps/web/next.config.mjs': "export default {\n  webpack(config) {\n    config.resolve.conditionNames = ['source', '...'];\n    return config;\n  },\n};\n" },
    );
    const inputs = await kitInputs(root);

    expect(inputs).toEqual(expect.arrayContaining(['packages/kit/src/index.ts', 'apps/web/components/panel.tsx']));
    expect(inputs).not.toContain('apps/web/app/other/page.tsx');
  });

  it('keeps a test of one route when a config wrapper only adds a webpack loader and another route changes', async () => {
    const root = nextProject({
      'with-svg.mjs': "export const withSvg = (config) => ({\n  ...config,\n  webpack(webpackConfig, { webpack }) {\n    webpackConfig.module.rules.push({ test: /\\.svg$/, use: ['@svgr/webpack'] });\n    webpackConfig.plugins.push(new webpack.DefinePlugin({ FLAG: 'true' }));\n    return webpackConfig;\n  },\n  turbopack: { rules: { '*.svg': { loaders: ['@svgr/webpack'], as: '*.js' } } },\n});\n",
      'next.config.mjs': "import { withSvg } from './with-svg.mjs';\n\nexport default withSvg({});\n",
      'components/panel.tsx': 'export const Panel = () => <section>one</section>;\n',
      'app/page.tsx': page('home'),
      'app/settings/page.tsx': PANEL_PAGE,
    });

    const inputs = await inputsOf(root, ['/']);

    expect(inputs.files).toContain('with-svg.mjs');
    expect(inputs.files).not.toContain('components/panel.tsx');
  });

  it('reruns a test of one route when a webpack function changes resolution in a way that cannot be read and another route changes', async () => {
    const root = nextProject({
      'next.config.mjs': "export default {\n  webpack(config) {\n    config.resolve.plugins.push({ apply() {} });\n    return config;\n  },\n};\n",
      'components/panel.tsx': 'export const Panel = () => <section>one</section>;\n',
      'app/page.tsx': page('home'),
      'app/settings/page.tsx': PANEL_PAGE,
    });

    expect((await inputsOf(root, ['/'])).files).toContain('components/panel.tsx');
  });

  it.each([
    ['the config throws as it loads', "throw new Error('no config');\n", undefined, 'did not load in the env of its command'],
    ['the env of the app is not known', 'export default {};\n', null, 'is not known, since the env of its command is not known'],
  ])('reruns every test when %s', async (_case, config, env, problem) => {
    const root = nextProject({
      'next.config.mjs': config,
      'app/page.tsx': page('home'),
    });

    await expect(inputsOf(root, ['/'], env)).rejects.toThrow(`the config of the app in . ${problem}`);
  });

  it('reruns every test of an app whose custom server routes its requests', async () => {
    const root = nextProject({
      'next.config.mjs': 'export default { useFileSystemPublicRoutes: false };\n',
      'app/page.tsx': page('home'),
    });

    await expect(inputsOf(root, ['/'])).rejects.toThrow('the Next.js app in . turns off `useFileSystemPublicRoutes`');
  });

  it('reruns every test when the config gives Turbopack other page extensions than webpack', async () => {
    const root = nextProject({
      'next.config.mjs': "export default { pageExtensions: process.env.TURBOPACK ? ['mdx', 'tsx'] : ['tsx'] };\n",
      'app/page.tsx': page('home'),
      'app/about/page.mdx': '# About\n',
    });

    await expect(inputsOf(root, ['/about'])).rejects.toThrow('the config of the app in . gives Turbopack and webpack other page extensions');
  });

  it('reruns every test of a project with no lockfile or install state', async () => {
    const root = nextProject({ 'app/page.tsx': page('home') });
    rmSync(path.join(root, 'package-lock.json'));

    await expect(inputsOf(root, ['/'])).rejects.toThrow('the project has no lockfile or install state');
  });

  it('reruns a test when the package manager installs again without a lockfile change', async () => {
    const root = nextProject({ 'app/page.tsx': page('home'), 'node_modules/.package-lock.json': '{}\n' });

    expect((await inputsOf(root, ['/'])).files).toEqual(expect.arrayContaining(['package-lock.json', 'node_modules/.package-lock.json']));
  });

  it('counts every file of the project for a test of an app whose config imports fs', async () => {
    const root = nextProject({
      'next.config.mjs': "import { readdirSync } from 'node:fs';\n\nconst posts = readdirSync('content', { recursive: true });\n\nexport default {\n  async rewrites() {\n    return posts.length > 2 ? [{ source: '/old', destination: '/new' }] : [];\n  },\n};\n",
      'content/posts/one.md': 'one\n',
      'app/old/page.tsx': page('old'),
      'app/new/page.tsx': page('new'),
    });

    expect((await inputsOf(root, ['/old'])).files).toEqual(expect.arrayContaining(['content/posts/one.md', 'app/new/page.tsx']));
  });

  it('reruns a test of a route when the middleware may rewrite it through response headers built at runtime', async () => {
    const root = nextProject({
      'middleware.ts': "import { NextResponse } from 'next/server';\nimport { rewriteTo } from './lib/headers';\n\nexport function middleware() {\n  return NextResponse.next({ headers: rewriteTo('/new') });\n}\n",
      'lib/headers.ts': "export function rewriteTo(target: string) {\n  return { ['x-middleware-' + 'rewrite']: target };\n}\n",
      'app/old/page.tsx': page('old'),
      'app/new/page.tsx': page('new'),
    });

    expect((await inputsOf(root, ['/old'])).files).toContain('app/new/page.tsx');
  });

  it.each([
    ["the response's headers to a helper of another module", "tag(response.headers);", "export function tag(headers: Headers) {\n  headers.set(['x-middleware', 'rewrite'].join('-'), '/new');\n}\n"],
    ['the response inside an object to a helper of another module', "tag({ response });", "export function tag({ response }: { response: Response }) {\n  response.headers.set(['x-middleware', 'rewrite'].join('-'), '/new');\n}\n"],
    ["the response's headers to a local name", "const headers = response.headers;\n  headers.set(['x-middleware', 'rewrite'].join('-'), '/new');", 'export function tag() {}\n'],
  ])('reruns a test of a route when the middleware hands %s, which may rewrite it', async (_case, use, helper) => {
    const root = nextProject({
      'middleware.ts': `import { NextResponse } from 'next/server';\nimport { tag } from './lib/tag';\n\nexport function middleware() {\n  const response = NextResponse.next();\n  ${use}\n  return response;\n}\n`,
      'lib/tag.ts': helper,
      'app/old/page.tsx': page('old'),
      'app/new/page.tsx': page('new'),
    });

    expect((await inputsOf(root, ['/old'])).files).toContain('app/new/page.tsx');
  });

  it('reruns a test of a page without a locale when the middleware may rewrite it under the default locale', async () => {
    const root = nextProject({
      'next.config.mjs': "export default {\n  i18n: { locales: ['en', 'fr'], defaultLocale: 'en' },\n};\n",
      'middleware.ts': "import { NextResponse } from 'next/server';\n\nexport const config = { matcher: '/en/about', locale: false };\n\nexport function middleware(request) {\n  return NextResponse.rewrite(new URL('/contact', request.url));\n}\n",
      'pages/about.tsx': page('about'),
      'pages/contact.tsx': page('contact'),
    });

    expect((await inputsOf(root, ['/about'])).files).toContain('pages/contact.tsx');
  });

  it('reruns a test of a path a rewrite with an escaped character in its source may serve', async () => {
    const root = nextProject({
      'next.config.mjs': "export default {\n  async rewrites() {\n    return [{ source: '/sitemap\\\\.xml', destination: '/new' }];\n  },\n};\n",
      'app/[slug]/page.tsx': page('slug'),
      'app/new/page.tsx': page('new'),
    });

    expect((await inputsOf(root, ['/sitemap.xml'])).files).toContain('app/new/page.tsx');
  });

  it('reruns a test of a page when a file changes that a require it builds from createRequire may load', async () => {
    const root = nextProject({
      'lib/load.cjs': "const { createRequire } = require('node:module');\nconst load = createRequire(__filename);\n\nmodule.exports = (name) => load('./' + name);\n",
      'lib/other.cjs': 'module.exports = 1;\n',
      'app/page.tsx': "import load from '../lib/load.cjs';\n\nexport default function Page() {\n  return <p>{load('other.cjs')}</p>;\n}\n",
      'app/about/page.tsx': page('about'),
    });

    expect((await inputsOf(root, ['/'])).files).toContain('app/about/page.tsx');
  });

  it('reruns a test of a page when a file it names by a URL relative to its module changes', async () => {
    const root = nextProject({
      'content/data.json': '{}\n',
      'app/page.tsx': "import { readFileSync } from 'node:fs';\n\nexport default function Page() {\n  return <p>{readFileSync(new URL('../content/data.json', import.meta.url), 'utf8')}</p>;\n}\n",
      'app/about/page.tsx': "import data from '../../content/data.json';\n\nexport default function Page() {\n  return <p>{JSON.stringify(data)}</p>;\n}\n",
    });

    expect((await inputsOf(root, ['/'])).files).toContain('content/data.json');
  });

  it('reruns a test of the page alone when a script it names by a URL relative to its module, through a computed property, changes', async () => {
    const root = nextProject({
      'lib/worker.js': "postMessage('ready');\n",
      'app/page.tsx': "export default function Page() {\n  return <p>{new URL('../lib/worker.js', import.meta['url']).href}</p>;\n}\n",
      'app/about/page.tsx': page('about'),
    });

    expect((await inputsOf(root, ['/'])).files).toContain('lib/worker.js');
    expect((await inputsOf(root, ['/about'])).files).not.toContain('lib/worker.js');
  });

  it('reruns a test of the page alone when a module it requires by an escaped name changes', async () => {
    const root = nextProject({
      'lib/label.ts': "export const label = 'home';\n",
      'app/page.tsx': "const { label } = \\u0072equire('../lib/label.ts');\n\nexport default function Page() {\n  return <p>{label}</p>;\n}\n",
      'app/about/page.tsx': page('about'),
    });

    expect((await inputsOf(root, ['/'])).files).toContain('lib/label.ts');
    expect((await inputsOf(root, ['/about'])).files).not.toContain('lib/label.ts');
  });

  it('keeps a test of one route when a file nothing imports names modules only at runtime or imports another route', async () => {
    const root = nextProject({
      'vite.tools.config.mts': "const migrations = new URL('../migrations/', import.meta.url);\n\nexport default { migrations, load: (name: string) => import(`./tools/${name}`) };\n",
      'scripts/seed.mjs': "import Page from '../app/settings/page.tsx';\n\nconsole.log(Page);\n",
      'app/page.tsx': page('home'),
      'app/settings/page.tsx': page('settings'),
    });

    const inputs = await inputsOf(root, ['/']);

    expect(inputs.files).toContain('vite.tools.config.mts');
    expect(inputs.files).toContain('scripts/seed.mjs');
    expect(inputs.files).not.toContain('app/settings/page.tsx');
  });

  it('reruns a test of a route when a file changes that a module an alias leads to imports, though only an installed package imports the alias', async () => {
    const root = nextProject({
      'next.config.mjs': "export default {\n  turbopack: { resolveAlias: { 'intl-config': './i18n/request.ts' } },\n};\n",
      'node_modules/intl-lib/package.json': JSON.stringify({ name: 'intl-lib', main: 'index.js' }),
      'node_modules/intl-lib/index.js': "export { default as config } from 'intl-config';\n",
      'i18n/request.ts': "import { formats } from '../lib/formats';\n\nexport default { formats };\n",
      'lib/formats.ts': 'export const formats = {};\n',
      'app/a/page.tsx': "import { config } from 'intl-lib';\n\nexport default function Page() {\n  return <p>{String(config)}</p>;\n}\n",
      'app/b/page.tsx': "import { formats } from '../../lib/formats';\n\nexport default function Page() {\n  return <p>{String(formats)}</p>;\n}\n",
    });

    const inputs = await inputsOf(root, ['/a']);

    expect(inputs.files).toContain('i18n/request.ts');
    expect(inputs.files).toContain('lib/formats.ts');
  });

  it('reruns a test of a rewritten route when a link the config reads leads elsewhere, to a file of the same content', async () => {
    const root = nextProject({
      'next.config.mjs': "import { readlinkSync } from 'node:fs';\n\nexport default {\n  async rewrites() {\n    return [{ source: '/old', destination: `/${readlinkSync(new URL('./target', import.meta.url))}` }];\n  },\n};\n",
      'one': 'same\n',
      'two': 'same\n',
      'app/one/page.tsx': page('one'),
      'app/two/page.tsx': page('two'),
    });
    symlinkSync('one', path.join(root, 'target'));

    expect((await inputsOf(root, ['/old'])).files).toContain('app/one/page.tsx');

    rmSync(path.join(root, 'target'));
    symlinkSync('two', path.join(root, 'target'));

    expect((await inputsOf(root, ['/old'])).files).toContain('app/two/page.tsx');
  });

  it('counts every route for an app whose webpack function throws on a config without the rules Next.js gives it', async () => {
    const root = nextProject({
      'next.config.mjs': "export default {\n  webpack(config) {\n    const fileLoaderRule = config.module.rules.find((rule) => rule.test?.test?.('.svg'));\n    config.module.rules.push({ test: /\\.svg$/i, issuer: fileLoaderRule.issuer, use: ['@svgr/webpack'] });\n    return config;\n  },\n};\n",
      'app/page.tsx': page('home'),
      'app/about/page.tsx': page('about'),
    });

    expect((await inputsOf(root, ['/'])).files).toContain('app/about/page.tsx');
  });

  it('counts every route for a page that imports a file URL naming no file here', async () => {
    const root = nextProject({
      'app/page.tsx': "import data from 'file://elsewhere/data.js';\n\nexport default function Page() {\n  return <p>{data}</p>;\n}\n",
      'app/about/page.tsx': page('about'),
    });

    expect((await inputsOf(root, ['/'])).files).toContain('app/about/page.tsx');
  });

  it('reruns a test when a module that a file under the directory of a dynamic import imports changes', async () => {
    const root = nextProject({
      'lib/strings.ts': "export const hello = 'hello';\n",
      'messages/en.ts': "export { hello } from '../lib/strings';\n",
      'messages/fr/extra.ts': 'export {};\n',
      'app/page.tsx': "export default async function Page({ lang }: { lang: string }) {\n  const messages = await import(`../messages/${lang}`);\n  return <p>{String(messages)}</p>;\n}\n",
      'app/other/page.tsx': page('other'),
    });

    expect((await inputsOf(root, ['/'])).files).toEqual(expect.arrayContaining(['messages/en.ts', 'messages/fr/extra.ts', 'lib/strings.ts']));
    expect((await inputsOf(root, ['/other'])).files).not.toContain('lib/strings.ts');
  });

  it('reruns a test when a file changes that a require.context filter matches by its name without extension or by its index file\'s directory', async () => {
    const root = nextProject({
      'widgets/button.tsx': 'export {};\n',
      'widgets/card/index.tsx': 'export {};\n',
      'widgets/other.tsx': 'export {};\n',
      'app/page.tsx': "const widgets = require.context('../widgets', true, /^\\.\\/(?:button|card)$/);\n\nexport default function Page() {\n  return <p>{widgets.keys().length}</p>;\n}\n",
      'app/other/page.tsx': "import '../../widgets/button';\nimport '../../widgets/card';\nimport '../../widgets/other';\n\nexport default function Page() {\n  return <p>other</p>;\n}\n",
    });

    const inputs = await inputsOf(root, ['/']);

    expect(inputs.files).toEqual(expect.arrayContaining(['widgets/button.tsx', 'widgets/card/index.tsx']));
    expect(inputs.files).not.toContain('widgets/other.tsx');
  });

  it('reruns a test when a file changes that the browser field of its package swaps in for a file a page imports by its path', async () => {
    const root = nextProject({
      'package.json': JSON.stringify({ dependencies: { next: '16.0.0' }, browser: { './lib/server.js': './lib/client.js' } }),
      'lib/server.js': 'export {};\n',
      'lib/client.js': 'export {};\n',
      'app/page.tsx': "import '../lib/server';\n\nexport default function Page() {\n  return null;\n}\n",
      'app/other/page.tsx': "import '../../lib/client';\n\nexport default function Page() {\n  return null;\n}\n",
    });

    expect((await inputsOf(root, ['/'])).files).toContain('lib/client.js');
  });

  it('does not rerun a test of one app when the package of another app changes whose page imports a file of it by its path', async () => {
    const root = nextProject({
      'web/next.config.mjs': 'export default {};\n',
      'web/app/page.tsx': page('home'),
      'other/package.json': JSON.stringify({ name: 'other' }),
      'other/next.config.mjs': 'export default {};\n',
      'other/widgets/button.ts': 'export {};\n',
      'other/app/page.tsx': "import '../widgets/button';\n\nexport default function Page() {\n  return null;\n}\n",
    });
    const env = { PATH: process.env.PATH ?? '' };
    const analysis = await analyze(root, 'nextjs', [path.join(root, '.e2e')], ['web', 'other'].map((app) => ({ root: path.join(root, app), env, scripts: [] })));
    const files = (app: string): string[] | string => {
      const inputs = analysis.inputs(TEST_FILE, [{ root: path.join(root, app), paths: ['/'] }]);
      return typeof inputs === 'string' ? inputs : [...inputs.shared.flatMap((set) => [...set]), ...inputs.files].map((file) => path.relative(realpathSync(root), file));
    };

    expect(files('other')).toContain('other/package.json');
    expect(files('web')).not.toContain('other/package.json');
  });

  it('reruns a test when a file that a require.context filter matches changes, and not for files it leaves out', async () => {
    const root = nextProject({
      'posts/one.post.ts': 'export {};\n',
      'posts/skip.ts': 'export {};\n',
      'posts/nested/two.post.ts': 'export {};\n',
      'app/page.tsx': "const posts = require.context('../posts', false, /\\.post\\.ts$/);\n\nexport default function Page() {\n  return <p>{posts.keys().length}</p>;\n}\n",
      'app/other/page.tsx': "import '../../posts/skip';\nimport '../../posts/nested/two.post';\n\nexport default function Page() {\n  return <p>other</p>;\n}\n",
    });

    const inputs = await inputsOf(root, ['/']);

    expect(inputs.files).toContain('posts/one.post.ts');
    expect(inputs.files).not.toContain('posts/skip.ts');
    expect(inputs.files).not.toContain('posts/nested/two.post.ts');
    expect((await inputsOf(root, ['/other'])).files).not.toContain('posts/one.post.ts');
  });

  it('reruns a test when a file that an import.meta.glob matches changes, and not for files it leaves out', async () => {
    const root = nextProject({
      'posts/one.ts': 'export {};\n',
      'posts/skip.ts': 'export {};\n',
      'posts/nested/two.ts': 'export {};\n',
      'app/page.tsx': "const posts = import.meta.glob(['../posts/**/*.ts', '!../posts/skip.ts'], { eager: true });\n\nexport default function Page() {\n  return <p>{Object.keys(posts).length}</p>;\n}\n",
      'app/other/page.tsx': "import '../../posts/skip';\n\nexport default function Page() {\n  return <p>other</p>;\n}\n",
    });

    const inputs = await inputsOf(root, ['/']);

    expect(inputs.files).toEqual(expect.arrayContaining(['posts/one.ts', 'posts/nested/two.ts']));
    expect(inputs.files).not.toContain('posts/skip.ts');
    expect((await inputsOf(root, ['/other'])).files).not.toContain('posts/one.ts');
  });

  it('reruns a test when a file under the tsconfig path directory of a dynamic import changes, and no other test', async () => {
    const root = nextProject({
      'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./*'] } } }),
      'locales/en.ts': 'export {};\n',
      'app/page.tsx': "export default async function Page({ lang }: { lang: string }) {\n  const messages = await import(`@/locales/${lang}`);\n  return <p>{String(messages)}</p>;\n}\n",
      'app/other/page.tsx': page('other'),
    });

    const inputs = await inputsOf(root, ['/']);

    expect(inputs.files).toContain('locales/en.ts');
    expect(inputs.files).not.toContain('app/other/page.tsx');
    expect((await inputsOf(root, ['/other'])).files).not.toContain('locales/en.ts');
  });

  it('reruns a test when a tsconfig with several path targets, or the module it resolves an import to, changes', async () => {
    const root = nextProject({
      'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*', './*'] } } }),
      'src/other.ts': 'export {};\n',
      'lib/util.ts': "export const util = 'util';\n",
      'app/page.tsx': "import { util } from '@/lib/util';\n\nexport default function Page() {\n  return <p>{util}</p>;\n}\n",
    });

    const inputs = await inputsOf(root, ['/']);

    expect(inputs.files).toEqual(expect.arrayContaining(['tsconfig.json', 'lib/util.ts']));
  });

  it('reruns a test when a module that an imported module re-exports changes', async () => {
    const root = nextProject({
      'lib/index.ts': "export { required } from './required';\nexport const foo = 'foo';\n",
      'lib/required.ts': 'export const required = 1;\n',
      'app/page.tsx': "import { foo } from '../lib';\n\nexport default function Page() {\n  return <p>{foo}</p>;\n}\n",
    });

    expect((await inputsOf(root, ['/'])).files).toContain('lib/required.ts');
  });

  it('reruns a test when a component that MDX content imports over several lines changes', async () => {
    const root = nextProject({
      'components/panel.tsx': 'export const Panel = () => <section>one</section>;\n',
      'content/intro.mdx': "# Intro\n\nimport {\n  Panel,\n} from '../components/panel';\n\n<Panel />\n",
      'app/page.tsx': "import Intro from '../content/intro.mdx';\n\nexport default function Page() {\n  return <Intro />;\n}\n",
      'app/other/page.tsx': PANEL_PAGE,
    });

    const inputs = await inputsOf(root, ['/']);

    expect(inputs.files).toContain('components/panel.tsx');
    expect(inputs.files).not.toContain('app/other/page.tsx');
  });

  it('reruns a test when a stylesheet a page imports changes', async () => {
    const root = nextProject({
      'app/page.css': '.title{color:red}\n',
      'app/page.tsx': "import './page.css';\n\n" + page('home'),
    });

    expect((await inputsOf(root, ['/'])).files).toContain('app/page.css');
  });

  it('reruns a test when a stylesheet its page composes from, takes a value from, or imports for reference changes', async () => {
    const root = nextProject({
      'app/page.module.css': ".title {\n  composes: base from './shared.module.css';\n}\n\n@value accent, muted from \"./values.css\";\n",
      'app/page.less': '@import (reference) "./mixins.less";\n',
      'app/page.tsx': "import styles from './page.module.css';\nimport './page.less';\n\nexport default function Page() {\n  return <p className={styles.title}>home</p>;\n}\n",
      'app/other/page.tsx': "import '../shared.module.css';\nimport '../values.css';\nimport '../mixins.less';\n\n" + page('other'),
      'app/shared.module.css': '.base {\n  color: red;\n}\n',
      'app/values.css': '@value accent: red;\n@value muted: gray;\n',
      'app/mixins.less': '.mixin() {\n  color: red;\n}\n',
    });

    const inputs = await inputsOf(root, ['/']);
    expect(inputs.files).toEqual(expect.arrayContaining(['app/shared.module.css', 'app/values.css', 'app/mixins.less']));
    expect(inputs.files).not.toContain('app/other/page.tsx');
  });

  it('reruns a test of a path no page serves when a not-found page in a route group or a nested segment changes, or the layout of its group', async () => {
    const root = nextProject({
      'app/(site)/layout.tsx': 'export default function Layout({ children }) {\n  return <html><body>{children}</body></html>;\n}\n',
      'app/(site)/not-found.tsx': page('missing'),
      'app/(site)/page.tsx': page('home'),
      'app/(site)/blog/not-found.tsx': page('no post'),
      'app/(site)/blog/[slug]/page.tsx': page('post'),
    });

    expect((await inputsOf(root, ['/missing'])).files).toEqual(expect.arrayContaining(['app/(site)/layout.tsx', 'app/(site)/not-found.tsx', 'app/(site)/blog/not-found.tsx']));
  });

  it('keeps no pass of a production build whose trace names no client assets of a page it serves', { timeout: 60_000 }, async () => {
    const root = nextProject({
      '.gitignore': 'node_modules\n.e2e\n.next\n',
      'app/layout.jsx': 'export default function Layout({ children }) {\n  return <html><body>{children}</body></html>;\n}\n',
      'app/page.jsx': page('home'),
    });

    for (const name of ['react', 'react-dom']) {
      symlinkSync(path.dirname(createRequire(path.join(NEXT, 'package.json')).resolve(`${name}/package.json`)), path.join(root, 'node_modules', name));
    }

    execFileSync(process.execPath, [path.join(NEXT, 'dist', 'bin', 'next'), 'build', '--webpack'], { cwd: root, stdio: 'ignore' });

    const inputs = async () => (await analyze(root, 'nextjs-build', [path.join(root, '.e2e')], [{ root, env: { PATH: process.env.PATH ?? '' }, scripts: [] }])).inputs(TEST_FILE, [{ root, paths: ['/'] }]);
    expect(typeof (await inputs())).toBe('object');

    const trace = path.join(root, '.next', 'server', 'app', 'page.js.nft.json');
    const traced = readFileSync(trace, 'utf8');
    writeFileSync(trace, JSON.stringify({ ...JSON.parse(traced), files: [] }));
    expect(await inputs()).toBe('the build names no client assets of app/page.js');
    writeFileSync(trace, traced);
    expect(typeof (await inputs())).toBe('object');
  });

  it('serves the same build output from two builds of the same sources, and another once a page holds other text', () => {
    /** The hash of the page a build with `buildId` wrote, holding `text`. */
    const hashOf = (buildId: string, text: string): string | undefined => {
      const root = tempDir();
      writeFiles(root, {
        '.next/BUILD_ID': buildId,
        '.next/server/app/index.html': `<script src="/_next/static/${buildId}/_buildManifest.js"></script><p>${text}</p><script>self.__next_f.push([1,"0:{\\"b\\":\\"${buildId}\\"}"])</script>`,
      });

      return NEXTJS_FRAMEWORKS['nextjs-build'].outputHash(path.join(root, '.next', 'server', 'app', 'index.html'));
    };

    expect(hashOf('one', 'home')).toBe(hashOf('two', 'home'));
    expect(hashOf('home', 'home')).not.toBe(hashOf('home', ''));
  });

  it('reruns a test of an app when a file is added to a package inside its root, or a name gains a newline', () => {
    const root = realpathSync(tempDir());
    const context = { root, top: root, rootInCheckout: '', apps: [path.join(root, 'web')], traits: frameworkTraits('nextjs'), env: {}, envKey: ENV_KEY };
    const list = (...listed: string[]): unknown => readRow(context, { at: Date.now(), clean: new Map(), listed: new Set(['package.json', 'web/app/[slug]/page.tsx', ...listed]), deleted: new Set(), algorithm: 'sha1', ignoredRoutes: [], nested: [] }, 'list:web');

    expect(list('web/app/new/package.json', 'web/app/new/page.tsx')).not.toEqual(list());
    expect(list('web/a\nb')).not.toEqual(list('web/a', 'web/b'));
  });

  it('reruns a test that imports a package when a package with no other file is added inside it', () => {
    const root = realpathSync(tempDir());
    const context = { root, top: root, rootInCheckout: '', apps: [], traits: frameworkTraits('nextjs'), env: {}, envKey: ENV_KEY };
    const list = (...listed: string[]): unknown => readRow(context, { at: Date.now(), clean: new Map(), listed: new Set(['package.json', 'packages/kit/package.json', 'packages/kit/index.ts', ...listed]), deleted: new Set(), algorithm: 'sha1', ignoredRoutes: [], nested: [] }, 'list:packages/kit');

    expect(list('packages/kit/sub/package.json')).not.toEqual(list());
  });

  it('reruns a test once the file a tracked link leads to changed, or a file Git is told not to check changed', async () => {
    const root = realpathSync(tempDir());
    runGit(root, 'init', '--quiet');
    writeFiles(root, { 'content/data.json': '{}\n', 'assumed.json': '{}\n', 'skipped.json': '{}\n' });
    symlinkSync('content/data.json', path.join(root, 'data.json'));
    runGit(root, 'add', '.');
    runGit(root, 'commit', '--quiet', '-m', 'files');
    runGit(root, 'update-index', '--assume-unchanged', 'assumed.json');
    runGit(root, 'update-index', '--skip-worktree', 'skipped.json');
    const context = { root, top: root, rootInCheckout: '', apps: [], traits: frameworkTraits('nextjs'), env: {}, envKey: ENV_KEY };
    const rows = async (): Promise<unknown[]> => {
      const snapshot = await takeSnapshot(root, []);
      return ['file:data.json', 'file:assumed.json', 'file:skipped.json'].map((key) => readRow(context, snapshot, key));
    };
    const before = await rows();

    writeFiles(root, { 'content/data.json': '{"changed":true}\n', 'assumed.json': '{"changed":true}\n', 'skipped.json': '{"changed":true}\n' });
    const after = await rows();

    expect(after.map((row, index) => row === before[index] || JSON.stringify(row) === JSON.stringify(before[index]))).toEqual([false, false, false]);
  });

  it('reruns a test once a link it read leads to another file, though that file holds the same', async () => {
    const root = realpathSync(tempDir());
    runGit(root, 'init', '--quiet');
    writeFiles(root, { 'one/data.json': '{}\n', 'two/data.json': '{}\n' });
    symlinkSync('one/data.json', path.join(root, 'data.json'));
    runGit(root, 'add', '.');
    runGit(root, 'commit', '--quiet', '-m', 'files');
    const context = { root, top: root, rootInCheckout: '', apps: [], traits: frameworkTraits('nextjs'), env: {}, envKey: ENV_KEY };
    const before = readRow(context, await takeSnapshot(root, []), 'file:data.json');

    rmSync(path.join(root, 'data.json'));
    symlinkSync('two/data.json', path.join(root, 'data.json'));
    const after = readRow(context, await takeSnapshot(root, []), 'file:data.json');

    expect(after).not.toEqual(before);
  });

  it('keeps no pass that read a file through a link once the file is removed during the run, and keeps one whose link leads nowhere throughout', () => {
    const root = realpathSync(tempDir());
    writeFiles(root, { 'content/data.json': '{}\n', 'other/kept.json': '{}\n' });
    mkdirSync(path.join(root, 'links'));
    symlinkSync('../content/data.json', path.join(root, 'links', 'data.json'));
    symlinkSync('../other/missing.json', path.join(root, 'links', 'nowhere.json'));
    const context = { root, top: root, rootInCheckout: '', apps: [], traits: frameworkTraits('nextjs'), env: {}, envKey: ENV_KEY };

    // Past the time within which a path changed before the run started counts as changed during it.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    const start: Snapshot = { at: Date.now(), clean: new Map(), listed: new Set(['links/data.json', 'links/nowhere.json']), deleted: new Set(), algorithm: 'sha1', ignoredRoutes: [], nested: [] };

    rmSync(path.join(root, 'content', 'data.json'));

    expect(heldSince(context, start, ['file:links/data.json', 'a'.repeat(40)])).toBe(false);
    expect(heldSince(context, start, ['file:links/nowhere.json', 'a'.repeat(40)])).toBe(true);
  });

  it('keeps no build output it cannot read, such as one of a build with no id', () => {
    const root = realpathSync(tempDir());
    writeFiles(root, { '.next/prerender-manifest.json': '{}' });
    const context = { root, top: root, rootInCheckout: '', apps: [], traits: frameworkTraits('nextjs-build'), env: {}, envKey: ENV_KEY };
    const snapshot: Snapshot = { at: Date.now(), clean: new Map(), listed: new Set(), deleted: new Set(), algorithm: 'sha1', ignoredRoutes: [], nested: [] };

    expect(readRow(context, snapshot, 'output:.next/prerender-manifest.json')).toBe('.next/prerender-manifest.json cannot be read as build output');
  });

  it('serves the same prerender manifest once only the HTML of one prerendered page changed', () => {
    /** The hash of the prerender manifest of a build whose page `/b` has `size` bytes of HTML. */
    const hashOf = (size: number): string | undefined => {
      const root = tempDir();
      writeFiles(root, { '.next/BUILD_ID': 'stable', '.next/prerender-manifest.json': JSON.stringify({ version: 4, routes: { '/b': { htmlSize: size, initialRevalidateSeconds: false } }, dynamicRoutes: {}, notFoundRoutes: [], preview: {} }) });

      return NEXTJS_FRAMEWORKS['nextjs-build'].outputHash(path.join(root, '.next', 'prerender-manifest.json'));
    };

    expect(hashOf(100)).toBe(hashOf(200));
  });

  it('serves another build output once a route handler answers with a field that held the build id', () => {
    /** The hash of the route handler body a build with the id `stable` wrote. */
    const hashOf = (body: string): string | undefined => {
      const root = tempDir();
      writeFiles(root, { '.next/BUILD_ID': 'stable', '.next/server/app/api.body': body });

      return NEXTJS_FRAMEWORKS['nextjs-build'].outputHash(path.join(root, '.next', 'server', 'app', 'api.body'));
    };

    expect(hashOf('{"b":"stable"}')).not.toBe(hashOf('{"b":""}'));
    expect(hashOf('{"href":"/data/stable/cart"}')).not.toBe(hashOf('{"href":"/data//cart"}'));
  });

  it('runs every test of an app with a page Git ignores, such as a generated one', async () => {
    const root = nextProject({
      '.gitignore': 'node_modules\n.e2e\napp/generated\n',
      'app/page.tsx': page('home'),
      'app/generated/page.tsx': page('generated'),
    });

    await expect(inputsOf(root, ['/generated'])).rejects.toThrow('Git ignores app/generated/page.tsx, so the routes it may add are not known');
  });

  it('rejects an app root with no app or pages directory', async () => {
    const root = nextProject({ 'web/app/page.tsx': page('home') });

    await expect(analyze(root, 'nextjs', [], [{ root, env: undefined, scripts: [] }])).rejects.toThrow('the app root . has no app, src/app, pages, or src/pages directory');
  });
  it('reruns a test of a route that imports a workspace package by a main field without ./, or a subpath its browser field maps', async () => {
    const root = kitProject(
      { main: 'dist/index.js', browser: { './dist/sub.js': './dist/sub-browser.js' } },
      {
        'packages/kit/dist/sub.js': 'export const sub = 1;\n',
        'packages/kit/dist/sub-browser.js': 'export const sub = 2;\n',
        'apps/web/app/page.tsx': "import { kit } from 'kit';\nimport { sub } from 'kit/dist/sub';\n\nexport default function Page() {\n  return <p>{kit + sub}</p>;\n}\n",
      },
    );
    const inputs = await kitInputs(root);

    expect(inputs).toEqual(expect.arrayContaining(['packages/kit/dist/index.js', 'packages/kit/dist/chunk.js', 'packages/kit/dist/sub.js', 'packages/kit/dist/sub-browser.js']));
    expect(inputs).not.toContain('apps/web/app/other/page.tsx');
  });

  it('reruns a test of a route that imports a workspace package when an export target that is missing appears, and keeps the targets that resolve', async () => {
    const root = kitProject({ exports: { browser: './dist/missing.js', default: './dist/index.js' } }, {});
    const inputs = await kitInputs(root);

    expect(inputs).toEqual(expect.arrayContaining(['packages/kit/dist/index.js', 'packages/kit/dist/missing.js']));
    expect(inputs).not.toContain('apps/web/app/other/page.tsx');
  });

  it('reruns a test of a route that imports a workspace package by its sources when its build is missing', async () => {
    const root = kitProject(
      { exports: { source: './src/index.ts', default: './dist/index.js' } },
      { 'apps/web/next.config.mjs': "export default {\n  webpack(config) {\n    config.resolve.conditionNames = ['source', '...'];\n    return config;\n  },\n};\n" },
    );
    rmSync(path.join(root, 'packages', 'kit', 'dist'), { recursive: true });
    const inputs = await kitInputs(root);

    expect(inputs).toEqual(expect.arrayContaining(['packages/kit/src/index.ts', 'apps/web/components/panel.tsx', 'packages/kit/dist/index.js']));
    expect(inputs).not.toContain('apps/web/app/other/page.tsx');
  });

  it('reruns a test of a route that imports a package linked into node_modules from outside the workspace when the file its module field names changes', async () => {
    const root = kitProject({ exports: './dist/index.js' }, {
      'vendor/widget/package.json': JSON.stringify({ name: 'widget', main: './cjs.js', module: './esm.js' }),
      'vendor/widget/cjs.js': 'exports.widget = 1;\n',
      'vendor/widget/esm.js': 'export const widget = 1;\n',
      'apps/web/app/page.tsx': "import { widget } from 'widget';\n\nexport default function Page() {\n  return <p>{widget}</p>;\n}\n",
    });
    symlinkSync(path.join(root, 'vendor', 'widget'), path.join(root, 'node_modules', 'widget'));
    const inputs = await kitInputs(root);

    expect(inputs).toEqual(expect.arrayContaining(['vendor/widget/package.json', 'vendor/widget/esm.js', 'vendor/widget/cjs.js']));
    expect(inputs).not.toContain('apps/web/app/other/page.tsx');
  });

  it('reruns a test of a route that imports a workspace package when a file its imports map names for any condition changes', async () => {
    const root = kitProject(
      { exports: './src/index.ts', imports: { '#impl': { 'react-server': './src/server.ts', default: './src/client' } } },
      {
        'packages/kit/src/index.ts': "export { kit } from '#impl';\n",
        'packages/kit/src/client.ts': 'export const kit = 1;\n',
        'packages/kit/src/server.ts': 'export const kit = 2;\n',
      },
    );
    const inputs = await kitInputs(root);

    expect(inputs).toEqual(expect.arrayContaining(['packages/kit/src/index.ts', 'packages/kit/src/client.ts', 'packages/kit/src/server.ts']));
    expect(inputs).not.toContain('apps/web/app/other/page.tsx');
  });

  it('reruns a test of a route that imports a workspace package when the file its main names changes, and not only the one its browser field names', async () => {
    const root = kitProject(
      { main: './src/node', browser: './src/browser.ts' },
      {
        'packages/kit/src/node.ts': 'export const kit = 1;\n',
        'packages/kit/src/browser.ts': 'export const kit = 2;\n',
      },
    );
    const inputs = await kitInputs(root);

    expect(inputs).toEqual(expect.arrayContaining(['packages/kit/package.json', 'packages/kit/src/node.ts', 'packages/kit/src/browser.ts']));
    expect(inputs).not.toContain('apps/web/app/other/page.tsx');
  });

  it('keeps no pass of a test whose route loads a module named only at runtime from a build Git does not list', async () => {
    const root = kitProject({ exports: './dist/index.js' }, { 'packages/kit/dist/index.js': "const name = globalThis.name;\nmodule.exports = require('./' + name + '.js');\n" });

    await expect(kitInputs(root)).rejects.toThrow('packages/kit/dist/index.js, which Git does not list, loads a module named only at runtime');
  });

  it('reruns a test of a route that imports a workspace package when the file a condition one compiler adds picks changes', async () => {
    const root = kitProject(
      { exports: { client: './src/client.ts', server: './src/server.ts', default: './dist/index.js' } },
      {
        'packages/kit/src/client.ts': 'export const kit = 1;\n',
        'packages/kit/src/server.ts': 'export const kit = 2;\n',
        'apps/web/next.config.mjs': "export default {\n  webpack(config, { isServer }) {\n    config.resolve.conditionNames = [isServer ? 'server' : 'client', '...'];\n    return config;\n  },\n};\n",
      },
    );

    expect(await kitInputs(root)).toEqual(expect.arrayContaining(['packages/kit/src/client.ts', 'packages/kit/src/server.ts']));
  });

  it('reruns a test of a route when the target of an app tsconfig path that a workspace package imports changes', async () => {
    const root = kitProject(
      { exports: './src/index.ts' },
      {
        'packages/kit/src/index.ts': "export { widget as kit } from 'widget';\n",
        'apps/web/tsconfig.json': JSON.stringify({ compilerOptions: { paths: { widget: ['./lib/widget.ts'] } } }),
        'apps/web/lib/widget.ts': 'export const widget = 1;\n',
      },
    );
    const inputs = await kitInputs(root);

    expect(inputs).toContain('apps/web/lib/widget.ts');
    expect(inputs).not.toContain('apps/web/app/other/page.tsx');
  });

  it('runs every test of an app whose page builds a URL to a file beside it at runtime', async () => {
    const root = nextProject({
      'app/page.tsx': 'const url = new URL(`./assets/${globalThis.name}.svg`, import.meta.url);\n\nexport default function Page() {\n  return <p>{url.href}</p>;\n}\n',
      'app/other/page.tsx': page('other'),
    });

    expect((await inputsOf(root, ['/'])).files).toContain('app/other/page.tsx');
  });

  it('counts every route for a page that resolves a file with require.resolve', async () => {
    const root = nextProject({
      'app/page.tsx': "const data = require.resolve('../lib/data.json');\n\nexport default function Page() {\n  return <p>{data}</p>;\n}\n",
      'app/other/page.tsx': page('other'),
      'lib/data.json': '{"name":"one"}\n',
    });

    expect((await inputsOf(root, ['/'])).files).toEqual(expect.arrayContaining(['lib/data.json', 'app/other/page.tsx']));
  });
  it('reruns a test of an MDX page when a module it imports right after its frontmatter changes', async () => {
    const root = nextProject({
      'next.config.mjs': "export default {\n  pageExtensions: ['tsx', 'mdx'],\n};\n",
      'app/blog/page.mdx': "---\ntitle: Blog\n---\nimport { Note } from '../../components/note';\n\n<Note />\n",
      'app/other/page.tsx': "import { Note } from '../../components/note';\n\nexport default function Page() {\n  return <Note />;\n}\n",
      'components/note.tsx': 'export const Note = () => <aside>one</aside>;\n',
    });

    expect((await inputsOf(root, ['/blog'])).files).toContain('components/note.tsx');
  });

  it('reruns every test of an app under src/ when a module the root mdx-components file imports changes', async () => {
    const root = nextProject({
      'src/app/page.tsx': page('home'),
      'src/app/other/page.tsx': "import { Note } from '../../../components/note';\n\nexport default function Page() {\n  return <Note />;\n}\n",
      'mdx-components.tsx': "import { Note } from './components/note';\n\nexport function useMDXComponents() {\n  return { Note };\n}\n",
      'components/note.tsx': 'export const Note = () => <aside>one</aside>;\n',
    });

    expect((await inputsOf(root, ['/'])).files).toContain('components/note.tsx');
  });

  it('reruns every test of an app when a document in the project root changes, which a page may read', async () => {
    const root = nextProject({ 'app/page.tsx': page('home'), 'CHANGELOG.md': '# One\n' });

    expect((await inputsOf(root, ['/'])).files).toContain('CHANGELOG.md');
  });

  it('follows a tsconfig path whose key starts with e2e to the project file it names', async () => {
    const root = nextProject({
      'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { 'e2e/*': ['./support/*'] } } }),
      [TEST_FILE]: "import { help } from 'e2e/helpers';\n\nexport { help };\n",
      'support/helpers.ts': "export { data as help } from '../lib/data';\n",
      'lib/data.ts': 'export const data = 1;\n',
      'app/page.tsx': page('home'),
      'app/other/page.tsx': "import { data } from '../../lib/data';\n\nexport default function Page() {\n  return <p>{data}</p>;\n}\n",
    });

    expect((await inputsOf(root, ['/'])).files).toEqual(expect.arrayContaining(['support/helpers.ts', 'lib/data.ts']));
  });

  it('reruns a test of a path that middleware may rewrite to any page when the prerendered response of another page changes', { timeout: 120_000 }, async () => {
    const root = nextProject({
      '.gitignore': 'node_modules\n.e2e\n.next\n',
      'app/layout.jsx': 'export default function Layout({ children }) {\n  return <html><body>{children}</body></html>;\n}\n',
      'app/page.jsx': page('home'),
      'app/about/page.jsx': page('about'),
      'middleware.js': "import { NextResponse } from 'next/server';\n\nexport function middleware(request) {\n  return NextResponse.rewrite(new URL(request.nextUrl.searchParams.get('to') ?? '/', request.url));\n}\n",
    });

    for (const name of ['react', 'react-dom']) {
      symlinkSync(path.dirname(createRequire(path.join(NEXT, 'package.json')).resolve(`${name}/package.json`)), path.join(root, 'node_modules', name));
    }

    execFileSync(process.execPath, [path.join(NEXT, 'dist', 'bin', 'next'), 'build', '--webpack'], { cwd: root, stdio: 'ignore' });

    const inputs = (await analyze(root, 'nextjs-build', [path.join(root, '.e2e')], [{ root, env: { PATH: process.env.PATH ?? '' }, scripts: [] }])).inputs(TEST_FILE, [{ root, paths: ['/'] }]);

    expect(typeof inputs === 'string' ? inputs : inputs.outputs.map((file) => path.relative(realpathSync(path.join(root, '.next')), file))).toEqual(expect.arrayContaining(['server/app/about.html', 'server/app/about.rsc']));
  });

  it('reruns a test of an Edge page or an app with Edge middleware when the build of either changes', { timeout: 120_000 }, async () => {
    const root = nextProject({
      '.gitignore': 'node_modules\n.e2e\n.next\n',
      'app/layout.jsx': 'export default function Layout({ children }) {\n  return <html><body>{children}</body></html>;\n}\n',
      'app/page.jsx': `export const runtime = 'edge';\n\n${page('home')}`,
      'middleware.js': "export function middleware() {}\n\nexport const config = { matcher: '/' };\n",
    });

    for (const name of ['react', 'react-dom']) {
      symlinkSync(path.dirname(createRequire(path.join(NEXT, 'package.json')).resolve(`${name}/package.json`)), path.join(root, 'node_modules', name));
    }

    execFileSync(process.execPath, [path.join(NEXT, 'dist', 'bin', 'next'), 'build', '--webpack'], { cwd: root, stdio: 'ignore' });

    const manifest: { middleware: Record<string, { files: string[] }>; functions: Record<string, { files: string[] }> } = JSON.parse(readFileSync(path.join(root, '.next', 'server', 'middleware-manifest.json'), 'utf8'));
    const built = [...Object.values(manifest.middleware), ...Object.values(manifest.functions)].flatMap((entry) => entry.files);
    const inputs = (await analyze(root, 'nextjs-build', [path.join(root, '.e2e')], [{ root, env: { PATH: process.env.PATH ?? '' }, scripts: [] }])).inputs(TEST_FILE, [{ root, paths: ['/'] }]);

    expect(Object.keys(manifest.functions)).not.toEqual([]);
    expect(typeof inputs === 'string' ? inputs : inputs.outputs.map((file) => path.relative(realpathSync(path.join(root, '.next')), file))).toEqual(expect.arrayContaining(built));
  });

  it.each(['[::]', '[::ffff:127.0.0.1]'])('reruns a test of a path a rewrite sends to %s when a route of another app changes', async (host) => {
    const root = nextProject({
      'next.config.mjs': `export default {\n  async rewrites() {\n    return [{ source: '/proxy', destination: 'http://${host}:4000/ping' }];\n  },\n};\n`,
      'app/page.tsx': page('home'),
      'api/next.config.mjs': 'export default {};\n',
      'api/app/ping/route.ts': "export function GET() {\n  return new Response('pong');\n}\n",
    });
    const env = { PATH: process.env.PATH ?? '' };
    const analysis = await analyze(root, 'nextjs', [path.join(root, '.e2e')], [{ root, env, scripts: [] }, { root: path.join(root, 'api'), env, scripts: [] }]);
    const inputs = analysis.inputs(TEST_FILE, [{ root, paths: ['/proxy'] }]);

    expect(typeof inputs === 'string' ? inputs : [...inputs.shared.flatMap((files) => [...files]), ...inputs.files].map((file) => path.relative(realpathSync(root), file))).toContain('api/app/ping/route.ts');
  });

  it('reruns a test of a path no route of a second app serves when that app\'s config changes', async () => {
    const root = nextProject({
      'app/page.tsx': page('home'),
      'api/next.config.mjs': 'export default {};\n',
      'api/app/ping/route.ts': "export function GET() {\n  return new Response('pong');\n}\n",
    });
    const env = { PATH: process.env.PATH ?? '' };
    const analysis = await analyze(root, 'nextjs', [path.join(root, '.e2e')], [{ root, env, scripts: [] }, { root: path.join(root, 'api'), env, scripts: [] }]);
    const files = (paths: readonly string[]): string[] | string => {
      const inputs = analysis.inputs(TEST_FILE, [{ root, paths: ['/'] }, { root: path.join(root, 'api'), paths }]);
      return typeof inputs === 'string' ? inputs : [...inputs.shared.flatMap((set) => [...set]), ...inputs.files].map((file) => path.relative(realpathSync(root), file));
    };

    expect(files(['/missing'])).toContain('api/next.config.mjs');
    expect(files(['/_next/static/chunks/main.js'])).not.toContain('api/next.config.mjs');
  });

  it('reruns a test when a module changes that an image loader or a cache handler the config names imports', async () => {
    const root = nextProject({
      'next.config.mjs': "import { fileURLToPath } from 'node:url';\n\nexport default {\n  images: { loader: 'custom', loaderFile: './lib/loader.js' },\n  cacheHandler: fileURLToPath(new URL('./lib/handler.mjs', import.meta.url)),\n  cacheHandlers: { remote: fileURLToPath(new URL('./lib/remote.mjs', import.meta.url)) },\n};\n",
      'lib/loader.js': "import { base } from './loader-base.js';\n\nexport default function loader({ src }) {\n  return base + src;\n}\n",
      'lib/loader-base.js': "export const base = '';\n",
      'lib/handler.mjs': "import { store } from './handler-base.mjs';\n\nexport default class Handler {\n  get() {\n    return store;\n  }\n}\n",
      'lib/handler-base.mjs': 'export const store = null;\n',
      'lib/remote.mjs': "import { remote } from './remote-base.mjs';\n\nexport default remote;\n",
      'lib/remote-base.mjs': 'export const remote = {};\n',
      'app/page.tsx': page('home'),
      'app/other/page.tsx': "import '../../lib/loader';\nimport '../../lib/loader-base';\nimport '../../lib/handler.mjs';\nimport '../../lib/handler-base.mjs';\nimport '../../lib/remote.mjs';\nimport '../../lib/remote-base.mjs';\n\nexport default function Page() {\n  return <p>other</p>;\n}\n",
    });

    expect((await inputsOf(root, ['/'])).files).toEqual(expect.arrayContaining(['lib/loader-base.js', 'lib/handler-base.mjs', 'lib/remote-base.mjs']));
  });

  it('reruns a test of a path the middleware runs for only once decoded when a page the middleware may rewrite it to changes', async () => {
    const root = nextProject({
      'middleware.ts': "import { NextResponse } from 'next/server';\n\nexport const config = { matcher: '/shop' };\n\nexport function middleware(request) {\n  return NextResponse.rewrite(new URL('/promo', request.url));\n}\n",
      'app/page.tsx': page('home'),
      'app/shop/page.tsx': page('shop'),
      'app/promo/page.tsx': page('promo'),
    });

    expect((await inputsOf(root, ['/%73hop'])).files).toContain('app/promo/page.tsx');
    expect((await inputsOf(root, ['/'])).files).not.toContain('app/promo/page.tsx');
  });

  it('reruns a test when the build of the instrumentation hook changes, and keeps none once the hook and the build disagree', { timeout: 120_000 }, async () => {
    const root = nextProject({
      '.gitignore': 'node_modules\n.e2e\n.next\n',
      'app/layout.jsx': 'export default function Layout({ children }) {\n  return <html><body>{children}</body></html>;\n}\n',
      'app/page.jsx': page('home'),
      'instrumentation.js': 'export function register() {}\n',
    });

    for (const name of ['react', 'react-dom']) {
      symlinkSync(path.dirname(createRequire(path.join(NEXT, 'package.json')).resolve(`${name}/package.json`)), path.join(root, 'node_modules', name));
    }

    execFileSync(process.execPath, [path.join(NEXT, 'dist', 'bin', 'next'), 'build', '--webpack'], { cwd: root, stdio: 'ignore' });

    const app = [{ root, env: { PATH: process.env.PATH ?? '' }, scripts: [] }];
    const inputs = (await analyze(root, 'nextjs-build', [path.join(root, '.e2e')], app)).inputs(TEST_FILE, [{ root, paths: ['/'] }]);

    expect(typeof inputs === 'string' ? inputs : inputs.outputs.map((file) => path.relative(realpathSync(path.join(root, '.next')), file))).toContain('server/instrumentation.js');

    rmSync(path.join(root, 'instrumentation.js'));
    await expect(analyze(root, 'nextjs-build', [path.join(root, '.e2e')], app)).rejects.toThrow('the build has an instrumentation hook, and the app has no instrumentation file');
  });

  it('reruns a test of a path the middleware does not run for when its matcher changes, though what it imports is not known', async () => {
    const root = nextProject({
      'middleware.ts': "import { NextResponse } from 'next/server';\n\nconst helper = require(process.env.HELPER ?? './lib/helper');\n\nexport const config = { matcher: '/other' };\n\nexport function middleware() {\n  return NextResponse.next(helper);\n}\n",
      'lib/helper.ts': 'export {};\n',
      'app/page.tsx': page('home'),
    });

    expect((await inputsOf(root, ['/'])).files).toContain('middleware.ts');
  });

  it.each([
    ['a middleware file', 'middleware.ts', 'middleware.ts'],
    ['an instrumentation file', 'instrumentation.ts', 'instrumentation.ts'],
    ['a link to a page', 'app/linked', 'app/linked/page.tsx'],
  ])('runs every test of an app with %s Git ignores', async (_case, ignored, file) => {
    const root = nextProject({ '.gitignore': `node_modules\n.e2e\n${ignored}\n`, 'app/page.tsx': page('home'), 'lib/module.ts': 'export function register() {}\n' });

    if (file.endsWith('/page.tsx')) {
      mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
      symlinkSync(path.join(root, 'app', 'page.tsx'), path.join(root, file));
    } else {
      writeFiles(root, { [file]: "export { register } from './lib/module';\n" });
    }

    await expect(inputsOf(root, ['/'])).rejects.toThrow(`Git ignores ${file}, so the routes it may add are not known`);
  });

  it('reruns a test of a route that imports a workspace package by an imports entry of the app when a file the package exports for another condition changes', async () => {
    const root = kitProject(
      { exports: { 'react-server': './src/server.ts', default: './src/index.ts' } },
      {
        'apps/web/package.json': JSON.stringify({ dependencies: { next: '16.0.0', kit: '*' }, imports: { '#kit': 'kit' } }),
        'apps/web/app/page.tsx': "import { kit } from '#kit';\n\nexport default function Page() {\n  return <p>{kit}</p>;\n}\n",
        'packages/kit/src/index.ts': 'export const kit = 1;\n',
        'packages/kit/src/server.ts': 'export const kit = 2;\n',
      },
    );

    expect(await kitInputs(root)).toEqual(expect.arrayContaining(['packages/kit/package.json', 'packages/kit/src/index.ts', 'packages/kit/src/server.ts']));
  });

  it('reruns a test of a route that imports by an imports entry of the app, which leads to a missing package for one condition, when any file of the app changes', async () => {
    const root = nextProject({
      'package.json': JSON.stringify({ dependencies: { next: '16.0.0' }, imports: { '#ui': { 'react-server': 'ui-kit', default: './components/button.tsx' } } }),
      'components/button.tsx': 'export const Button = () => <button>one</button>;\n',
      'app/page.tsx': "import { Button } from '#ui';\n\nexport default function Page() {\n  return <Button />;\n}\n",
      'app/other/page.tsx': page('other'),
    });

    expect((await inputsOf(root, ['/'])).files).toEqual(expect.arrayContaining(['components/button.tsx', 'app/other/page.tsx']));
  });

  it('reruns a test of a route that imports a folder when a module changes that the main file of its package.json imports, which Node loads in place of its module file', async () => {
    const root = nextProject({
      'lib/package.json': JSON.stringify({ main: 'default.js', module: 'default.esm.js' }),
      'lib/default.js': "module.exports = require('../components/label.js');\n",
      'lib/default.esm.js': 'export const label = 1;\n',
      'components/label.js': 'exports.label = 1;\n',
      'app/page.tsx': "import { label } from '../lib';\n\nexport default function Page() {\n  return <p>{label}</p>;\n}\n",
      'app/other/page.tsx': "import { label } from '../../components/label.js';\n\nexport default function Page() {\n  return <p>{label}</p>;\n}\n",
    });

    expect((await inputsOf(root, ['/'])).files).toContain('components/label.js');
  });

  it.each([['/'], ['/icon1']])('reruns a test of %s when a module changes that a numbered icon imports', async (pathname) => {
    const root = nextProject({
      'app/layout.tsx': 'export default function Layout({ children }) {\n  return children;\n}\n',
      'app/page.tsx': page('home'),
      'app/icon1.tsx': "import { brand } from '../lib/brand';\n\nexport default function Icon() {\n  return brand;\n}\n",
      'app/about/page.tsx': "import { brand } from '../../lib/brand';\n\nexport default function Page() {\n  return <p>{brand}</p>;\n}\n",
      'lib/brand.ts': "export const brand = 'one';\n",
    });

    expect((await inputsOf(root, [pathname])).files).toContain('lib/brand.ts');
  });

  it('reruns a test of a data request for a nested index path when the dynamic page that serves it changes', async () => {
    const root = nextProject({ 'pages/blog/index.tsx': page('blog'), 'pages/blog/[slug].tsx': page('post') });

    expect((await inputsOf(root, ['/_next/data/build/blog/index.json'])).files).toContain('pages/blog/[slug].tsx');
  });

  it('reruns a test of an app whose command runs a script Git ignores, named without its extension, when a module the script imports changes', async () => {
    const root = nextProject({ '.gitignore': 'node_modules\n.e2e\nserver.js\n', 'app/page.tsx': page('home'), 'server.js': "import './lib/serve.js';\n", 'lib/serve.js': 'export {};\n' });
    const analysis = await analyze(root, 'nextjs', [path.join(root, '.e2e')], [{ root, env: { PATH: process.env.PATH ?? '' }, scripts: [path.join(root, 'server')] }]);
    const inputs = analysis.inputs(TEST_FILE, [{ root, paths: ['/'] }]);

    expect(typeof inputs === 'string' ? inputs : [...inputs.shared.flatMap((files) => [...files]), ...inputs.files].map((file) => path.relative(realpathSync(root), file))).toEqual(expect.arrayContaining(['server.js', 'lib/serve.js']));
  });

  it('reruns a test of a route when the middleware rewrites by a name it spells with an escape', async () => {
    const root = nextProject({
      'middleware.ts': "import { NextResponse } from 'next/server';\n\nexport function middleware(request) {\n  return NextResponse.re\\u0077rite(new URL('/new', request.url));\n}\n",
      'app/old/page.tsx': page('old'),
      'app/new/page.tsx': page('new'),
    });

    expect((await inputsOf(root, ['/old'])).files).toContain('app/new/page.tsx');
  });

  it('reruns a test of a page when a module it imports only types from, each marked inside the braces, changes, and not for one it imports with import type', async () => {
    const root = nextProject({
      'app/page.tsx': "import { type Side } from '../lib/side';\nimport type { Shape } from '../lib/shape';\n\nexport default function Page() {\n  return null;\n}\n",
      'lib/side.ts': "globalThis.side = true;\n\nexport type Side = string;\n",
      'lib/shape.ts': 'export type Shape = string;\n',
      'app/other/page.tsx': "import '../../lib/side';\nimport '../../lib/shape';\n\nexport default function Page() {\n  return null;\n}\n",
    });
    const { files } = await inputsOf(root, ['/']);

    expect(files).toContain('lib/side.ts');
    expect(files).not.toContain('lib/shape.ts');
  });

  it('keeps no pass that read a file through links once a link on the way leads elsewhere during the run, to a file of the same content', () => {
    const root = realpathSync(tempDir());
    writeFiles(root, { 'content/one.json': '{}\n', 'content/two.json': '{}\n' });
    mkdirSync(path.join(root, 'links'));
    symlinkSync('../content/one.json', path.join(root, 'links', 'b.json'));
    symlinkSync('b.json', path.join(root, 'links', 'a.json'));
    const context = { root, top: root, rootInCheckout: '', apps: [], traits: frameworkTraits('nextjs'), env: {}, envKey: ENV_KEY };

    // Past the time within which a path changed before the run started counts as changed during it.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    const start: Snapshot = { at: Date.now(), clean: new Map(), listed: new Set(['links/a.json', 'links/b.json']), deleted: new Set(), algorithm: 'sha1', ignoredRoutes: [], nested: [] };

    rmSync(path.join(root, 'links', 'b.json'));
    symlinkSync('../content/two.json', path.join(root, 'links', 'b.json'));

    expect(heldSince(context, start, ['file:links/a.json', 'a'.repeat(40)])).toBe(false);
  });

  it('keeps no pass of an app once a route file Git ignores changed during the run through a link to it', () => {
    const root = realpathSync(tempDir());
    writeFiles(root, { 'generated/page.tsx': page('one'), 'app/page.tsx': page('home') });
    mkdirSync(path.join(root, 'app', 'generated'));
    symlinkSync('../../generated/page.tsx', path.join(root, 'app', 'generated', 'page.tsx'));
    const context = { root, top: root, rootInCheckout: '', apps: [root], traits: frameworkTraits('nextjs'), env: {}, envKey: ENV_KEY };

    // Past the time within which a path changed before the run started counts as changed during it.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    const start: Snapshot = { at: Date.now(), clean: new Map(), listed: new Set(['app/page.tsx', 'generated/page.tsx']), deleted: new Set(), algorithm: 'sha1', ignoredRoutes: ['app/generated/page.tsx'], nested: [] };

    writeFileSync(path.join(root, 'generated', 'page.tsx'), page('two'));
    const end = readRow(context, start, 'routes:.');

    expect(typeof end === 'string' ? end : heldSince(context, start, end)).toBe(false);
  });

  it.each([
    ['a clone Git does not track', (root: string) => {
      writeFiles(root, { 'vendor/lib/index.ts': 'export const lib = 1;\n' });
      runGit(path.join(root, 'vendor', 'lib'), 'init', '--quiet');
    }],
    ['a submodule', (root: string) => {
      mkdirSync(path.join(root, 'vendor', 'lib'), { recursive: true });
      runGit(root, 'update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},vendor/lib`);
    }],
  ])('runs every test of a project that holds a Git repository of its own, as %s, whose files Git does not list', async (_case, add) => {
    const root = nextProject({ 'app/page.tsx': page('home') });

    add(root);

    await expect(inputsOf(root, ['/'])).rejects.toThrow('vendor/lib is a Git repository of its own');
  });

  it('runs every test of an app whose next.config Git ignores', async () => {
    const root = nextProject({ '.gitignore': 'node_modules\n.e2e\nnext.config.mjs\n', 'next.config.mjs': "export default { basePath: '/docs' };\n", 'app/page.tsx': page('home') });

    await expect(inputsOf(root, ['/'])).rejects.toThrow('Git ignores next.config.mjs, so the config of the app is not known');
  });

  it.each([
    ['a next.config', (root: string) => writeFiles(root, { 'next.config.mjs': "export default { basePath: '/docs' };\n" })],
    ['a link to a folder of pages', (root: string) => symlinkSync('../content', path.join(root, 'app', 'alias'))],
  ])('reruns every test of an app once %s Git ignores appears', async (_case, add) => {
    const root = realpathSync(nextProject({ '.gitignore': 'node_modules\n.e2e\nnext.config.mjs\napp/alias\n', 'app/page.tsx': page('home'), 'content/page.tsx': page('content') }));
    const context = { root, top: root, rootInCheckout: '', apps: [root], traits: frameworkTraits('nextjs'), env: {}, envKey: ENV_KEY };
    const routes = async (): Promise<unknown> => readRow(context, await takeSnapshot(root, [], routePathspecs(context, root)), 'routes:.');
    const before = await routes();

    add(root);

    expect(await routes()).not.toEqual(before);
  });

  it('reruns every test of an app once a link Git ignores appears in place of its app directory', async () => {
    const root = realpathSync(nextProject({ '.gitignore': 'node_modules\n.e2e\n/app\n', 'pages/index.tsx': page('home'), 'content/page.tsx': page('content') }));
    const context = { root, top: root, rootInCheckout: '', apps: [root], traits: frameworkTraits('nextjs'), env: {}, envKey: ENV_KEY };
    const routes = async (): Promise<unknown> => readRow(context, await takeSnapshot(root, [], routePathspecs(context, root)), 'routes:.');
    const before = await routes();

    symlinkSync('content', path.join(root, 'app'));

    expect(await routes()).not.toEqual(before);
  });

  it.each([
    ['Git ignores', 'node_modules\n.e2e\napp/alias\n', {}],
    ['Git lists', 'node_modules\n.e2e\n', { 'content/page.tsx': page('content') }],
  ])('runs every test of an app with a link %s to a folder in its app directory', async (_case, ignored, files) => {
    const root = nextProject({ '.gitignore': ignored, 'app/page.tsx': page('home'), 'content/.keep': '', ...files });
    symlinkSync('../content', path.join(root, 'app', 'alias'));

    await expect(inputsOf(root, ['/'])).rejects.toThrow('app/alias is a link to a folder, so the routes it may add are not known');
  });

  it('reruns every test of an app without a next.config when the one in a parent directory, or a module it imports, changes, or one Next.js takes first appears', async () => {
    const root = nextProject({ 'next.config.mjs': "import './lib/routes.mjs';\n\nexport default {};\n", 'lib/routes.mjs': 'export {};\n', 'apps/web/app/page.tsx': page('home') });

    const inputs = await inputsOf(root, ['/'], undefined, 'apps/web');

    expect(inputs.files).toEqual(expect.arrayContaining(['next.config.mjs', 'lib/routes.mjs', 'apps/next.config.js', 'next.config.js']));
  });

  it('runs every test of an app whose root holds only a next.config Next.js does not load, below one outside the project', async () => {
    const root = nextProject({ 'next.config.mjs': 'export default {};\n', 'web/next.config.cjs': 'module.exports = {};\n', 'web/app/page.tsx': page('home') });
    const project = path.join(root, 'web');

    await expect(analyze(project, 'nextjs', [], [{ root: project, env: { PATH: process.env.PATH ?? '' }, scripts: [] }])).rejects.toThrow('Next.js loads ../next.config.mjs, outside the project, as the config of the app root .');
  });

  it.each([
    ['Git ignores', 'node_modules\n.e2e\nnext.config.mjs\n', 'Git ignores next.config.mjs, so the config of the app is not known'],
    ['outside the project', 'node_modules\n.e2e\n', 'Next.js loads ../next.config.mjs, outside the project, as the config of the app root .'],
  ])('runs every test of an app whose next.config in a parent directory is one %s', async (_case, ignored, message) => {
    const root = nextProject({ '.gitignore': ignored, 'next.config.mjs': 'export default {};\n', 'web/app/page.tsx': page('home') });
    const project = path.join(root, 'web');
    const analyzed = ignored.includes('next.config') ? analyze(root, 'nextjs', [], [{ root: project, env: { PATH: process.env.PATH ?? '' }, scripts: [] }]) : analyze(project, 'nextjs', [], [{ root: project, env: { PATH: process.env.PATH ?? '' }, scripts: [] }]);

    await expect(analyzed).rejects.toThrow(message);
  });

  it('reruns a test of a page that imports a module through a link to a folder once the link leads to another folder', async () => {
    const root = nextProject({ 'lib/v1/value.ts': 'export const value = 1;\n', 'lib/v2/value.ts': 'export const value = 1;\n', 'app/page.tsx': `import { value } from '../lib/current/value';\n\n${page('{value}')}` });
    symlinkSync('v1', path.join(root, 'lib', 'current'));

    expect((await inputsOf(root, ['/'])).files).toEqual(expect.arrayContaining(['lib/current', 'lib/v1/value.ts']));
  });

  it('reruns a test that requests only another app when a file beside it in its own app changes', async () => {
    const root = realpathSync(nextProject({ 'a/app/page.tsx': page('a'), 'a/tests/home.e2e.ts': 'export {};\n', 'a/tests/data.json': '{}\n', 'b/app/page.tsx': page('b') }));
    const top = await checkoutRoot(root);
    const apps = ['a', 'b'].map((app) => ({ root: path.join(root, app), env: { PATH: process.env.PATH ?? '' }, scripts: [] }));
    const analysis = await analyzeDependencies(root, 'nextjs', ['a/tests/home.e2e.ts'], { ignored: [], apps, top, snapshot: await takeSnapshot(top, []) });
    const inputs = analysis.inputs('a/tests/home.e2e.ts', [{ root: path.join(root, 'b'), paths: ['/'] }]);

    expect(typeof inputs === 'string' ? inputs : [...inputs.shared.flatMap((files) => [...files]), ...inputs.files].map((file) => path.relative(root, file))).toContain('a/tests/data.json');
  });

  it.each([
    ['NODE_ENV=development', 'development', ['/app/server.js']],
    ['next dev', undefined, ['/app/node_modules/.bin/next', 'dev']],
  ])('keeps no pass of a build whose app the dev server serves, by %s', (_case, nodeEnv, argv) => {
    expect(frameworkTraits('nextjs-build').serverProblem(nodeEnv, argv)).toContain('use --result-cache nextjs');
  });

  it('runs every test of an app whose app directory Git ignores in place of the one under src', async () => {
    const root = nextProject({ '.gitignore': 'node_modules\n.e2e\n/app\n', 'app/page.tsx': page('generated'), 'src/app/page.tsx': page('home') });

    await expect(inputsOf(root, ['/'])).rejects.toThrow('Git ignores app/page.tsx, so the routes it may add are not known');
  });

  it('reruns a test of an app whose command runs a script named without an extension when a module the script imports changes', async () => {
    const root = nextProject({ 'app/page.tsx': page('home'), 'app/other/page.tsx': `import '../../lib/serve.js';\n\n${page('other')}`, 'server': "#!/usr/bin/env node\nimport './lib/serve.js';\n", 'lib/serve.js': 'export {};\n' });
    const analysis = await analyze(root, 'nextjs', [path.join(root, '.e2e')], [{ root, env: { PATH: process.env.PATH ?? '' }, scripts: [path.join(root, 'server')] }]);
    const inputs = analysis.inputs(TEST_FILE, [{ root, paths: ['/'] }]);

    expect(typeof inputs === 'string' ? inputs : [...inputs.shared.flatMap((files) => [...files]), ...inputs.files].map((file) => path.relative(realpathSync(root), file))).toContain('lib/serve.js');
  });

  it('reruns a test of a Pages Router build when the server output of a page Next.js builds itself changes', { timeout: 120_000 }, async () => {
    const root = nextProject({ '.gitignore': 'node_modules\n.e2e\n.next\n', 'pages/index.jsx': page('home') });

    for (const name of ['react', 'react-dom']) {
      symlinkSync(path.dirname(createRequire(path.join(NEXT, 'package.json')).resolve(`${name}/package.json`)), path.join(root, 'node_modules', name));
    }

    execFileSync(process.execPath, [path.join(NEXT, 'dist', 'bin', 'next'), 'build', '--webpack'], { cwd: root, stdio: 'ignore' });

    const inputs = (await analyze(root, 'nextjs-build', [path.join(root, '.e2e')], [{ root, env: { PATH: process.env.PATH ?? '' }, scripts: [] }])).inputs(TEST_FILE, [{ root, paths: ['/'] }]);

    expect(typeof inputs === 'string' ? inputs : inputs.outputs.map((file) => path.relative(realpathSync(path.join(root, '.next')), file))).toEqual(expect.arrayContaining(['server/pages/_app.js', 'server/pages/_document.js']));
  });

  it('reruns a test of a path the build did not prerender when the fallback HTML of its dynamic route changes', { timeout: 120_000 }, async () => {
    const root = nextProject({
      '.gitignore': 'node_modules\n.e2e\n.next\n',
      'pages/posts/[id].jsx': "export default function Post({ id }) {\n  return <p>{id}</p>;\n}\n\nexport function getStaticPaths() {\n  return { paths: [{ params: { id: '1' } }], fallback: true };\n}\n\nexport function getStaticProps({ params }) {\n  return { props: { id: params.id } };\n}\n",
    });

    for (const name of ['react', 'react-dom']) {
      symlinkSync(path.dirname(createRequire(path.join(NEXT, 'package.json')).resolve(`${name}/package.json`)), path.join(root, 'node_modules', name));
    }

    execFileSync(process.execPath, [path.join(NEXT, 'dist', 'bin', 'next'), 'build', '--webpack'], { cwd: root, stdio: 'ignore' });

    const inputs = (await analyze(root, 'nextjs-build', [path.join(root, '.e2e')], [{ root, env: { PATH: process.env.PATH ?? '' }, scripts: [] }])).inputs(TEST_FILE, [{ root, paths: ['/posts/2'] }]);

    expect(typeof inputs === 'string' ? inputs : inputs.outputs.map((file) => path.relative(realpathSync(path.join(root, '.next')), file))).toContain('server/pages/posts/[id].html');
  });

  it('reruns a test of a prerendered App Router path when its metadata, or the data of a segment a prefetch reads, changes', { timeout: 120_000 }, async () => {
    const root = nextProject({ '.gitignore': 'node_modules\n.e2e\n.next\n', 'app/layout.jsx': 'export default function Layout({ children }) {\n  return <html><body>{children}</body></html>;\n}\n', 'app/page.jsx': page('home') });

    for (const name of ['react', 'react-dom']) {
      symlinkSync(path.dirname(createRequire(path.join(NEXT, 'package.json')).resolve(`${name}/package.json`)), path.join(root, 'node_modules', name));
    }

    execFileSync(process.execPath, [path.join(NEXT, 'dist', 'bin', 'next'), 'build', '--webpack'], { cwd: root, stdio: 'ignore' });

    const inputs = (await analyze(root, 'nextjs-build', [path.join(root, '.e2e')], [{ root, env: { PATH: process.env.PATH ?? '' }, scripts: [] }])).inputs(TEST_FILE, [{ root, paths: ['/'] }]);

    expect(typeof inputs === 'string' ? inputs : inputs.outputs.map((file) => path.relative(realpathSync(path.join(root, '.next')), file))).toEqual(expect.arrayContaining(['server/app/index.meta', 'server/app/index.segments/__PAGE__.segment.rsc']));
  });

  it('reruns a test of a route when a file changes that a webpack plugin the analysis cannot read may lead its import to', async () => {
    const root = nextProject({
      'next.config.mjs': "export default {\n  webpack(config, { webpack }) {\n    config.plugins.push(new webpack.NormalModuleReplacementPlugin(/lib\\/a/, './b'));\n    return config;\n  },\n};\n",
      'lib/a.ts': 'export const value = 1;\n',
      'lib/b.ts': 'export const value = 2;\n',
      'tests/other.e2e.ts': "import '../lib/b';\n",
      'app/page.tsx': "import { value } from '../lib/a';\n\nexport default function Page() {\n  return <p>{value}</p>;\n}\n",
    });
    const top = await checkoutRoot(root);
    const ignored = [path.join(root, '.e2e')];
    const analysis = await analyzeDependencies(root, 'nextjs', [TEST_FILE, 'tests/other.e2e.ts'], { ignored, apps: [{ root, env: { PATH: process.env.PATH ?? '' }, scripts: [] }], top, snapshot: await takeSnapshot(top, ignored) });
    const inputs = analysis.inputs(TEST_FILE, [{ root, paths: ['/'] }]);

    expect(typeof inputs === 'string' ? inputs : [...inputs.shared.flatMap((files) => [...files]), ...inputs.files].map((file) => path.relative(realpathSync(root), file))).toContain('lib/b.ts');
  });

  it('reruns a test of a route that imports a workspace package when its manifest, or a file it exports for another condition, changes, though a nameless package.json marks its build', async () => {
    const root = kitProject(
      { exports: { import: './build/esm/index.js', require: './build/cjs/index.js' } },
      {
        'packages/kit/build/esm/package.json': JSON.stringify({ type: 'module' }),
        'packages/kit/build/esm/index.js': 'export const kit = 1;\n',
        'packages/kit/build/cjs/index.js': 'exports.kit = 1;\n',
      },
    );

    expect(await kitInputs(root)).toEqual(expect.arrayContaining(['packages/kit/package.json', 'packages/kit/build/cjs/index.js']));
  });

  it('reruns a test of a route that imports a folder outside the project by its path when the package.json that names its entry changes', async () => {
    const root = kitProject(
      {},
      {
        'packages/widget/package.json': JSON.stringify({ main: './lib/a.js' }),
        'packages/widget/lib/a.js': 'export const kit = 1;\n',
        'apps/web/app/page.tsx': "import { kit } from '../../../packages/widget';\n\nexport default function Page() {\n  return <p>{kit}</p>;\n}\n",
      },
    );

    expect(await kitInputs(root)).toEqual(expect.arrayContaining(['packages/widget/package.json', 'packages/widget/lib/a.js']));
  });

  it('reruns a test of an app with a Node.js proxy when the build of the proxy changes', { timeout: 120_000 }, async () => {
    const root = nextProject({
      '.gitignore': 'node_modules\n.e2e\n.next\n',
      'app/layout.jsx': 'export default function Layout({ children }) {\n  return <html><body>{children}</body></html>;\n}\n',
      'app/page.jsx': page('home'),
      'proxy.js': "export function proxy() {}\n\nexport const config = { matcher: '/' };\n",
    });

    for (const name of ['react', 'react-dom']) {
      symlinkSync(path.dirname(createRequire(path.join(NEXT, 'package.json')).resolve(`${name}/package.json`)), path.join(root, 'node_modules', name));
    }

    execFileSync(process.execPath, [path.join(NEXT, 'dist', 'bin', 'next'), 'build', '--webpack'], { cwd: root, stdio: 'ignore' });

    const inputs = (await analyze(root, 'nextjs-build', [path.join(root, '.e2e')], [{ root, env: { PATH: process.env.PATH ?? '' }, scripts: [] }])).inputs(TEST_FILE, [{ root, paths: ['/'] }]);

    expect(typeof inputs === 'string' ? inputs : inputs.outputs.map((file) => path.relative(realpathSync(path.join(root, '.next')), file))).toEqual(expect.arrayContaining(['server/middleware.js']));
  });
});
