/**
 * `--result-cache nextjs` through the runner on a Next.js project shape
 * with an app command the runner starts: a pass is kept and reused while
 * nothing it used changed, and runs again whenever the run cannot prove
 * that. The engine reports one document request per attempt, and fetches
 * the page from the app. Each project is its own Git repository.
 */

import { spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { freePort } from '../helpers/free-port.ts';
import { commitFiles, initRepo } from '../helpers/git-repo.ts';
import { createProject, resultByTitle, runExistingWithConfigFile, type FixtureProject } from '../helpers/run-project.ts';

const CLI = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));

/** The Next.js the web benchmark installs, which loads each fixture's config. */
const NEXT = path.dirname(createRequire(new URL('../../../../apps/web-benchmark/package.json', import.meta.url)).resolve('next/package.json'));

/** The environment of every run here: outside CI, where `reuseExisting` holds. */
const LOCAL_ENV: NodeJS.ProcessEnv = { ...process.env, CI: '', GITHUB_ACTIONS: '' };

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** The app command on a free port the run assigns. */
const COMMAND_APP = `{ url: 'http://127.0.0.1:0', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '{port}' } }, root: '.' }`;

/** A second Next.js app at `other/`, for a target whose command env differs from that of `app`. */
const OTHER_APP = {
  'other/next.config.mjs': 'export default {};\n',
  'other/app/layout.tsx': 'export default function Layout({ children }) {\n  return children;\n}\n',
  'other/app/page.tsx': 'export default function Page() {\n  return null;\n}\n',
};

/**
 * A server that answers every request with `local/content.txt`. Git
 * ignores `local/`, so the cache does not track what is in it.
 */
const SERVER = `import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

createServer((request, response) => {
  response.end(readFileSync('local/content.txt', 'utf8'));
}).listen(Number(process.env.PORT), '127.0.0.1');
`;

/** A recording the trace-1 reader accepts. */
const RECORDING = {
  schemaVersion: 'trace-1',
  createdAt: '2026-10-04T08:31:50.082Z',
  payload: {
    actions: [{ name: 'tap', summary: 'tap button "Submit"', target: { role: 'button', name: 'Submit' } }],
    executor: { name: 'e2e-default-agent', version: '2' },
    summary: 'Submitted.',
  },
};

type FixtureOptions = {
  readonly app?: string;
  readonly server?: string;
  readonly config?: string;
  readonly files?: Readonly<Record<string, string>>;
  /** Where the e2e project sits in the repository. */
  readonly root?: string;
  /** The path the engine requests from the app as each attempt launches. */
  readonly requestPath?: string;
  /** More targets after `app`, as config text, each with a comma in front. */
  readonly extraTargets?: string;
  /** A URL the engine says the session also requested as each attempt launches, as a page that loads an image from it does. */
  readonly requestUrl?: string;
  /**
   * The address the engine reaches an app whose host is not loopback at: it
   * requests `/about` there itself over HTTPS, as a test's own code may, and
   * says the session requested `requestPath` alone. Such an app URL has to be
   * HTTPS, and the fixture server speaks plain HTTP, so the handshake fails
   * once the socket connects, which is when the request is noted.
   */
  readonly hostAddress?: string;
};

/**
 * A Git repository holding a Next.js project at `root`, with Next.js
 * installed, its config on an engine that requests `requestPath` from the
 * app as each attempt launches, and one empty test, `home`. `mode.txt` is read as the config loads: anything but
 * `pass` makes every launch fail. The config changes an env variable the process already has as it loads, as many do.
 */
function fixture({ app = COMMAND_APP, server = SERVER, config = '', files = {}, root = '.', requestPath = '/', extraTargets = '', requestUrl, hostAddress }: FixtureOptions = {}): FixtureProject & { readonly root: string } {
  const project = createProject({
    '.gitignore': 'local/\nnode_modules/\n',
    ...Object.fromEntries(
      Object.entries({
        'next.config.mjs': 'export default {};\n',
        'package-lock.json': '{}\n',
        'app/layout.tsx': 'export default function Layout({ children }) {\n  return children;\n}\n',
        'app/page.tsx': 'export default function Page() {\n  return null;\n}\n',
        'tests/home.e2e.ts': `import { test } from 'e2e';\n\ntest('home', async () => {\n  if (process.env.FAIL === '1') throw new Error('failing on purpose');\n});\n`,
        'server.mjs': server,
        'local/content.txt': 'one\n',
        'mode.txt': 'pass\n',
        'e2e.config.ts': `import { readFileSync } from 'node:fs';
import { get } from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineEngine } from '@e2e-dev/core/engine';

// A path the analysis does not resolve: the file counts for every test, as nothing imports it.
const mode = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'mode.txt'), 'utf8').trim();
process.env.PATH = String(process.env.PATH);

const engine = defineEngine({
  name: 'requests',
  version: '1.0.0',
  platform: 'web',
  requests: true,
  async start({ app }) {
    return {
      async launch(options) {
        if (mode !== 'pass') throw new Error('mode is ' + mode);
        if (options.trackRequests) {${
          hostAddress === undefined
            ? `\n          await (await fetch(app.origin + '${requestPath}')).text();`
            : `\n          const lookup = (_host, lookupOptions, callback) => (lookupOptions.all ? callback(null, [{ address: '${hostAddress}', family: 4 }]) : callback(null, '${hostAddress}', 4));\n          await new Promise((resolve) => get(app.origin + '/about', { lookup }, (response) => response.resume().on('end', resolve)).on('error', () => resolve()));`
        }
          options.onEvent?.({ type: 'request', url: app.origin + '${requestPath}' });${requestUrl === undefined ? '' : `\n          options.onEvent?.({ type: 'request', url: '${requestUrl}' });`}
        }
        return { async dispose() {} };
      },
      async dispose() {},
    };
  },
});

export default {
  targets: [{ name: 'app', engine, app: ${app} }${extraTargets}],
  ${config}
};
`,
      }).map(([file, content]) => [path.posix.join(root, file), content]),
    ),
    ...files,
  });
  cleanups.push(project.cleanup);
  mkdirSync(path.join(project.dir, 'node_modules'));
  symlinkSync(NEXT, path.join(project.dir, 'node_modules', 'next'));
  initRepo(project.dir);
  commitFiles(project.dir, {}, 'fixture');

  settle();

  return { ...project, root: path.join(project.dir, root) };
}

/**
 * Waits past the time within which a run takes a file changed before it
 * started as changed during it, and keeps no pass that used it.
 */
function settle(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
}

/** One run with the result cache, of `targets` when given, whether it reused the pass of `home`, of any test by title with `reused`, and the run's explanations. */
async function cacheRun(project: FixtureProject & { readonly root: string }, env: NodeJS.ProcessEnv = {}, targets?: readonly string[]) {
  const explained: string[] = [];
  const outcome = await runExistingWithConfigFile(project, {
    runOptions: {
      cwd: project.root,
      env: { ...LOCAL_ENV, ...env },
      resultCache: 'nextjs',
      ...(targets === undefined ? {} : { targetIds: targets }),
      explain: true,
      onEvent: (event) => {
        if (event.type === 'notice' && event.message.includes('result cache')) explained.push(event.message);
      },
    },
  });
  const result = resultByTitle(outcome, 'home');
  return { cached: result.cached === true, status: result.status, explained: explained.join('\n'), reused: (title: string) => resultByTitle(outcome, title).cached === true };
}

/** Runs `home` until its pass would be reused: the first run keeps its pass, and the second reuses it. Returns the second. */
async function warm(project: FixtureProject & { readonly root: string }, env: NodeJS.ProcessEnv = {}) {
  await cacheRun(project, env);
  return cacheRun(project, env);
}

/** The record the last run left. */
function readRecord(project: FixtureProject & { readonly root: string }): { entries: Record<string, { attempts: { steps: unknown[]; id: string; startedAt: string }[]; paths: string[] }> } {
  return JSON.parse(readFileSync(path.join(project.root, '.e2e', 'result-cache.json'), 'utf8'));
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** A server outside the run on `port`, which serves `local/content.txt` from `root`. */
async function outsideServer(root: string, port: number): Promise<Server> {
  const server = createServer((_request, response) => response.end(readFileSync(path.join(root, 'local', 'content.txt'), 'utf8')));
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  cleanups.push(() => server.close());
  return server;
}

describe('result cache', () => {
  it('reuses a pass while nothing changed and once a Git-ignored file the app read changed, and runs the test again once a file nothing imports changed', async () => {
    const project = fixture();

    const warmed = await warm(project);
    expect(warmed.cached, warmed.explained).toBe(true);

    writeFileSync(path.join(project.root, 'local', 'content.txt'), 'two\n');
    const ignored = await cacheRun(project);
    expect(ignored.cached, ignored.explained).toBe(true);

    writeFileSync(path.join(project.root, 'server.mjs'), `${SERVER}// edited\n`);
    const changed = await cacheRun(project);
    expect(changed.cached, changed.explained).toBe(false);
    expect(changed.explained).toContain('miss: changed: server.mjs');
  });

  it('runs every test again when the record was edited by hand', async () => {
    const project = fixture();

    const warmed = await warm(project);
    expect(warmed.cached, warmed.explained).toBe(true);

    const record = readRecord(project);
    const [entry] = Object.values(record.entries);
    entry?.paths.push('/edited');
    writeFileSync(path.join(project.root, '.e2e', 'result-cache.json'), JSON.stringify(record));

    const edited = await cacheRun(project);
    expect(edited.cached, edited.explained).toBe(false);
    expect(edited.explained).toContain('miss: unreadable record');
  });

  it('reuses the passes of an unchanged run and runs again only the tests whose input changed', async () => {
    const project = fixture({
      files: {
        'tests/about.e2e.ts': `import { test } from 'e2e';\nimport { about } from './about-text.ts';\n\ntest('about', async () => {\n  if (about !== 'about') throw new Error(about);\n});\n`,
        'tests/about-text.ts': `export const about = 'about';\n`,
      },
    });

    await cacheRun(project);
    const unchanged = await cacheRun(project);
    expect(unchanged.cached, unchanged.explained).toBe(true);
    expect(unchanged.reused('about'), unchanged.explained).toBe(true);

    writeFileSync(path.join(project.root, 'tests', 'about-text.ts'), `export const about = 'about';\n// edited\n`);
    const edited = await cacheRun(project);
    expect(edited.cached, edited.explained).toBe(true);
    expect(edited.reused('about')).toBe(false);
    expect(edited.explained).toContain('about [app, default]: miss: changed: tests/about-text.ts');
  });

  it('runs again every test of the app when a module a test loads by a path known only at runtime changed', async () => {
    const test = (title: string) => `import { test } from 'e2e';\nimport { load } from 'helper-loader';\n\ntest('${title}', async () => {\n  await load('lib/canvas.mjs');\n});\n`;
    const project = fixture({
      files: { 'tests/canvas.e2e.ts': test('canvas'), 'tests/shapes.e2e.ts': test('shapes'), 'lib/canvas.mjs': `export const color = 'red';\n` },
    });
    // An installed package, which the analysis does not read, so nothing
    // imports the module it loads, and the module counts for every test.
    mkdirSync(path.join(project.dir, 'node_modules', 'helper-loader'));
    writeFileSync(path.join(project.dir, 'node_modules', 'helper-loader', 'package.json'), JSON.stringify({ name: 'helper-loader', type: 'module', exports: './index.js' }));
    writeFileSync(path.join(project.dir, 'node_modules', 'helper-loader', 'index.js'), `import path from 'node:path';\nimport { pathToFileURL } from 'node:url';\n\nexport function load(file) {\n  return import(pathToFileURL(path.resolve(file)).href);\n}\n`);
    settle();

    const warmed = await warm(project);
    expect(warmed.cached, warmed.explained).toBe(true);
    expect(warmed.reused('canvas'), warmed.explained).toBe(true);
    expect(warmed.reused('shapes'), warmed.explained).toBe(true);

    writeFileSync(path.join(project.root, 'lib', 'canvas.mjs'), `export const color = 'blue';\n`);
    settle();
    const edited = await cacheRun(project);
    expect([edited.cached, edited.reused('canvas'), edited.reused('shapes')], edited.explained).toEqual([false, false, false]);
    expect(edited.explained).toContain('canvas [app, default]: miss: changed: lib/canvas.mjs');
    expect(edited.explained).toContain('shapes [app, default]: miss: changed: lib/canvas.mjs');
  });

  it('runs a test again when a file added to the app shadows the route it visited', async () => {
    const project = fixture({ requestPath: '/about', files: { 'app/[slug]/page.tsx': 'export default function Page() {\n  return null;\n}\n' } });

    expect((await warm(project)).cached).toBe(true);

    mkdirSync(path.join(project.root, 'app', 'about'));
    writeFileSync(path.join(project.root, 'app', 'about', 'page.tsx'), 'export default function About() {\n  return null;\n}\n');
    const shadowed = await cacheRun(project);
    expect(shadowed.cached, shadowed.explained).toBe(false);
    expect(shadowed.explained).toContain('the files in . (added, removed, or renamed)');
  });

  it('runs the tests of an app again when a route file Git ignores appeared in it', async () => {
    const project = fixture({ files: { '.gitignore': 'local/\nnode_modules/\napp/generated/\n' } });

    expect((await warm(project)).cached).toBe(true);

    mkdirSync(path.join(project.root, 'app', 'generated'));
    writeFileSync(path.join(project.root, 'app', 'generated', 'page.tsx'), 'export default function Page() {\n  return null;\n}\n');
    const appeared = await cacheRun(project);
    expect(appeared.cached, appeared.explained).toBe(false);
    expect(appeared.explained).toContain('miss: changed: the route files Git ignores in . (added, removed, renamed, or changed)');
  });

  it('runs the tests of an app again when a route file Git ignores was removed from it', async () => {
    const project = fixture({ files: { '.gitignore': 'local/\nnode_modules/\napp/generated/\n', 'app/generated/icon.png': 'icon\n' } });

    expect((await warm(project)).cached).toBe(true);

    rmSync(path.join(project.root, 'app', 'generated', 'icon.png'));
    const removed = await cacheRun(project);
    expect(removed.cached, removed.explained).toBe(false);
    expect(removed.explained).toContain('miss: changed: the route files Git ignores in . (added, removed, renamed, or changed)');
  });

  it('runs the tests of an app again when a middleware file Git ignores appeared beside its routes', async () => {
    const project = fixture({ files: { '.gitignore': 'local/\nnode_modules/\nmiddleware.ts\n' } });

    expect((await warm(project)).cached).toBe(true);

    writeFileSync(path.join(project.root, 'middleware.ts'), 'export function middleware() {}\n');
    const appeared = await cacheRun(project);
    expect(appeared.cached, appeared.explained).toBe(false);
    expect(appeared.explained).toContain('miss: changed: the route files Git ignores in . (added, removed, renamed, or changed)');
  });

  it('runs a test again when a file it depends on changed to content of the same size with its modification time restored', async () => {
    const project = fixture();

    expect((await warm(project)).cached).toBe(true);

    const page = path.join(project.root, 'app', 'page.tsx');
    const { atime, mtime } = statSync(page);
    writeFileSync(page, readFileSync(page, 'utf8').replace('null', 'NULL'));
    utimesSync(page, atime, mtime);
    const changed = await cacheRun(project);
    expect(changed.cached, changed.explained).toBe(false);
    expect(changed.explained).toContain('miss: changed: app/page.tsx');
  });

  it.skipIf(process.platform === 'win32')('keeps no pass when a file it depends on changed during the run, even once changed back', async () => {
    // A shell edits the page as an editor would, and undoes the edit.
    const project = fixture({
      files: {
        'tests/home.e2e.ts': `import { execFileSync } from 'node:child_process';\nimport { test } from 'e2e';\n\ntest('home', async () => {\n  execFileSync('/bin/sh', ['-c', 'cp app/page.tsx local/page.bak && echo "// edit" >> app/page.tsx && cp local/page.bak app/page.tsx']);\n});\n`,
      },
    });

    const first = await cacheRun(project);
    expect(first.status).toBe('passed');
    expect(first.explained).toContain('app/page.tsx changed during the run');
    expect(existsSync(path.join(project.root, '.e2e', 'result-cache.json')) ? Object.keys(readRecord(project).entries) : []).toEqual([]);

    const second = await cacheRun(project);
    expect(second.cached, second.explained).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('keeps no pass when a file it depends on was deleted during the run', async () => {
    const project = fixture({
      files: {
        'tests/home.e2e.ts': `import { execFileSync } from 'node:child_process';\nimport { test } from 'e2e';\n\ntest('home', async () => {\n  execFileSync('/bin/sh', ['-c', 'rm server.mjs']);\n});\n`,
      },
    });

    const first = await cacheRun(project);
    expect(first.status).toBe('passed');
    expect(first.explained).toContain('server.mjs changed during the run');
    expect(existsSync(path.join(project.root, '.e2e', 'result-cache.json')) ? Object.keys(readRecord(project).entries) : []).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('keeps no pass when a link it depends on was pointed during the run at a file older than the run', async () => {
    const project = fixture({
      files: {
        'data/one.txt': 'one\n',
        'data/two.txt': 'two\n',
        'tests/home.e2e.ts': `import { execFileSync } from 'node:child_process';\nimport { test } from 'e2e';\n\ntest('home', async () => {\n  execFileSync('/bin/sh', ['-c', 'ln -sfn two.txt data/current.txt']);\n});\n`,
      },
    });
    symlinkSync('one.txt', path.join(project.root, 'data', 'current.txt'));
    commitFiles(project.dir, {}, 'link');
    settle();

    const first = await cacheRun(project);
    expect(first.status).toBe('passed');
    expect(first.explained).toContain('data/current.txt changed during the run');
  });

  it('keeps no pass of a test that imports a module outside the checkout', async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), 'e2e-result-cache-kit-'));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(path.join(outside, 'kit.mjs'), 'export const kit = 1;\n');
    const kit = JSON.stringify(path.join(outside, 'kit.mjs'));
    const project = fixture({
      files: {
        'tests/imported.e2e.ts': `import { test } from 'e2e';\nimport { kit } from ${kit};\n\ntest('imported', async () => {\n  if (kit !== 1) throw new Error('kit');\n});\n`,
      },
    });

    const warmed = await warm(project);
    expect(warmed.reused('imported'), warmed.explained).toBe(false);
    expect(warmed.explained).toContain('imported [app, default]: not kept: ');
    expect(warmed.explained).toContain('kit.mjs is outside the checkout');
  });

  it('runs a test again when a module the script of its app command imports changed, though only another page imports it as well', async () => {
    const server = `import { createServer } from 'node:http';
import { answer } from './lib/answer.mjs';

createServer((request, response) => {
  response.end(answer);
}).listen(Number(process.env.PORT), '127.0.0.1');
`;
    const project = fixture({
      server,
      files: {
        'lib/answer.mjs': "export const answer = 'one';\n",
        'app/about/page.tsx': "import { answer } from '../../lib/answer.mjs';\n\nexport default function Page() {\n  return answer;\n}\n",
      },
    });

    expect((await warm(project)).cached).toBe(true);

    writeFileSync(path.join(project.root, 'lib', 'answer.mjs'), "export const answer = 'two';\n");
    const changed = await cacheRun(project);
    expect(changed.cached, changed.explained).toBe(false);
    expect(changed.explained).toContain('miss: changed: lib/answer.mjs');
  });

  it('runs a test again when a module changed that a script of its app command outside the project imports', async () => {
    const server = `import { createServer } from 'node:http';
import { answer } from './shared/answer.mjs';

createServer((request, response) => {
  response.end(answer);
}).listen(Number(process.env.PORT), '127.0.0.1');
`;
    const project = fixture({
      root: 'apps/web',
      app: `{ url: 'http://127.0.0.1:0', command: { executable: process.execPath, args: ['../../serve.mjs'], env: { PORT: '{port}' } }, root: '.' }`,
      files: { 'serve.mjs': server, 'shared/answer.mjs': "export const answer = 'one';\n" },
    });

    expect((await warm(project)).cached).toBe(true);

    writeFileSync(path.join(project.dir, 'shared', 'answer.mjs'), "export const answer = 'two';\n");
    const changed = await cacheRun(project);
    expect(changed.cached, changed.explained).toBe(false);
    expect(changed.explained).toContain('miss: changed: ../../shared/answer.mjs');
  });

  it('runs a test again when a route it requested of an app whose host is not loopback changed', async () => {
    const port = await freePort();
    const project = fixture({
      app: `{ url: 'https://myapp.test:${port}', readyUrl: 'http://127.0.0.1:${port}/', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '${port}' } }, root: '.' }`,
      hostAddress: '127.0.0.1',
      files: { 'app/about/page.tsx': 'export default function About() {\n  return null;\n}\n' },
    });

    expect((await warm(project)).cached).toBe(true);

    writeFileSync(path.join(project.root, 'app', 'about', 'page.tsx'), "export default function About() {\n  return 'changed';\n}\n");
    const changed = await cacheRun(project);
    expect(changed.cached, changed.explained).toBe(false);
    expect(changed.explained).toContain('miss: changed: app/about/page.tsx');
  });

  it('runs a test again when a file appears in another app\'s package that a require.context of its page matched nothing in', async () => {
    const port = await freePort();
    const project = fixture({
      app: COMMAND_APP.replace("root: '.'", "root: 'web'"),
      extraTargets: `, { name: 'other', engine, app: { url: 'http://127.0.0.1:${port}', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '${port}' } }, root: 'other' } }`,
      files: {
        ...OTHER_APP,
        'other/package.json': '{ "name": "other" }\n',
        'other/widgets/button.ts': 'export {};\n',
        'web/next.config.mjs': 'export default {};\n',
        'web/app/layout.tsx': 'export default function Layout({ children }) {\n  return children;\n}\n',
        'web/app/page.tsx': "const widgets = require.context('../../other/widgets', false, /\\.widget\\.ts$/);\n\nexport default function Page() {\n  return widgets.keys().length;\n}\n",
      },
    });

    const warmed = await warm(project);
    expect(warmed.explained).toContain('home [app, default]: hit');

    writeFileSync(path.join(project.root, 'other', 'widgets', 'card.widget.ts'), 'export {};\n');
    settle();
    const added = await cacheRun(project);
    expect(added.explained).toContain('home [app, default]: miss: changed: the files in other (added, removed, or renamed)');
  });

  it('runs a test again when a route changed that a request of the test to the image optimizer named in its query', async () => {
    const port = await freePort();
    const project = fixture({
      app: `{ url: 'http://127.0.0.1:${port}', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '${port}' } }, root: '.' }`,
      files: {
        'app/about/page.tsx': 'export default function About() {\n  return null;\n}\n',
        'tests/home.e2e.ts': `import { test } from 'e2e';\n\ntest('home', async () => {\n  await (await fetch('http://127.0.0.1:${port}/_next/image?url=%2Fabout&w=64&q=75')).text();\n});\n`,
      },
    });

    expect((await warm(project)).cached).toBe(true);

    writeFileSync(path.join(project.root, 'app', 'about', 'page.tsx'), "export default function About() {\n  return 'changed';\n}\n");
    const changed = await cacheRun(project);
    expect(changed.cached, changed.explained).toBe(false);
    expect(changed.explained).toContain('miss: changed: app/about/page.tsx');
  });

  it('keeps no pass of an app that next start serves with another NODE_ENV than production', async () => {
    const project = fixture({
      app: `{ url: 'http://127.0.0.1:0', command: { executable: process.execPath, args: ['bin/next', 'start'], env: { PORT: '{port}', NODE_ENV: 'test' } }, root: '.' }`,
      files: { 'bin/next': "import { createServer } from 'node:http';\n\ncreateServer((request, response) => response.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');\n" },
    });

    const warmed = await warm(project);
    expect(warmed.cached, warmed.explained).toBe(false);
    expect(warmed.explained).toContain('home [app, default]: not kept: the app runs a production build');
  });

  it('runs a test again when a file the config read as it loaded changed', async () => {
    const project = fixture();

    expect((await warm(project)).cached).toBe(true);

    writeFileSync(path.join(project.root, 'mode.txt'), 'fail\n');
    const changed = await cacheRun(project);
    expect(changed.cached, changed.explained).toBe(false);
    expect(changed.status).toBe('failed');
    expect(changed.explained).toContain('miss: changed: mode.txt');
  });

  it('reuses a pass whose app requested another local server, without that request as an app path', async () => {
    const other = await freePort();
    const server = `import { createServer, get } from 'node:http';

createServer((request, response) => {
  get('http://127.0.0.1:${other}/other', (answer) => {
    answer.resume();
    answer.on('end', () => response.end('ok'));
  });
}).listen(Number(process.env.PORT), '127.0.0.1');
`;
    const project = fixture({ server });
    await outsideServer(project.root, other);

    const warmed = await warm(project);
    expect(warmed.cached, warmed.explained).toBe(true);
    expect(Object.values(readRecord(project).entries).map((entry) => entry.paths)).toEqual([['/']]);
  });

  it('keeps the path an app requested of its own port under another loopback name', async () => {
    const server = `import { createServer, get } from 'node:http';

createServer((request, response) => {
  if (request.url !== '/') {
    response.end('ok');
    return;
  }

  get('http://localhost:' + process.env.PORT + '/other', (answer) => {
    answer.resume();
    answer.on('end', () => response.end('ok'));
  });
}).listen(Number(process.env.PORT));
`;
    const project = fixture({ server });

    const warmed = await warm(project);
    expect(warmed.cached, warmed.explained).toBe(true);
    expect(Object.values(readRecord(project).entries).map((entry) => entry.paths)).toEqual([['/', '/other']]);
  });

  it('keeps the path an app requested of its own port with a Host header that names another host', async () => {
    const server = `import { createServer, get } from 'node:http';

createServer((request, response) => {
  if (request.url !== '/') {
    response.end('ok');
    return;
  }

  get({ host: '127.0.0.1', port: Number(process.env.PORT), path: '/other', headers: { host: 'tenant.localhost' } }, (answer) => {
    answer.resume();
    answer.on('end', () => response.end('ok'));
  });
}).listen(Number(process.env.PORT), '127.0.0.1');
`;
    const project = fixture({ server });

    const warmed = await warm(project);
    expect(warmed.cached, warmed.explained).toBe(true);
    expect(Object.values(readRecord(project).entries).map((entry) => entry.paths)).toEqual([['/', '/other']]);
  });

  it('runs a test again when an env key it read after listing the env changed', async () => {
    const project = fixture({
      files: {
        'tests/spread.e2e.ts': `import { test } from 'e2e';\n\ntest('spread', async () => {\n  const env = { ...process.env };\n  if (env.FAIL_FLAG === '1') throw new Error('flagged');\n});\n`,
        'tests/spawn.e2e.ts': `import { execFileSync } from 'node:child_process';\nimport { test } from 'e2e';\n\ntest('spawn', async () => {\n  execFileSync(process.execPath, ['-e', '']);\n  if (process.env.FAIL_FLAG === '1') throw new Error('flagged');\n});\n`,
      },
    });

    const warmed = await warm(project);
    expect(warmed.reused('spread'), warmed.explained).toBe(true);
    expect(warmed.reused('spawn'), warmed.explained).toBe(true);

    const flagged = await cacheRun(project, { FAIL_FLAG: '1' });
    expect(flagged.reused('spread'), flagged.explained).toBe(false);
    expect(flagged.reused('spawn'), flagged.explained).toBe(false);
  });

  it('runs every test again when a secret the config takes from the env changed', async () => {
    const project = fixture({ config: 'secrets: { token: undefined },' });

    expect((await warm(project, { E2E_SECRET_TOKEN: 'fixture-token-aaaaaaaaaaaa' })).cached).toBe(true);

    const changed = await cacheRun(project, { E2E_SECRET_TOKEN: 'fixture-token-bbbbbbbbbbbb' });
    expect(changed.cached, changed.explained).toBe(false);
    expect(changed.explained).toContain('changed settings: secrets and credentials');
  });

  it('runs every test again on a CPU architecture other than the one its pass was kept on', async () => {
    const project = fixture();

    expect((await warm(project)).cached).toBe(true);

    const arch = Object.getOwnPropertyDescriptor(process, 'arch');
    Object.defineProperty(process, 'arch', { value: process.arch === 'arm64' ? 'x64' : 'arm64', configurable: true });

    try {
      const changed = await cacheRun(project);
      expect(changed.cached, changed.explained).toBe(false);
      expect(changed.explained).toContain('changed settings: platform');
    } finally {
      if (arch !== undefined) {
        Object.defineProperty(process, 'arch', arch);
      }
    }
  });

  it('reuses a pass when only an env key e2e reads for itself changed, such as a provider key', async () => {
    const project = fixture();

    expect((await warm(project, { OPENAI_API_KEY: 'sk-fixture-aaaaaaaaaaaaaaaa' })).cached).toBe(true);

    const changed = await cacheRun(project, { OPENAI_API_KEY: 'sk-fixture-bbbbbbbbbbbbbbbb' });
    expect(changed.cached, changed.explained).toBe(true);
  });

  it('reuses the pass of a test that read an env key with no name', async () => {
    const project = fixture({
      files: { 'tests/blank.e2e.ts': `import { test } from 'e2e';\n\ntest('blank', async () => {\n  if (process.env[''] !== undefined) throw new Error('blank');\n});\n` },
    });

    const warmed = await warm(project);
    expect([warmed.reused('home'), warmed.reused('blank')], warmed.explained).toEqual([true, true]);
  });

  it('runs a test again when an env key its app command inherits changed, whatever its name', async () => {
    const project = fixture({ app: `{ url: 'http://127.0.0.1:0', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '{port}' }, inheritEnv: ['_', 'OLDPWD', 'SHLVL'] }, root: '.' }` });

    const warmed = await warm(project, { OLDPWD: '/one' });
    expect(warmed.cached, warmed.explained).toBe(true);

    const changed = await cacheRun(project, { OLDPWD: '/two' });
    expect(changed.cached, changed.explained).toBe(false);
    expect(changed.explained).toContain('miss: changed settings: app command env');
    expect(changed.explained).not.toContain('/two');
  });

  it('runs a test again when the env its app command starts with changed through a file Git ignores', async () => {
    const theme = "readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'local', 'theme.txt'), 'utf8').trim()";
    const project = fixture({
      app: `{ url: 'http://127.0.0.1:0', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '{port}', BUILD_THEME: ${theme} } }, root: '.' }`,
      files: { 'local/theme.txt': 'dark\n' },
    });

    const warmed = await warm(project);
    expect(warmed.cached, warmed.explained).toBe(true);

    writeFileSync(path.join(project.root, 'local', 'theme.txt'), 'light\n');
    const changed = await cacheRun(project);
    expect(changed.cached, changed.explained).toBe(false);
    expect(changed.explained).toContain('miss: changed settings: app command env');
    expect(changed.explained).not.toContain('light');
  });

  it('reuses no pass when no target declares the root of its app, and says so', async () => {
    const project = fixture({ app: `{ url: 'http://127.0.0.1:0', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '{port}' } } }` });

    const warmed = await warm(project);
    expect(warmed.cached, warmed.explained).toBe(false);
    expect(warmed.explained).toContain('the result cache is off for this run: --result-cache nextjs reads the app at the root a target declares, and no target declares app.root beside app.command');
  });

  it('keeps no pass of a test that requested the app of a target that declares no root', async () => {
    const port = await freePort();
    const project = fixture({
      extraTargets: `, { name: 'other', engine, app: { url: 'http://127.0.0.1:${port}', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '${port}' } } } }`,
      files: { 'tests/reaches.e2e.ts': `import { test } from 'e2e';\n\ntest('reaches', async () => {\n  await (await fetch('http://127.0.0.1:${port}/other')).text();\n});\n` },
    });

    const warmed = await warm(project);
    expect(warmed.explained).toContain('home.e2e.ts > home [app, default]: hit');
    expect(warmed.explained).toContain(`reaches [app, default]: not kept: requested http://127.0.0.1:${port}, whose target declares no app.root`);
    expect(warmed.explained).toContain('reaches [other, default]: not cacheable: app declares no root');
  });

  it('runs a test again when the run does not select the target of an app it requested', async () => {
    const port = await freePort();
    const project = fixture({
      extraTargets: `, { name: 'other', engine, app: { url: 'http://127.0.0.1:${port}', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '${port}' } }, root: 'other' } }`,
      files: { ...OTHER_APP, 'tests/reaches.e2e.ts': `import { test } from 'e2e';\n\ntest('reaches', async () => {\n  await (await fetch('http://127.0.0.1:${port}/other')).text();\n});\n` },
    });

    const warmed = await warm(project);
    expect(warmed.explained).toContain('reaches [app, default]: hit');

    const alone = await cacheRun(project, {}, ['app']);
    expect(alone.explained).toContain('reaches [app, default]: miss: a target whose app it requested is not selected');
    expect(alone.explained).toContain('home [app, default]: hit');
  });

  it('keeps no pass of a test that requested the app of a target the run does not select, and names the target', async () => {
    const port = await freePort();
    const project = fixture({
      extraTargets: `, { name: 'other', engine, app: { url: 'http://127.0.0.1:${port}', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '${port}' } }, root: 'other' } }`,
      files: { ...OTHER_APP, 'tests/reaches.e2e.ts': `import { test } from 'e2e';\n\ntest('reaches', async () => {\n  await (await fetch('http://127.0.0.1:${port}/other')).text();\n});\n` },
    });
    await outsideServer(project.root, port);

    await cacheRun(project, {}, ['app']);
    const again = await cacheRun(project, {}, ['app']);
    expect(again.explained).toContain('home [app, default]: hit');
    expect(again.explained).toContain(`reaches [app, default]: not kept: requested http://127.0.0.1:${port}, the app of target "other", which this run does not select`);
  });

  it('keeps no pass of a test that requested the app of another target whose command env is known only once it starts', async () => {
    const port = await freePort();
    const project = fixture({
      extraTargets: `, { name: 'other', engine, app: { url: 'http://127.0.0.1:${port}', command: { executable: process.execPath, args: ['server.mjs'], env: () => ({ PORT: '${port}' }) }, root: 'other' } }`,
      files: {
        'other/app/layout.tsx': OTHER_APP['other/app/layout.tsx'],
        'other/app/page.tsx': OTHER_APP['other/app/page.tsx'],
        'tests/reaches.e2e.ts': `import { test } from 'e2e';\n\ntest('reaches', async () => {\n  await (await fetch('http://127.0.0.1:${port}/other')).text();\n});\n`,
      },
    });

    const warmed = await warm(project);
    expect(warmed.explained).toContain('home [app, default]: hit');
    expect(warmed.explained).toContain(`reaches [app, default]: not kept: requested http://127.0.0.1:${port}, whose app env is known only once its command starts`);
  });

  it('runs a test again when a page of another target changed that its browser session requested', async () => {
    const port = await freePort();
    const project = fixture({
      extraTargets: `, { name: 'other', engine, app: { url: 'http://127.0.0.1:${port}', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '${port}' } }, root: 'other' } }`,
      files: { ...OTHER_APP, 'other/app/about/page.tsx': 'export default function About() {\n  return null;\n}\n' },
      requestUrl: `http://127.0.0.1:${port}/about`,
    });

    const warmed = await warm(project);
    expect(warmed.explained).toContain('home [app, default]: hit');

    writeFileSync(path.join(project.root, 'other', 'app', 'about', 'page.tsx'), 'export default function About() {\n  return "edited";\n}\n');
    settle();
    const edited = await cacheRun(project);
    expect(edited.explained).toContain('home [app, default]: miss: changed: other/app/about/page.tsx');
  });

  it('runs a test again when a process the run did not start serves the app of another target it requested', async () => {
    const port = await freePort();
    const project = fixture({
      extraTargets: `, { name: 'other', engine, app: { url: 'http://127.0.0.1:${port}', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '${port}' }, reuseExisting: true }, root: 'other' } }`,
      files: { ...OTHER_APP, 'tests/reaches.e2e.ts': `import { test } from 'e2e';\n\ntest('reaches', async () => {\n  await (await fetch('http://127.0.0.1:${port}/other')).text();\n});\n` },
    });

    const warmed = await warm(project);
    expect(warmed.explained).toContain('reaches [app, default]: hit');

    await outsideServer(project.root, port);
    const outside = await cacheRun(project);
    expect(outside.explained).toContain('reaches [app, default]: miss: a process the run did not start serves the app');
    expect(outside.explained).toContain('home [app, default]: hit');
  });

  it('hashes the env values a test read with a key kept apart from the output, and runs the test again once without the key', async () => {
    const project = fixture({
      files: {
        'tests/token.e2e.ts': `import { test } from 'e2e';\n\ntest('token', async () => {\n  if (process.env.FIXTURE_TOKEN !== 'hunter2') throw new Error('no token');\n});\n`,
      },
    });
    const env = { FIXTURE_TOKEN: 'hunter2' };

    const warmed = await warm(project, env);
    expect(warmed.reused('token'), warmed.explained).toBe(true);

    const keyFile = path.join(project.root, 'node_modules', '.cache', 'e2e', 'result-cache-env.key');
    const key = readFileSync(keyFile, 'utf8');
    const record = readFileSync(path.join(project.root, '.e2e', 'result-cache.json'), 'utf8');
    const { inputs }: { inputs: [string, string][] } = JSON.parse(record);
    const [row, hash] = inputs.find(([name]) => name.startsWith('env:') && name.split(/[:,]/u).includes('FIXTURE_TOKEN')) ?? [''];
    const values = JSON.stringify(row.split(/[:,]/u).slice(1).map((name) => ({ ...LOCAL_ENV, ...env })[decodeURIComponent(name)] ?? null));
    expect(hash).toBe(createHmac('sha256', key).update(values).digest('hex'));
    expect(record).not.toContain(sha256(values));

    rmSync(keyFile);
    const keyless = await cacheRun(project, env);
    expect(keyless.reused('token'), keyless.explained).toBe(false);
    expect(keyless.explained).toContain('token [app, default]: miss: changed settings: the env hash key was recreated');

    const rekeyed = await cacheRun(project, env);
    expect(rekeyed.reused('token'), rekeyed.explained).toBe(true);
    expect(readFileSync(keyFile, 'utf8')).not.toBe(key);
  });

  it('says why it reuses no pass when the key env values are hashed with cannot be read', async () => {
    const project = fixture();

    expect((await warm(project)).cached).toBe(true);

    writeFileSync(path.join(project.root, 'node_modules', '.cache', 'e2e', 'result-cache-env.key'), 'not a key');
    const unreadable = await cacheRun(project);
    expect(unreadable.cached).toBe(false);
    expect(unreadable.explained).toContain('result-cache-env.key, the key env values are hashed with, holds no key');
  });

  it('runs every test of a file again when an env key the afterAll after its last test read changed', async () => {
    const project = fixture({
      files: {
        'tests/torn.e2e.ts': `import { afterAll, test } from 'e2e';\n\nafterAll(() => {\n  if (process.env.TEARDOWN === 'broken') throw new Error('teardown failed');\n});\n\ntest('torn', async () => {});\n\ntest('torn last', async () => {});\n`,
      },
    });

    const warmed = await warm(project);
    expect([warmed.reused('torn'), warmed.reused('torn last')], warmed.explained).toEqual([true, true]);

    const changed = await cacheRun(project, { TEARDOWN: 'broken' });
    expect([changed.reused('torn'), changed.reused('torn last')], changed.explained).toEqual([false, false]);
    expect(changed.explained).toContain('TEARDOWN');
  });

  it('runs a test again when an env key the teardown of a worker fixture it used read changed', async () => {
    const project = fixture({
      files: {
        'tests/fixtures.ts': `import { test as base } from 'e2e';\n\nexport const test = base.extend<{}, { resource: string }>({\n  resource: [async ({}, use) => {\n    await use('ready');\n    if (process.env.TEARDOWN === 'broken') throw new Error('teardown failed');\n  }, { scope: 'worker' }],\n});\n`,
        'tests/pooled.e2e.ts': `import { test } from './fixtures.ts';\n\ntest('pooled', async ({ resource }) => {\n  if (resource !== 'ready') throw new Error(resource);\n});\n`,
      },
    });

    const warmed = await warm(project);
    expect(warmed.reused('pooled'), warmed.explained).toBe(true);

    const changed = await cacheRun(project, { TEARDOWN: 'broken' });
    expect(changed.reused('pooled'), changed.explained).toBe(false);
    expect(changed.explained).toContain('TEARDOWN');
  });

  it('keeps no pass of a file whose afterAll requested a path after its last test, as the env keys the afterAll read are not known', async () => {
    const project = fixture({
      files: {
        'tests/hooked.e2e.ts': `import { afterAll, test } from 'e2e';\n\nafterAll(async () => {\n  if (process.env.HOOK === 'broken') throw new Error('hook failed');\n  await fetch('http://127.0.0.1:65535/hook').catch(() => undefined);\n});\n\ntest('hooked', async () => {});\n\ntest('hooked last', async () => {});\n`,
      },
    });

    const warmed = await warm(project);
    expect([warmed.reused('home'), warmed.reused('hooked'), warmed.reused('hooked last')], warmed.explained).toEqual([true, false, false]);
    expect(warmed.explained).toContain('hooked [app, default]: not kept: what a test or hook of its file read is unknown');
  });

  it('keeps no pass of a file whose describe block afterAll requested a path after its test, though a later test of the file read nothing unknown', async () => {
    const project = fixture({
      files: {
        'tests/scoped.e2e.ts': `import { afterAll, describe, test } from 'e2e';\n\ndescribe('first', () => {\n  afterAll(async () => {\n    await fetch('http://127.0.0.1:65535/hook').catch(() => undefined);\n  });\n\n  test('scoped', async () => {});\n});\n\ntest('scoped after', async () => {});\n`,
      },
    });

    const warmed = await warm(project);
    expect([warmed.reused('home'), warmed.reused('scoped'), warmed.reused('scoped after')], warmed.explained).toEqual([true, false, false]);
    expect(warmed.explained).toContain('scoped after [app, default]: not kept: what a test or hook of its file read is unknown');
  });

  it('keeps no pass of a file whose afterAll requested a path after a last test the cache does not keep', async () => {
    const project = fixture({
      files: {
        'tests/tail.e2e.ts': `import { afterAll, test } from 'e2e';\n\nafterAll(async () => {\n  await fetch('http://127.0.0.1:65535/hook').catch(() => undefined);\n});\n\ntest('tail', async () => {});\n\ntest('tail last', { trace: 'on' }, async () => {});\n`,
      },
    });

    const warmed = await warm(project);
    expect([warmed.reused('home'), warmed.reused('tail')], warmed.explained).toEqual([true, false]);
    expect(warmed.explained).toContain('tail [app, default]: not kept: what a test or hook of its file read is unknown');
  });

  it('runs a test again when an env key the afterAll of a serial group after it in its file read changed', async () => {
    const project = fixture({
      files: {
        'tests/grouped.e2e.ts': `import { afterAll, describe, test } from 'e2e';\n\ntest('before group', async () => {});\n\ndescribe('group', { serial: true }, () => {\n  afterAll(() => {\n    if (process.env.GROUP_TEARDOWN === 'broken') throw new Error('teardown failed');\n  });\n\n  test('member', async () => {});\n});\n`,
      },
    });

    const warmed = await warm(project);
    expect(warmed.reused('before group'), warmed.explained).toBe(true);

    const changed = await cacheRun(project, { GROUP_TEARDOWN: 'broken' });
    expect(changed.reused('before group'), changed.explained).toBe(false);
    expect(changed.explained).toContain('GROUP_TEARDOWN');
  });

  it('runs a test again when a page changed that a test of its file the cache does not keep requested, though another kept test requested it too', async () => {
    const port = await freePort();
    const fetchAbout = `await (await fetch('http://127.0.0.1:${port}/about')).text();`;
    const project = fixture({
      extraTargets: `, { name: 'other', engine, app: { url: 'http://127.0.0.1:${port}', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '${port}' } }, root: 'other' } }`,
      files: {
        ...OTHER_APP,
        'other/app/about/page.tsx': 'export default function About() {\n  return null;\n}\n',
        'tests/spread.e2e.ts': `import { test } from 'e2e';\n\ntest('first', async () => {});\n\ntest('also', async () => {\n  ${fetchAbout}\n});\n\ntest('traced', { trace: 'on' }, async () => {\n  ${fetchAbout}\n});\n`,
      },
    });

    const warmed = await warm(project);
    expect(warmed.explained).toContain('first [app, default]: hit');

    writeFileSync(path.join(project.root, 'other', 'app', 'about', 'page.tsx'), 'export default function About() {\n  return "edited";\n}\n');
    settle();
    const edited = await cacheRun(project);
    expect(edited.explained).toContain('first [app, default]: miss: changed: other/app/about/page.tsx');
  });

  it.each([
    ['the last test of its file', ''],
    ['a test of its file that failed', "\n\ntest('broken', async () => {\n  throw new Error('broken');\n});"],
  ])('runs a test again when a route changed that the app requested while the afterAll after %s ran', async (_case, failing) => {
    const port = await freePort();
    const about = `await (await fetch('http://127.0.0.1:${port}/about')).text();`;
    const project = fixture({
      app: `{ url: 'http://127.0.0.1:${port}', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '${port}' } }, root: '.' }`,
      // The app asks itself for /api/data only on the second request for
      // /about, which the afterAll makes.
      server: `import { createServer } from 'node:http';\nimport { readFileSync } from 'node:fs';\n\nlet abouts = 0;\n\ncreateServer(async (request, response) => {\n  if (request.url === '/about' && ++abouts === 2) await (await fetch('http://127.0.0.1:' + process.env.PORT + '/api/data')).text();\n  response.end(readFileSync('local/content.txt', 'utf8'));\n}).listen(Number(process.env.PORT), '127.0.0.1');\n`,
      files: {
        'app/about/page.tsx': 'export default function About() {\n  return null;\n}\n',
        'app/api/data/route.ts': "export function GET() {\n  return new Response('one');\n}\n",
        'tests/home.e2e.ts': `import { afterAll, test } from 'e2e';\n\nafterAll(async () => {\n  ${about}\n});\n\ntest('home', async () => {\n  ${about}\n});${failing}\n`,
      },
    });

    expect((await warm(project)).cached).toBe(true);

    writeFileSync(path.join(project.root, 'app', 'api', 'data', 'route.ts'), "export function GET() {\n  return new Response('two');\n}\n");
    settle();
    const changed = await cacheRun(project);
    expect(changed.cached, changed.explained).toBe(false);
    expect(changed.explained).toContain('miss: changed: app/api/data/route.ts');
  });

  it('runs a test again when a route changed that the app requested while the afterAll of a serial group after it ran', async () => {
    const port = await freePort();
    const about = `await (await fetch('http://127.0.0.1:${port}/about')).text();`;
    const project = fixture({
      app: `{ url: 'http://127.0.0.1:${port}', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '${port}' } }, root: '.' }`,
      // The app asks itself for /api/data only on the second request for
      // /about, which the afterAll makes.
      server: `import { createServer } from 'node:http';\nimport { readFileSync } from 'node:fs';\n\nlet abouts = 0;\n\ncreateServer(async (request, response) => {\n  if (request.url === '/about' && ++abouts === 2) await (await fetch('http://127.0.0.1:' + process.env.PORT + '/api/data')).text();\n  response.end(readFileSync('local/content.txt', 'utf8'));\n}).listen(Number(process.env.PORT), '127.0.0.1');\n`,
      files: {
        'app/about/page.tsx': 'export default function About() {\n  return null;\n}\n',
        'app/api/data/route.ts': "export function GET() {\n  return new Response('one');\n}\n",
        'tests/home.e2e.ts': `import { afterAll, describe, test } from 'e2e';\n\ntest('home', async () => {\n  ${about}\n});\n\ndescribe('group', { serial: true }, () => {\n  afterAll(async () => {\n    ${about}\n  });\n\n  test('member', async () => {});\n});\n`,
      },
    });

    expect((await warm(project)).cached).toBe(true);

    writeFileSync(path.join(project.root, 'app', 'api', 'data', 'route.ts'), "export function GET() {\n  return new Response('two');\n}\n");
    settle();
    const changed = await cacheRun(project);
    expect(changed.cached, changed.explained).toBe(false);
    expect(changed.explained).toContain('home [app, default]: miss: changed: app/api/data/route.ts');
  });

  it('runs a test again when a page changed that the afterAll of its file requested, though only a later test requested it before', async () => {
    const port = await freePort();
    const fetchAbout = `await (await fetch('http://127.0.0.1:${port}/about')).text();`;
    const project = fixture({
      extraTargets: `, { name: 'other', engine, app: { url: 'http://127.0.0.1:${port}', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '${port}' } }, root: 'other' } }`,
      files: {
        ...OTHER_APP,
        'other/app/about/page.tsx': 'export default function About() {\n  return null;\n}\n',
        'tests/torn.e2e.ts': `import { afterAll, test } from 'e2e';\n\nafterAll(async () => {\n  ${fetchAbout}\n});\n\ntest('first', async () => {});\n\ntest('last', async () => {\n  ${fetchAbout}\n});\n`,
      },
    });

    const warmed = await warm(project);
    expect(warmed.explained).toContain('first [app, default]: hit');

    writeFileSync(path.join(project.root, 'other', 'app', 'about', 'page.tsx'), 'export default function About() {\n  return "edited";\n}\n');
    settle();
    const edited = await cacheRun(project);
    expect(edited.explained).toContain('first [app, default]: miss: changed: other/app/about/page.tsx');
  });

  it('keeps a pass that depends on a tracked link outside the app that leads nowhere, and runs the test again once the link leads to a file', async () => {
    // An import by a name known only at runtime makes every file of the repository count for the test.
    const project = fixture({
      root: 'apps/web',
      files: { 'apps/web/tests/loaded.e2e.ts': `import { test } from 'e2e';\n\ntest('loaded', async () => {\n  await import(['node', 'os'].join(':'));\n});\n` },
    });
    const link = path.join(project.dir, '.codex', 'skills', 'docs');
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync('../../missing', link);
    commitFiles(project.dir, { elsewhere: 'there\n' }, 'link');
    settle();

    const warmed = await warm(project);
    expect(warmed.reused('loaded'), warmed.explained).toBe(true);

    rmSync(link);
    symlinkSync('../../elsewhere', link);
    settle();
    const retargeted = await cacheRun(project);
    expect(retargeted.reused('loaded'), retargeted.explained).toBe(false);
    expect(retargeted.explained).toContain('loaded [app, default]: miss: changed: ../../.codex/skills/docs');
  });

  describe('keeps no pass served by an app process the run did not observe', () => {
    it('when the run reused a process already serving the app', async () => {
      const port = await freePort();
      const project = fixture({ app: `{ url: 'http://127.0.0.1:${port}', command: { executable: process.execPath, args: ['server.mjs'], reuseExisting: true }, root: '.' }` });
      await outsideServer(project.root, port);

      const warmed = await warm(project);
      expect(warmed.cached, warmed.explained).toBe(false);
    });

    it('when a process the run did not start serves the app after the run kept the pass', async () => {
      const port = await freePort();
      const project = fixture({ app: `{ url: 'http://127.0.0.1:${port}', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '${port}' }, reuseExisting: true }, root: '.' }` });

      const warmed = await warm(project);
      expect(warmed.cached, warmed.explained).toBe(true);

      await outsideServer(project.root, port);
      const served = await cacheRun(project);
      expect(served.cached, served.explained).toBe(false);
      expect(served.explained).toContain('miss: a process the run did not start serves the app');
    });

    it('when the app has no command and is served on this machine', async () => {
      const port = await freePort();
      const project = fixture({ app: `{ url: 'http://127.0.0.1:${port}' }` });
      await outsideServer(project.root, port);

      const warmed = await warm(project);
      expect(warmed.cached, warmed.explained).toBe(false);
    });

    it('when the command starts the server with NODE_OPTIONS of its own', async () => {
      const launcher = `import { spawn } from 'node:child_process';

const child = spawn(process.execPath, ['server.mjs'], { stdio: 'inherit', env: { ...process.env, NODE_OPTIONS: '' } });
process.on('SIGTERM', () => child.kill('SIGTERM'));
child.on('exit', (code) => process.exit(code ?? 0));
`;
      const project = fixture({
        app: `{ url: 'http://127.0.0.1:0', command: { executable: process.execPath, args: ['launcher.mjs'], env: { PORT: '{port}' } }, root: '.' }`,
        files: { 'launcher.mjs': launcher },
      });

      const warmed = await warm(project);
      expect(warmed.cached, warmed.explained).toBe(false);
    });
  });

  describe('agent steps', () => {
    /** The fixture with a read-only custom replay store whose every read is a hit on `recording.json`. */
    function agentFixture(recording: unknown) {
      return fixture({
        config: `cache: { store: { writable: false, read: async () => ({ status: 'hit', entry: JSON.parse(readFileSync(new URL('./recording.json', import.meta.url), 'utf8')), bytes: 1 }), write: async () => undefined } },`,
        files: { 'recording.json': JSON.stringify(recording) },
      });
    }

    /**
     * Rewrites the kept pass as one with an agent step in `mode` that
     * replays `entry`, with the hash of `recording` as the replay read it:
     * what the record would hold had the test run that step.
     */
    function withAgentStep(project: FixtureProject & { readonly root: string }, mode: string, recording: unknown): void {
      const record = readRecord(project);
      const entry = 'a'.repeat(64);

      for (const kept of Object.values(record.entries)) {
        for (const attempt of kept.attempts) {
          attempt.steps = [
            {
              id: `${attempt.id}:0`,
              index: 0,
              kind: 'agent',
              api: 'agent.act',
              label: 'submits',
              source: { file: 'tests/home.e2e.ts', line: 3, column: 1 },
              status: 'passed',
              startedAt: attempt.startedAt,
              durationMs: 1,
              events: [],
              artifacts: [],
              metrics: { modelCalls: 0, actionSteps: 1, observationBytes: 0, contextBytes: 0, ledgerBytes: 0 },
              cache: mode === 'missed' ? { mode, reason: 'no-entry', replayedActions: 0, totalActions: 1, entry } : { mode, replayedActions: 1, totalActions: 1, entry, recording: sha256(JSON.stringify(recording)) },
            },
          ];
        }
      }

      // The record's digest covers the rest of it, so the rewrite digests it again.
      const rest = Object.fromEntries(Object.entries(record).filter(([name]) => name !== 'digest'));
      writeFileSync(path.join(project.root, '.e2e', 'result-cache.json'), JSON.stringify({ ...rest, digest: sha256(JSON.stringify(rest)) }));
    }

    it('reuses a pass whose agent step replayed its recording whole', async () => {
      const project = agentFixture(RECORDING);
      expect((await warm(project)).cached).toBe(true);

      withAgentStep(project, 'self-finalized', RECORDING);
      const reused = await cacheRun(project);
      expect(reused.cached, reused.explained).toBe(true);
    });

    it('does not reuse a pass whose agent step missed the replay cache', async () => {
      const project = agentFixture(RECORDING);
      expect((await warm(project)).cached).toBe(true);

      withAgentStep(project, 'missed', RECORDING);
      const missed = await cacheRun(project);
      expect(missed.cached, missed.explained).toBe(false);
    });

    it('does not reuse a pass whose recording the replay would not accept', async () => {
      const invalid = { ...RECORDING, payload: { ...RECORDING.payload, actions: [] } };
      const project = agentFixture(invalid);
      expect((await warm(project)).cached).toBe(true);

      withAgentStep(project, 'self-finalized', invalid);
      const rejected = await cacheRun(project);
      expect(rejected.cached, rejected.explained).toBe(false);
    });
  });

  it('keeps a pass another run dropped meanwhile out of the record', async () => {
    const gate = mkdtempSync(path.join(os.tmpdir(), 'e2e-result-cache-gate-'));
    cleanups.push(() => rmSync(gate, { recursive: true, force: true }));
    const project = fixture({
      files: {
        'tests/gate.e2e.ts': `import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'e2e';

test('gate', async () => {
  const gate = process.env.GATE_DIR;
  if (gate === undefined) return;
  writeFileSync(path.join(gate, 'waiting'), '');
  while (!existsSync(path.join(gate, 'release'))) await new Promise((resolve) => setTimeout(resolve, 20));
});
`,
      },
    });

    expect((await warm(project)).cached).toBe(true);

    // The gated run sets an env key only `gate` reads, so it reuses `home`, runs `gate`, and writes the record.
    const cli = (args: readonly string[], env: NodeJS.ProcessEnv) =>
      new Promise<number | null>((resolve) => {
        spawn(process.execPath, [CLI, 'run', ...args], { cwd: project.root, env: { ...LOCAL_ENV, ...env }, stdio: 'ignore' }).on('exit', resolve);
      });

    const gated = cli(['--result-cache', 'nextjs'], { GATE_DIR: gate });

    while (!existsSync(path.join(gate, 'waiting'))) await new Promise((resolve) => setTimeout(resolve, 20));

    // A run without the cache that sees `home` fail takes its pass out of the record.
    expect(await cli(['tests/home.e2e.ts'], { FAIL: '1' })).toBe(1);

    writeFileSync(path.join(gate, 'release'), '');
    expect(await gated).toBe(0);

    const after = await cacheRun(project);
    expect(after.cached, after.explained).toBe(false);
  });

  it('keeps no pass a run without the cache dropped meanwhile from the record of another key', async () => {
    const gate = mkdtempSync(path.join(os.tmpdir(), 'e2e-result-cache-gate-'));
    cleanups.push(() => rmSync(gate, { recursive: true, force: true }));
    const project = fixture({
      app: `{ url: 'http://127.0.0.1:0', command: { executable: process.execPath, args: ['server.mjs'], env: { PORT: '{port}' }, inheritEnv: ['KEY_PART'] }, root: '.' }`,
      files: {
        'tests/gate.e2e.ts': `import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'e2e';

test('gate', async () => {
  const gate = process.env.GATE_DIR;
  if (gate === undefined) return;
  writeFileSync(path.join(gate, 'waiting'), '');
  while (!existsSync(path.join(gate, 'release'))) await new Promise((resolve) => setTimeout(resolve, 20));
});
`,
      },
    });

    expect((await warm(project)).cached).toBe(true);

    const cli = (args: readonly string[], env: NodeJS.ProcessEnv) =>
      new Promise<number | null>((resolve) => {
        spawn(process.execPath, [CLI, 'run', ...args], { cwd: project.root, env: { ...LOCAL_ENV, ...env }, stdio: 'ignore' }).on('exit', resolve);
      });

    const gated = cli(['--result-cache', 'nextjs'], { GATE_DIR: gate });

    while (!existsSync(path.join(gate, 'waiting'))) await new Promise((resolve) => setTimeout(resolve, 20));

    // A run under another key writes its own record, and a run without the cache that sees `home` fail takes `home` out of it.
    expect(await cli(['--result-cache', 'nextjs'], { KEY_PART: 'other' })).toBe(0);
    expect(await cli(['tests/home.e2e.ts'], { FAIL: '1' })).toBe(1);

    writeFileSync(path.join(gate, 'release'), '');
    expect(await gated).toBe(0);

    const after = await cacheRun(project);
    expect(after.cached, after.explained).toBe(false);
  });

  it('keeps no pass of a test that a run failed after another run kept its pass', async () => {
    const gate = mkdtempSync(path.join(os.tmpdir(), 'e2e-result-cache-gate-'));
    cleanups.push(() => rmSync(gate, { recursive: true, force: true }));
    const project = fixture({
      files: {
        'tests/home.e2e.ts': `import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'e2e';

test('home', async () => {
  const gate = process.env.GATE_DIR;
  if (gate === undefined) return;
  writeFileSync(path.join(gate, 'waiting'), '');
  while (!existsSync(path.join(gate, 'release'))) await new Promise((resolve) => setTimeout(resolve, 20));
  throw new Error('failing on purpose');
});
`,
      },
    });

    const failing = new Promise<number | null>((resolve) => {
      spawn(process.execPath, [CLI, 'run', '--result-cache', 'nextjs'], { cwd: project.root, env: { ...LOCAL_ENV, GATE_DIR: gate }, stdio: 'ignore' }).on('exit', resolve);
    });

    while (!existsSync(path.join(gate, 'waiting'))) await new Promise((resolve) => setTimeout(resolve, 20));

    const passing = await cacheRun(project);
    expect(passing.status).toBe('passed');
    expect(Object.keys(readRecord(project).entries)).toHaveLength(1);

    writeFileSync(path.join(gate, 'release'), '');
    expect(await failing).toBe(1);

    const after = await cacheRun(project);
    expect(after.cached, after.explained).toBe(false);
  });
});
