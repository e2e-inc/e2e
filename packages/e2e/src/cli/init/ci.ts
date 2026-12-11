/**
 * The CI pipeline `e2e init` writes: GitHub Actions or GitLab CI/CD, one job
 * per platform the config's targets run on. The web job runs on a hosted
 * Linux runner. The iOS and Android jobs build the app, boot a simulator or
 * an emulator, install the app, and run its targets; init writes the build
 * for Expo and bare React Native apps and a step to replace for anything else.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isAlias, isMap, isNode, isScalar, isSeq, parseAllDocuments, parseDocument, visit, type Document, type Scalar, type YAMLMap, type YAMLSeq } from 'yaml';
import { TARGET_KEYS } from '@e2e-dev/core/lib/config/app';
import { isRecord } from '@e2e-dev/core/lib/internal/objects';
import { targetName } from '@e2e-dev/core/lib/config/targets';
import { isEngineHandle } from '@e2e-dev/core/lib/engine/index';
import { isLoopbackHost } from '@e2e-dev/core/lib/internal/urls';
import { runScriptCommand, type PackageManager } from '../../internal/package-manager.ts';
import type { E2EConfig } from '../../run-types.ts';
import { DOCS_URL } from '../docs-url.ts';
import type { CiId } from './choices.ts';
import { GATEWAYS, type GatewayPreset } from './gateways.ts';

/** Where a service's pipeline goes, relative to the repository root. */
export interface CiFile {
  readonly file: string;
  /** Whether e2e already runs there, so init writes nothing. */
  readonly existing: boolean;
  /** For a file the main pipeline must include: the lines to add to it. */
  readonly include?: string;
  /** Something else the main pipeline needs before the included jobs can run. */
  readonly note?: string;
  /** Appended to every job name when the pipeline already has a job of one of those names. */
  readonly jobSuffix?: string;
}

export interface CiService {
  readonly id: CiId;
  readonly label: string;
  readonly hint: string;
  /** The docs page for the service's mobile jobs and everything init does not write. */
  readonly docs: string;
  locate(repositoryRoot: string): CiFile;
  render(context: WorkflowContext): string;
  /** How to give the run a model key it reads from the environment. */
  secretHint(name: string): string;
}

/** Where the GitHub Actions workflow goes, relative to the repository root. */
const GITHUB_WORKFLOW = '.github/workflows/e2e.yml';
/** GitLab's pipeline file, and the file init writes beside one that already exists. */
export const GITLAB_PIPELINE = '.gitlab-ci.yml';
const GITLAB_INCLUDED = '.gitlab/e2e.gitlab-ci.yml';

export const CI_SERVICES: readonly CiService[] = [
  {
    id: 'github-actions',
    label: 'GitHub Actions',
    hint: 'on every pull request and push to main',
    docs: '/ci/github-actions',
    locate: locateGithubWorkflow,
    render: (context) => renderGithubWorkflow(context),
    secretHint: (name) => `The workflow reads ${name} from the repository secrets; add it with gh secret set ${name}`,
  },
  {
    id: 'gitlab',
    label: 'GitLab CI/CD',
    hint: 'in every merge request and on the default branch',
    docs: '/ci/gitlab',
    locate: locateGitlabPipeline,
    render: (context) => renderGitlabPipeline(context),
    secretHint: (name) =>
      `The pipeline reads ${name} from the project's CI/CD variables; add it masked and hidden with glab variable set ${name} --masked --hidden --raw`,
  },
];

/** The service with this id. */
export function getCiService(id: CiId): CiService {
  const service = CI_SERVICES.find((entry) => entry.id === id);
  if (service === undefined) throw new Error(`unknown CI service: ${id}`);
  return service;
}

/** The keys whose values a service runs as shell: a GitHub step's `run`, an action's `script`, and a GitLab job's scripts. */
const COMMAND_KEYS = new Set(['run', 'script', 'before_script', 'after_script']);

/** `e2e run` as words of their own, which `e2e runner`, `test:e2e run`, and `cypress-e2e run` are not. */
const E2E_RUN = /(?:^|[\s;&|()'"`])e2e\s+run(?=$|[\s;&|()'"`])/u;

/**
 * Whether a pipeline file runs `e2e run` in one of its commands. The words
 * in a YAML or shell comment, or in a step's name, run nothing.
 */
function runsE2E(pipeline: string): boolean {
  let runs = false;
  visit(parseDocument(pipeline), {
    Pair(_key, pair) {
      if (!isScalar(pair.key) || !COMMAND_KEYS.has(String(pair.key.value)) || !isNode(pair.value)) return undefined;
      visit(pair.value, {
        Scalar(_index, command) {
          runs ||= String(command.value).split('\n').some((line) => E2E_RUN.test(line.replace(/(?:^|\s)#.*$/u, '')));
        },
      });
      return runs ? visit.BREAK : visit.SKIP;
    },
  });
  return runs;
}

/**
 * Where the GitHub workflow goes: `.github/workflows/e2e.yml`, unless that
 * file or another workflow already runs `e2e run`, in which case e2e is set up.
 */
function locateGithubWorkflow(root: string): CiFile {
  const workflows = path.join(root, '.github', 'workflows');
  const running = existsSync(workflows)
    ? readdirSync(workflows).filter((name) => /\.ya?ml$/u.test(name)).find((name) => runsE2E(readFileSync(path.join(workflows, name), 'utf8')))
    : undefined;
  if (running !== undefined) return { file: `.github/workflows/${running}`, existing: true };
  return { file: GITHUB_WORKFLOW, existing: existsSync(path.join(root, GITHUB_WORKFLOW)) };
}

/**
 * Where the GitLab job goes: `.gitlab-ci.yml` when the project has none, else
 * a file of its own that `.gitlab-ci.yml` includes, so init never edits the
 * project's pipeline. A pipeline file that already runs `e2e run` counts as set up.
 */
function locateGitlabPipeline(root: string): CiFile {
  const main = path.join(root, GITLAB_PIPELINE);
  if (!existsSync(main)) return { file: GITLAB_PIPELINE, existing: false };
  const pipeline = readFileSync(main, 'utf8');
  if (runsE2E(pipeline)) return { file: GITLAB_PIPELINE, existing: true };
  // The jobs run in GitLab's default `test` stage, which a pipeline that lists its own stages may leave out.
  const stages = gitlabStages(pipeline);
  // GitLab merges jobs of the same name across included files, so the jobs step aside for ones the pipeline already has.
  const taken = GITLAB_JOBS.some((name) => new RegExp(`^${name.replaceAll('.', '\\.')}\\s*:`, 'mu').test(pipeline));
  return {
    file: GITLAB_INCLUDED,
    existing: existsSync(path.join(root, GITLAB_INCLUDED)),
    include: `include:\n  - local: ${GITLAB_INCLUDED}`,
    ...(stages !== undefined && !stages.includes('test')
      ? { note: `The e2e jobs run in the test stage; add test to the stages in ${GITLAB_PIPELINE}` }
      : {}),
    ...(taken ? { jobSuffix: '-run' } : {}),
  };
}

/** The jobs the GitLab template defines, which an existing pipeline's own jobs must not share names with. */
const GITLAB_JOBS = ['e2e-web', '.e2e-mobile', 'e2e-ios', 'e2e-android'] as const;

/** The names a pipeline's top-level `stages:` lists, however the list is laid out; undefined without one. */
function gitlabStages(pipeline: string): string[] | undefined {
  const stages = parseAllDocuments(pipeline)
    .map((document) => {
      const node = document.get('stages', true);
      return isAlias(node) ? node.resolve(document) : node;
    })
    .find(isSeq);
  return stages?.items.map((item) => String(isScalar(item) ? item.value : item));
}

/** The Node version a pipeline sets up when the project pins none. */
const DEFAULT_NODE = '24';

const LOCKFILE: Record<PackageManager, string> = {
  npm: 'package-lock.json',
  pnpm: 'pnpm-lock.yaml',
  yarn: 'yarn.lock',
  bun: 'bun.lock',
};

/** What the workflow is rendered from; every path is POSIX and relative to the repository root, `''` for the root itself. */
export interface WorkflowContext {
  readonly manager: PackageManager;
  /** The e2e project: where `e2e.config.ts` is and the run starts. */
  readonly projectDir: string;
  /** Where the install runs and the lockfile is: the workspace root for a workspace member. */
  readonly installDir: string;
  /** A `.nvmrc` or `.node-version` file to read the Node version from. */
  readonly nodeVersionFile?: string;
  /** The major Node version that file names, for a service that takes a version rather than a file. */
  readonly nodeMajor?: string;
  /** The pnpm version to install when `package.json` has no `packageManager` field naming one. */
  readonly pnpmVersion?: string;
  /** Yarn 2 or later, whose frozen install is `--immutable`. */
  readonly yarnBerry?: boolean;
  /** The lockfile's name when it is not the manager's usual one, such as Bun's older `bun.lockb`. */
  readonly lockfile?: string;
  /** Environment variables the run reads from repository secrets of the same name. */
  readonly secrets: readonly string[];
  /** The jobs to write, each with the targets it runs. */
  readonly jobs: CiJobs;
  /**
   * The package.json script the web job runs before `e2e run`: the app's
   * production build, which the config serves in CI.
   */
  readonly webBuild?: string;
  /** Appended to every GitLab job name; see {@link CiFile.jobSuffix}. */
  readonly jobSuffix?: string;
  /** The browser engines whose browsers the web job installs; `['web']`, the template's, when absent or empty. */
  readonly browserEngines?: readonly BrowserEngine[];
  /** The browsers `@e2e-dev/bidi` installs in the web job; `['chromium']` when absent or empty. */
  readonly bidiBrowsers?: readonly BidiBrowser[];
}

/** A browser engine with its own browser install: Playwright's builds for `@e2e-dev/web`, the pinned BiDi builds for `@e2e-dev/bidi`. */
export type BrowserEngine = 'web' | 'bidi';

/** Every browser engine, in the order the web job installs their browsers. */
export const BROWSER_ENGINES: readonly BrowserEngine[] = ['web', 'bidi'];

/** A browser `@e2e-dev/bidi` installs a pinned build of. */
export type BidiBrowser = 'chromium' | 'firefox';

/** Every BiDi browser, in the order CI commands install them. */
const BIDI_BROWSERS: readonly BidiBrowser[] = ['chromium', 'firefox'];

/**
 * How the web job caches one engine's browsers: the cache directory on a
 * GitHub runner and the cache key's prefix, and on GitLab the variable that
 * moves the cache into the project, where GitLab caches it.
 */
const BROWSER_INSTALLS: Readonly<Record<BrowserEngine, {
  readonly githubCache: string;
  readonly key: string;
  readonly gitlabVariable: string;
  readonly gitlabCache: string;
}>> = {
  web: {
    githubCache: '~/.cache/ms-playwright',
    key: 'playwright',
    gitlabVariable: 'PLAYWRIGHT_BROWSERS_PATH',
    gitlabCache: '.cache/ms-playwright',
  },
  bidi: {
    githubCache: '~/.cache/e2e-bidi',
    key: 'e2e-bidi',
    gitlabVariable: 'E2E_BIDI_BROWSERS_PATH',
    gitlabCache: '.cache/e2e-bidi',
  },
};

/** The template `npx ...` command that installs `engine`'s browsers and Linux system dependencies. */
function browserInstallCommand(engine: BrowserEngine, context: WorkflowContext): string {
  if (engine === 'web') return 'npx e2e-web install chromium --with-deps';
  const named = BIDI_BROWSERS.filter((browser) => context.bidiBrowsers?.includes(browser) === true);
  const selected: readonly BidiBrowser[] = named.length === 0 ? ['chromium'] : named;
  // `--only-shell` skips full Chrome for headless CI; Firefox has one build and no headless shell.
  const onlyShell = selected.includes('chromium') ? ' --only-shell' : '';
  return `npx e2e-bidi install ${selected.join(' ')} --with-deps${onlyShell}`;
}

/** The browser engines the web job installs for, the template's own when the context names none. */
function browserEngines(context: WorkflowContext): readonly BrowserEngine[] {
  const named = BROWSER_ENGINES.filter((engine) => context.browserEngines?.includes(engine) === true);
  return named.length === 0 ? ['web'] : named;
}

/**
 * The jobs a pipeline holds, one per platform. `web` runs every target that
 * is neither on a phone nor one no job can run (an Electron or a macOS app), or every
 * target at all when the config has none of those (`'all'`, no `--target`);
 * `ios` and `android` name their targets. A platform with no targets gets no
 * job.
 */
export interface CiJobs {
  readonly web?: readonly string[] | 'all';
  readonly ios?: { readonly targets: readonly string[]; readonly build: IosBuild };
  readonly android?: { readonly targets: readonly string[]; readonly build: AndroidBuild };
}

/**
 * How the iOS job builds the app for the simulator: Expo generates `ios/`
 * and builds it, a bare React Native app builds its workspace with
 * `xcodebuild`, and anything else gets a step that fails until it is replaced.
 */
export type IosBuild =
  | { readonly kind: 'expo' }
  | { readonly kind: 'react-native'; readonly workspace: string; readonly bundler: boolean }
  | { readonly kind: 'custom' };

/** How the Android job builds a release APK; `prebuild` when Expo still has to generate `android/`. */
export type AndroidBuild =
  | { readonly kind: 'expo'; readonly prebuild: boolean }
  | { readonly kind: 'react-native' }
  | { readonly kind: 'custom' };

/** A target as the pipeline sees it: its name, for `--target`, and the platform its engine drives. */
export interface CiTarget {
  readonly name: string;
  readonly platform: string;
}

/** Phone platforms run in their own job, on a runner with a simulator or an emulator. */
const PHONES = new Set(['ios', 'android']);

/**
 * Platforms init writes no job for, each with what running it takes and the
 * docs path that says how. An Electron app needs a display, which the web
 * job's runner has none of; a macOS app needs a Mac whose CI agent holds the
 * Accessibility permission.
 */
const NO_JOB: ReadonlyMap<string, { readonly needs: string; readonly docs: string }> = new Map([
  ['electron', { needs: 'an Electron app needs a display, so run it under xvfb-run on Linux', docs: '/electron#run-in-ci-on-linux' }],
  ['macos', { needs: 'a macOS app needs a Mac runner whose CI agent has the Accessibility permission', docs: '/desktop#set-up' }],
]);

/** Whether some job of the pipeline runs a target on this platform. */
export function hasJob(platform: string): boolean {
  return !NO_JOB.has(platform);
}

/** One line per platform the pipeline leaves out: its targets, what running them takes, and the docs page. */
export function withoutJobNotices(targets: readonly CiTarget[]): readonly string[] {
  return [...NO_JOB].flatMap(([platform, { needs, docs }]) => {
    const names = targets.filter((target) => target.platform === platform).map((target) => target.name);
    return names.length === 0 ? [] : [`No CI job runs ${names.join(', ')}: ${needs}; see ${DOCS_URL}${docs}`];
  });
}

/**
 * The jobs for a config's targets. iOS and Android targets get a job each;
 * the rest, web and HTTP-only alike, run in the web job, which names them
 * with `--target` only when the config has targets it does not run. A target
 * no job can run (`hasJob`) is in none.
 */
export function ciJobs(targets: readonly CiTarget[], builds: { ios: IosBuild; android: AndroidBuild }): CiJobs {
  const named = (platform: string) => targets.filter((target) => target.platform === platform).map((target) => target.name);
  const others = targets.filter((target) => !PHONES.has(target.platform) && hasJob(target.platform)).map((target) => target.name);
  return {
    ...(others.length === 0 ? {} : { web: others.length < targets.length ? others : 'all' }),
    ...(named('ios').length === 0 ? {} : { ios: { targets: named('ios'), build: builds.ios } }),
    ...(named('android').length === 0 ? {} : { android: { targets: named('android'), build: builds.android } }),
  };
}

/**
 * The targets of a loaded config, named and placed by the rules `e2e run`
 * resolves them with. A target those rules reject is left out; `e2e run`
 * would refuse it too.
 */
export function configTargets(config: E2EConfig): CiTarget[] {
  return (Array.isArray(config.targets) ? config.targets : []).flatMap((target: unknown) => {
    if (!isRecord(target) || Object.keys(target).some((key) => !TARGET_KEYS.has(key))) return [];
    const { engine } = target;
    if (!isEngineHandle(engine)) return [];
    const name = targetName(target, engine.platform);
    return typeof name === 'string' ? [{ name, platform: engine.platform }] : [];
  });
}

/** Where every build writes the APK the Android job installs. */
const APK = 'android/app/build/outputs/apk/release/app-release.apk';

/**
 * The app build for each phone platform, from the project's package.json and
 * native folders: Expo when it depends on `expo`, bare React Native when it
 * depends on `react-native` and has the native project, else custom.
 */
export function detectMobileBuilds(projectDir: string, dependsOn: (name: string) => boolean): { ios: IosBuild; android: AndroidBuild } {
  const ios = path.join(projectDir, 'ios');
  const workspace = existsSync(ios) && statSync(ios).isDirectory()
    ? readdirSync(ios).find((name) => name.endsWith('.xcworkspace') && name !== 'Pods.xcworkspace')
    : undefined;
  const gradle = existsSync(path.join(projectDir, 'android', 'gradlew'));
  if (dependsOn('expo')) {
    return { ios: { kind: 'expo' }, android: { kind: 'expo', prebuild: !gradle } };
  }
  if (dependsOn('react-native')) {
    return {
      ios: workspace === undefined
        ? { kind: 'custom' }
        : { kind: 'react-native', workspace: workspace.replace(/\.xcworkspace$/u, ''), bundler: existsSync(path.join(projectDir, 'Gemfile')) },
      android: gradle ? { kind: 'react-native' } : { kind: 'custom' },
    };
  }
  return { ios: { kind: 'custom' }, android: { kind: 'custom' } };
}

/** The iOS build's commands and the comment above them; every build leaves the `.app` under `build/`. */
function iosBuild(manager: PackageManager, build: IosBuild): { comment: string; lines: string[] } {
  switch (build.kind) {
    case 'expo':
      return {
        comment: ' Expo generates ios/ (CNG): expo run:ios prebuilds it, installs the pods, and builds without a simulator.',
        lines: [exec(manager, 'expo run:ios --configuration Release --device generic --no-bundler --output build/ios')],
      };
    case 'react-native':
      return {
        comment: ' Installs the pods, then builds the workspace for the simulator into build/.',
        lines: [
          ...(build.bundler ? ['bundle install', '(cd ios && bundle exec pod install)'] : ['(cd ios && pod install)']),
          `xcodebuild -workspace ios/${build.workspace}.xcworkspace -scheme ${build.workspace} -configuration Release -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' -derivedDataPath build`,
        ],
      };
    case 'custom':
      return {
        comment: ' Replace this step with your app\'s Release build for the iOS simulator, with the .app under build/.',
        lines: ['echo "Replace this step with your app\'s build for the simulator, with the .app under build/" >&2', 'exit 1'],
      };
  }
}

/** The Android build's commands and the comment above them; every build writes the APK at {@link APK}. */
function androidBuild(manager: PackageManager, build: AndroidBuild): { comment: string; lines: string[] } {
  const gradle = '(cd android && ./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64)';
  switch (build.kind) {
    case 'expo':
      return {
        comment: ' Expo generates android/ (CNG) and signs release builds with the debug keystore.\n Only the emulator\'s ABI: building all four takes about 25 minutes longer.',
        lines: [...(build.prebuild ? [exec(manager, 'expo prebuild --platform android --no-install')] : []), gradle],
      };
    case 'react-native':
      return {
        comment: ' Only the emulator\'s ABI: building all four takes about 25 minutes longer.',
        lines: [gradle],
      };
    case 'custom':
      return {
        comment: ` Replace this step with your app's release build, an APK at ${APK}.`,
        lines: [`echo "Replace this step with your app's build, an APK at ${APK}" >&2`, 'exit 1'],
      };
  }
}

/**
 * The command that runs a package's bin in a pipeline file. It differs from
 * `execCommand` on purpose: CI files use the short forms the CI docs and
 * vendor examples use (`npx`, `bunx`), not `npm exec --` or `bun run`.
 */
function exec(manager: PackageManager, command: string): string {
  switch (manager) {
    case 'npm':
      return `npx ${command}`;
    case 'pnpm':
      return `pnpm exec ${command}`;
    case 'yarn':
      return `yarn ${command}`;
    case 'bun':
      return `bunx ${command}`;
  }
}

/** The install that fails instead of updating the lockfile. */
function frozenInstall(manager: PackageManager, yarnBerry: boolean): string {
  switch (manager) {
    case 'npm':
      return 'npm ci';
    case 'pnpm':
      return 'pnpm install --frozen-lockfile';
    case 'yarn':
      return yarnBerry ? 'yarn install --immutable' : 'yarn install --frozen-lockfile';
    case 'bun':
      return 'bun install --frozen-lockfile';
  }
}

/** `dir/file`, or `file` at the root. */
function join(dir: string, file: string): string {
  return dir === '' ? file : `${dir}/${file}`;
}

/** Options that print a template back the way it is written: no wrapping, `[main]` without padding. */
const STRINGIFY = { lineWidth: 0, flowCollectionPadding: false } as const;

/**
 * A pipeline template from `templates/ci/`, shipped beside `dist/`. Each is
 * a complete pipeline for npm at the repository root, so linters and the
 * docs read it as it is; init edits a copy for the project.
 */
function readTemplate(name: string): Document {
  return parseDocument(readFileSync(new URL(`../../../templates/ci/${name}`, import.meta.url), 'utf8'));
}

/**
 * A template's `npx <bin> ...` command for the project's package manager. A
 * template `--target` takes the job's target names, or goes for `'all'`.
 */
function templateCommand(manager: PackageManager, template: string, targets?: readonly string[] | 'all'): string {
  const bare = template.replace(/^npx /u, '');
  if (targets === undefined) return exec(manager, bare);
  return exec(manager, bare.replace(/ --target \S+/u, targets === 'all' ? '' : ` --target ${targets.join(',')}`));
}

/** The map in `items` whose `key` holds `value`, which the template guarantees. */
function findItem(items: readonly unknown[], key: string, matches: (value: string) => boolean): YAMLMap {
  const found = items.find((item): item is YAMLMap => isMap(item) && matches(String(item.get(key) ?? '')));
  if (found === undefined) throw new Error(`the CI template has no step with ${key} ${matches.toString()}`);
  return found;
}

/** Sets `key` in `map` right before `before`, or at the end when `before` is absent. */
function setBefore(doc: Document, map: YAMLMap, key: string, value: unknown, before: string): void {
  map.delete(key);
  const at = map.items.findIndex((pair) => isScalar(pair.key) && pair.key.value === before);
  const pair = doc.createPair(key, value);
  if (at === -1) map.items.push(pair);
  else map.items.splice(at, 0, pair);
}

/**
 * Sets up one GitHub job for the project: its working directory, the Node
 * version and cache, the package manager's own setup step, the frozen
 * install, and the lockfile in every cache key.
 */
function setUpGithubJob(doc: Document, job: YAMLMap, context: WorkflowContext): void {
  const { manager, projectDir, installDir } = context;
  const lockfile = join(installDir, context.lockfile ?? LOCKFILE[manager]);
  const steps = job.get('steps') as YAMLSeq;
  if (projectDir !== '') setBefore(doc, job, 'defaults', { run: { 'working-directory': projectDir } }, 'steps');

  const setupNode = findItem(steps.items, 'uses', (uses) => uses.startsWith('actions/setup-node@'));
  const nodeOptions = setupNode.get('with') as YAMLMap;
  if (context.nodeVersionFile !== undefined) {
    nodeOptions.delete('node-version');
    setBefore(doc, nodeOptions, 'node-version-file', context.nodeVersionFile, 'cache');
  }
  // setup-node caches the store of npm, pnpm, and Yarn; Bun keeps its own.
  if (manager === 'bun') nodeOptions.delete('cache');
  else nodeOptions.set('cache', manager);
  if (manager !== 'bun' && lockfile !== LOCKFILE[manager]) nodeOptions.set('cache-dependency-path', lockfile);

  const setup = (readTemplate('github-actions-setup.yml').get(manager) as YAMLSeq | undefined)?.items ?? [];
  if (manager === 'pnpm') {
    // Without a version, the action reads packageManager from the repository root's package.json unless told where the project's is.
    const options = context.pnpmVersion !== undefined
      ? { version: context.pnpmVersion }
      : installDir === '' ? undefined : { package_json_file: join(installDir, 'package.json') };
    if (options !== undefined) (setup[0] as YAMLMap).set('with', doc.createNode(options));
  }
  // setup-bun reads the version from the repository root's package.json unless told where the project's is.
  if (manager === 'bun' && installDir !== '') {
    (setup[0] as YAMLMap).set('with', doc.createNode({ 'bun-version-file': join(installDir, 'package.json') }));
  }
  steps.items.splice(steps.items.indexOf(setupNode), 0, ...setup);

  const install = findItem(steps.items, 'name', (name) => name === 'Install dependencies');
  install.set('run', frozenInstall(manager, context.yarnBerry === true));
  if (installDir !== projectDir) install.set('working-directory', installDir === '' ? '.' : installDir);

  for (const step of steps.items) {
    const options = isMap(step) ? step.get('with') : undefined;
    if (isMap(options) && typeof options.get('key') === 'string') {
      options.set('key', String(options.get('key')).replace(`hashFiles('${LOCKFILE.npm}')`, `hashFiles('${lockfile}')`));
    }
  }
}

/** Points the job's run step at its targets with the model keys, and its upload at the project's report. */
function finishGithubJob(doc: Document, job: YAMLMap, context: WorkflowContext, run: YAMLMap, targets: readonly string[] | 'all'): void {
  const steps = (job.get('steps') as YAMLSeq).items;
  const script = run.getIn(['with', 'script'], true);
  if (isScalar(script)) {
    // The emulator action runs a script, line by line, instead of a run step.
    script.value = String(script.value).split('\n').map((line) => (line.startsWith('npx ') ? templateCommand(context.manager, line, targets) : line)).join('\n');
    if (context.projectDir !== '') (run.get('with') as YAMLMap).set('working-directory', context.projectDir);
  } else {
    run.set('run', templateCommand(context.manager, String(run.get('run')), targets));
  }
  // The template's model key stands for the config's; the rest of the env, such as the emulator's E2E_DEVICE, stays.
  const kept = (run.get('env') as YAMLMap | undefined)?.items.filter((pair) => isScalar(pair.key) && pair.key.value !== TEMPLATE_SECRET) ?? [];
  const env = doc.createNode(Object.fromEntries(context.secrets.map((name) => [name, `\${{ secrets.${name} }}`]))) as YAMLMap;
  env.items.push(...kept);
  if (env.items.length === 0) run.delete('env');
  else run.set('env', env);

  if (context.projectDir !== '') {
    const upload = findItem(steps, 'name', (name) => name === 'Upload the report').get('with') as YAMLMap;
    const paths = upload.get('path', true) as Scalar<string>;
    paths.value = paths.value.split('\n').map((line) => (line === '' ? line : join(context.projectDir, line))).join('\n');
  }
}

/** The model key the templates read, which the config's own keys replace. */
const TEMPLATE_SECRET = 'AI_GATEWAY_API_KEY';

/** Replaces a mobile job's build step with the project's build, and the comment above it. */
function setGithubBuild(job: YAMLMap, build: { comment: string; lines: string[] }): void {
  const step = findItem((job.get('steps') as YAMLSeq).items, 'name', (name) => name === 'Build the app');
  step.commentBefore = build.comment;
  step.set('run', build.lines.join('\n') + (build.lines.length > 1 ? '\n' : ''));
}

/**
 * The GitHub Actions workflow: one job per platform in `context.jobs`, on
 * pull requests and on pushes to main. The template holds all three; a
 * platform with no targets loses its job.
 */
export function renderGithubWorkflow(context: WorkflowContext): string {
  const doc = readTemplate('github-actions.yml');
  const jobs = doc.get('jobs') as YAMLMap;
  const byName = (job: YAMLMap, name: string): YAMLMap => findItem((job.get('steps') as YAMLSeq).items, 'name', (value) => value === name);

  for (const platform of ['web', 'ios', 'android'] as const) {
    if (context.jobs[platform] === undefined) jobs.delete(platform);
    else setUpGithubJob(doc, jobs.get(platform) as YAMLMap, context);
  }
  // The first job left keeps no blank line from the one it followed in the template.
  const firstJob = jobs.items[0]?.key;
  if (isScalar(firstJob)) firstJob.spaceBefore = false;
  if (context.jobs.web !== undefined) {
    const job = jobs.get('web') as YAMLMap;
    const engines = browserEngines(context);
    const browsers = byName(job, 'Install browsers');
    const commands = engines.map((engine) => templateCommand(context.manager, browserInstallCommand(engine, context)));
    browsers.set('run', commands.length === 1 ? commands[0] : `${commands.join('\n')}\n`);
    const cacheOptions = findItem((job.get('steps') as YAMLSeq).items, 'uses', (uses) => uses.startsWith('actions/cache@')).get('with') as YAMLMap;
    const cachePaths = engines.map((engine) => BROWSER_INSTALLS[engine].githubCache);
    cacheOptions.set('path', cachePaths.length === 1 ? cachePaths[0] : `${cachePaths.join('\n')}\n`);
    cacheOptions.set('key', String(cacheOptions.get('key')).replace(/^playwright-/u, `${engines.length === 1 ? BROWSER_INSTALLS[engines[0]!].key : 'browsers'}-`));
    const run = byName(job, 'Run e2e');
    if (context.webBuild !== undefined) {
      const steps = job.get('steps') as YAMLSeq;
      const build = doc.createNode({ name: 'Build the app', run: runScriptCommand(context.manager, context.webBuild) }) as YAMLMap;
      build.commentBefore = ' e2e.config.ts serves this build in CI.';
      build.spaceBefore = true;
      steps.items.splice(steps.items.indexOf(run), 0, build);
    }
    finishGithubJob(doc, job, context, run, context.jobs.web);
  }
  if (context.jobs.ios !== undefined) {
    const job = jobs.get('ios') as YAMLMap;
    setGithubBuild(job, iosBuild(context.manager, context.jobs.ios.build));
    finishGithubJob(doc, job, context, byName(job, 'Run e2e'), context.jobs.ios.targets);
  }
  if (context.jobs.android !== undefined) {
    const job = jobs.get('android') as YAMLMap;
    setGithubBuild(job, androidBuild(context.manager, context.jobs.android.build));
    finishGithubJob(doc, job, context, byName(job, 'Run e2e'), context.jobs.android.targets);
  }
  return doc.toString(STRINGIFY);
}

/** The `npm`, `pnpm`, Yarn 1, or Bun cache a GitLab job keeps in the project, since GitLab caches only paths inside it. */
const GITLAB_STORE: Record<PackageManager, string | undefined> = {
  npm: '.npm',
  pnpm: '.pnpm-store',
  yarn: '.yarn-cache',
  bun: undefined,
};

/** Node 25 and later ship no corepack, and their `node` images no Yarn; these install it where it is missing. */
const COREPACK = ['command -v corepack || npm install --global corepack', 'corepack enable'];

/** The commands that install the package manager and the dependencies in a `node` image, with the cache inside the project. */
function gitlabInstall(context: WorkflowContext): string[] {
  const { manager } = context;
  switch (manager) {
    case 'npm':
      return ['npm ci --cache .npm --prefer-offline'];
    case 'pnpm':
      return [
        ...(context.pnpmVersion === undefined ? COREPACK : [`npm install --global pnpm@${context.pnpmVersion}`]),
        'pnpm config set store-dir .pnpm-store',
        'pnpm install --frozen-lockfile',
      ];
    case 'yarn':
      return context.yarnBerry === true
        ? [...COREPACK, 'yarn install --immutable']
        : ['command -v yarn || npm install --global yarn', 'yarn install --frozen-lockfile --cache-folder .yarn-cache'];
    case 'bun':
      return ['npm install --global bun', 'bun install --frozen-lockfile'];
  }
}

/**
 * A mobile job's script on a self-managed shell runner: install, build, then
 * the template's own device lines, with the run pointed at the job's targets.
 * Paths stay relative to the project, which the script changes into.
 */
function gitlabMobileScript(doc: Document, job: YAMLMap, context: WorkflowContext, build: { comment: string; lines: string[] }, targets: readonly string[]): void {
  const { manager, projectDir, installDir } = context;
  const cd = (dir: string): string[] => (dir === '' ? [] : [`cd "$CI_PROJECT_DIR/${dir}"`]);
  const script = job.get('script') as YAMLSeq<Scalar<string>>;
  // The template's lines after its Expo build: the device, the app's install, and the run.
  const lastBuildLine = script.items.findLastIndex((item) => /\bnpx expo |gradlew/u.test(String(item.value)));
  const device = script.items.slice(lastBuildLine + 1);
  const lines = doc.createNode([
    ...cd(installDir),
    frozenInstall(manager, context.yarnBerry === true),
    ...(installDir === projectDir ? [] : projectDir === '' ? ['cd "$CI_PROJECT_DIR"'] : cd(projectDir)),
    ...build.lines,
  ]) as YAMLSeq<Scalar<string>>;
  lines.items[lines.items.length - build.lines.length]!.commentBefore = build.comment;
  for (const item of device) {
    if (String(item.value).startsWith('npx ')) item.value = templateCommand(manager, item.value, targets);
  }
  lines.items.push(...device);
  job.set('script', lines);
}

/**
 * The GitLab CI/CD pipeline: one job per platform in `context.jobs`, in
 * merge request pipelines and on the default branch. The web job runs in a
 * `node` image on GitLab's runners; the mobile jobs need self-managed ones.
 * The rules sit on the jobs, not in a `workflow:` block, so the same file
 * works as `.gitlab-ci.yml` and as a file another pipeline includes.
 */
export function renderGitlabPipeline(context: WorkflowContext): string {
  const { manager, projectDir, installDir } = context;
  const doc = readTemplate('gitlab-ci.yml');
  const root = doc.contents as YAMLMap;
  const cd = (dir: string): string[] => (dir === '' ? [] : [`cd "$CI_PROJECT_DIR/${dir}"`]);
  const prefixed = (seq: YAMLSeq<Scalar<string>>) => {
    for (const item of seq.items) item.value = join(projectDir, item.value);
  };

  if (context.jobs.web === undefined) {
    root.delete('e2e-web');
  } else {
    const job = root.get('e2e-web') as YAMLMap;
    // Yarn 2 and later keep their own cache and ignore --cache-folder.
    const store = manager === 'yarn' && context.yarnBerry === true ? undefined : GITLAB_STORE[manager];
    const usesCorepack = (manager === 'pnpm' && context.pnpmVersion === undefined) || (manager === 'yarn' && context.yarnBerry === true);
    const engines = browserEngines(context);
    job.set('image', `node:${context.nodeMajor ?? DEFAULT_NODE}`);
    const variables = job.get('variables') as YAMLMap;
    if (engines.length !== 1 || engines[0] !== 'web') {
      // The template's comment on the cache variable stays above the first one.
      const comment = variables.items[0]?.key;
      const commentBefore = isScalar(comment) ? comment.commentBefore : undefined;
      variables.delete(BROWSER_INSTALLS.web.gitlabVariable);
      for (const engine of engines.toReversed()) {
        variables.items.unshift(doc.createPair(BROWSER_INSTALLS[engine].gitlabVariable, `$CI_PROJECT_DIR/${BROWSER_INSTALLS[engine].gitlabCache}`));
      }
      const first = variables.items[0]?.key;
      if (isScalar(first) && commentBefore !== undefined && commentBefore !== null) first.commentBefore = commentBefore;
    }
    if (usesCorepack) variables.set('COREPACK_ENABLE_DOWNLOAD_PROMPT', '0');
    (job.getIn(['cache', 'key', 'files']) as YAMLSeq).set(0, join(installDir, context.lockfile ?? LOCKFILE[manager]));
    const cachePaths = job.getIn(['cache', 'paths']) as YAMLSeq;
    if (store === undefined) cachePaths.delete(1);
    else cachePaths.set(1, `${join(installDir, store)}/`);
    cachePaths.delete(0);
    cachePaths.items.unshift(...engines.map((engine) => doc.createNode(`${BROWSER_INSTALLS[engine].gitlabCache}/`)));
    const [, , run] = (job.get('script') as YAMLSeq<Scalar<string>>).items;
    job.set('script', doc.createNode([
      ...cd(installDir),
      ...gitlabInstall(context),
      ...(installDir === projectDir ? [] : projectDir === '' ? ['cd "$CI_PROJECT_DIR"'] : cd(projectDir)),
      ...engines.map((engine) => templateCommand(manager, browserInstallCommand(engine, context))),
      ...(context.webBuild === undefined ? [] : [runScriptCommand(manager, context.webBuild)]),
      templateCommand(manager, run!.value, context.jobs.web),
    ]));
    if (projectDir !== '') {
      prefixed(job.getIn(['artifacts', 'paths']) as YAMLSeq<Scalar<string>>);
      const junit = job.getIn(['artifacts', 'reports', 'junit'], true) as Scalar<string>;
      junit.value = join(projectDir, junit.value);
    }
  }

  if (context.jobs.ios === undefined) root.delete('e2e-ios');
  else gitlabMobileScript(doc, root.get('e2e-ios') as YAMLMap, context, iosBuild(manager, context.jobs.ios.build), context.jobs.ios.targets);
  if (context.jobs.android === undefined) root.delete('e2e-android');
  else gitlabMobileScript(doc, root.get('e2e-android') as YAMLMap, context, androidBuild(manager, context.jobs.android.build), context.jobs.android.targets);
  if (context.jobs.ios === undefined && context.jobs.android === undefined) {
    root.delete('.e2e-mobile');
  } else if (projectDir !== '') {
    const mobile = root.get('.e2e-mobile') as YAMLMap;
    prefixed(mobile.getIn(['artifacts', 'paths']) as YAMLSeq<Scalar<string>>);
    const junit = mobile.getIn(['artifacts', 'reports', 'junit'], true) as Scalar<string>;
    junit.value = join(projectDir, junit.value);
  }

  const firstJob = root.items[0]?.key;
  if (isScalar(firstJob)) firstJob.spaceBefore = false;
  if (context.jobSuffix !== undefined) {
    for (const pair of root.items) {
      if (isScalar(pair.key)) pair.key.value = `${String(pair.key.value)}${context.jobSuffix}`;
      const extended = isMap(pair.value) ? pair.value.get('extends', true) : undefined;
      if (isScalar(extended)) extended.value = `${String(extended.value)}${context.jobSuffix}`;
    }
  }
  return doc.toString(STRINGIFY);
}

/**
 * The repository the project is in: the nearest directory at or above `dir`
 * with a `.git` entry (a directory, or a file in a worktree or submodule),
 * else `fallback`, the directory `e2e init` was pointed at.
 */
export function findRepositoryRoot(dir: string, fallback: string): string {
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    if (existsSync(path.join(current, '.git'))) return current;
    if (path.dirname(current) === current) return path.resolve(fallback);
  }
}

/**
 * The service the repository looks hosted on: GitLab for a `.gitlab-ci.yml`
 * or a remote on a `gitlab.` host, GitHub for a `.github/` directory or a
 * github.com remote. Undefined when nothing points either way.
 */
export function detectCiService(repositoryRoot: string): CiId | undefined {
  let remotes = '';
  const gitConfig = path.join(repositoryRoot, '.git', 'config');
  try {
    if (statSync(gitConfig).isFile()) remotes = readFileSync(gitConfig, 'utf8');
  } catch {
    // No git config: a worktree, a submodule, or no repository yet.
  }
  if (existsSync(path.join(repositoryRoot, GITLAB_PIPELINE)) || /url\s*=.*\bgitlab\./u.test(remotes)) return 'gitlab';
  if (existsSync(path.join(repositoryRoot, '.github')) || /url\s*=.*github\.com[:/]/u.test(remotes)) return 'github-actions';
  return undefined;
}

/** The `.nvmrc` or `.node-version` nearest the project, up to the repository root. */
export function findNodeVersionFile(projectDir: string, repositoryRoot: string): string | undefined {
  const root = path.resolve(repositoryRoot);
  for (let current = path.resolve(projectDir); ; current = path.dirname(current)) {
    for (const name of ['.nvmrc', '.node-version']) {
      if (existsSync(path.join(current, name))) return path.join(current, name);
    }
    if (current === root || path.dirname(current) === current) return undefined;
  }
}

/** The major version a `.nvmrc` or `.node-version` names (`24`, `v24.8.0`, `24.8`), or undefined for an alias such as `lts/*`. */
export function readNodeMajor(file: string): string | undefined {
  try {
    return /^v?(\d+)(?:\.|\s|$)/u.exec(readFileSync(file, 'utf8').trim())?.[1];
  } catch {
    return undefined;
  }
}

/** `target` relative to `root` with forward slashes; `''` for the root itself. */
export function posixRelative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/');
}

/**
 * The gateways an existing config uses, recognized by the import `e2e init`
 * writes for each, in any quoting or alongside other names. A config that
 * builds its model another way matches none, and the pipeline sets no model key.
 */
export function gatewaysInConfig(config: string): readonly GatewayPreset[] {
  return GATEWAYS.filter((gateway) => importPattern(gateway.import)?.test(config) === true);
}

/**
 * A pattern for an import line like `import { gateway } from 'ai';` that
 * also matches it with double quotes, other names beside it, or other spacing.
 */
function importPattern(line: string): RegExp | undefined {
  const parts = /^import \{ (\w+) \} from '([^']+)';$/u.exec(line);
  if (parts === null) return undefined;
  const [, name, specifier] = parts;
  const escaped = specifier!.replaceAll(/[.*+?^${}()|[\]\\/]/gu, '\\$&');
  return new RegExp(`import\\s*\\{[^}]*\\b${name!}\\b[^}]*\\}\\s*from\\s*['"]${escaped}['"]`, 'u');
}

/** Whether a config points an OpenAI-compatible model at a loopback `baseURL`, which a CI runner cannot reach. */
export function configUsesLocalModel(config: string): boolean {
  return [...config.matchAll(/^\s*baseURL\s*:\s*['"`]([^'"`]+)['"`]/gmu)].some(([, url]) => {
    try {
      return isLoopbackHost(new URL(url!).hostname);
    } catch {
      return false;
    }
  });
}

/** Whether a config sets an app `command`, so the runner can start the app on a fresh CI machine. */
export function configStartsApp(config: string): boolean {
  return config.split('\n').some((line) => !line.trimStart().startsWith('//') && /\bcommand\s*:/u.test(line));
}

/**
 * Whether a config runs the package.json script `script` as an app command,
 * as in `args: ['run', 'start']`, outside a comment.
 */
export function configRunsScript(config: string, script: string): boolean {
  const name = script.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const pattern = new RegExp(`args\\s*:\\s*\\[\\s*(['"\`])run\\1\\s*,\\s*(['"\`])${name}\\2`, 'u');
  return config.split('\n').some((line) => !line.trimStart().startsWith('//') && pattern.test(line));
}

/** Removes JS/TS line and block comments while keeping string literals intact. */
function stripJsComments(source: string): string {
  let out = '';
  for (let i = 0; i < source.length; ) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      out += ch;
      i++;
      while (i < source.length) {
        const current = source[i]!;
        out += current;
        i++;
        if (current === '\\' && i < source.length) {
          out += source[i]!;
          i++;
        } else if (current === ch) {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Local call expressions bound to `bidi` imported from `@e2e-dev/bidi` or `@e2e-dev/bidi/engine`. */
function bidiCallees(source: string): string[] {
  const callees = new Set<string>();
  for (const match of source.matchAll(/\bimport\s+(?:type\s+)?(?:(\w+)\s*,\s*)?\{([^}]*)\}\s*from\s*['"]@e2e-dev\/bidi(?:\/engine)?['"]/gu)) {
    if (/^import\s+type\b/u.test(match[0])) continue;
    if (match[1] !== undefined) callees.add(match[1]);
    for (const part of match[2]!.split(',')) {
      const trimmed = part.trim();
      if (trimmed === '' || /^type\s+/u.test(trimmed)) continue;
      const named = /^bidi(?:\s+as\s+(\w+))?$/u.exec(trimmed);
      if (named !== null) callees.add(named[1] ?? 'bidi');
    }
  }
  for (const match of source.matchAll(/\bimport\s+\*\s+as\s+(\w+)\s+from\s*['"]@e2e-dev\/bidi(?:\/engine)?['"]/gu)) {
    callees.add(`${match[1]!}.bidi`);
    callees.add(`${match[1]!}.default`);
  }
  for (const match of source.matchAll(/\bimport\s+(?!type\b)(\w+)\s+from\s*['"]@e2e-dev\/bidi(?:\/engine)?['"]/gu)) {
    callees.add(match[1]!);
  }
  return [...callees];
}

/** Advances `index` past a JS string literal starting at `index`, returning the index after its closing quote. */
function skipString(source: string, index: number): number {
  const quote = source[index]!;
  let i = index + 1;
  while (i < source.length) {
    const ch = source[i]!;
    i++;
    if (ch === '\\' && i < source.length) i++;
    else if (ch === quote) break;
  }
  return i;
}

/** Returns the index of the closing delimiter matching `source[openIndex]`, or -1 when unbalanced. */
function matchingClose(source: string, openIndex: number): number {
  const open = source[openIndex]!;
  const close = open === '(' ? ')' : open === '{' ? '}' : ']';
  let depth = 1;
  for (let i = openIndex + 1; i < source.length; ) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipString(source, i);
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/** The raw argument slice of every `<callee>(...)` call in comment-stripped `source`. */
function findCallArguments(source: string, callee: string): string[] {
  const escaped = callee.replaceAll(/[.*+?^${}()|[\]\\/]/gu, '\\$&');
  const pattern = new RegExp(`(?:^|[^.\\w$])(${escaped})\\s*\\(`, 'gu');
  const results: string[] = [];
  for (const match of source.matchAll(pattern)) {
    const openIndex = match.index + match[0].length - 1;
    const closeIndex = matchingClose(source, openIndex);
    if (closeIndex !== -1) results.push(source.slice(openIndex + 1, closeIndex));
  }
  return results;
}

/** Splits an object literal interior by top-level commas, respecting nested delimiters and strings. */
function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < body.length; ) {
    const ch = body[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipString(body, i);
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) {
      const entry = body.slice(start, i).trim();
      if (entry !== '') parts.push(entry);
      start = i + 1;
    }
    i++;
  }
  const tail = body.slice(start).trim();
  if (tail !== '') parts.push(tail);
  return parts;
}

/** The browser configured by one `bidi(...)` call's argument slice, or `'unknown'` when dynamic. */
function browserFromCallArgs(args: string): BidiBrowser | 'unknown' {
  const trimmed = args.trim();
  if (trimmed === '') return 'chromium';
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}') || matchingClose(trimmed, 0) !== trimmed.length - 1) return 'unknown';
  let browser: BidiBrowser | 'unknown' | undefined;
  let hasSpread = false;
  for (const entry of splitTopLevel(trimmed.slice(1, -1))) {
    if (entry.startsWith('...')) {
      hasSpread = true;
      if (browser !== undefined) browser = 'unknown';
      continue;
    }
    if (entry === 'browser' || entry.startsWith('[')) return 'unknown';
    const match = /^(?:browser|['"]browser['"])\s*:\s*([\s\S]+)$/u.exec(entry);
    if (match === null) continue;
    const value = match[1]!.trim().replace(/\s+as\s+const$/u, '');
    if (value === "'chromium'" || value === '"chromium"' || value === '`chromium`' || value === 'undefined') browser = 'chromium';
    else if (value === "'firefox'" || value === '"firefox"' || value === '`firefox`') browser = 'firefox';
    else return 'unknown';
  }
  if (browser !== undefined) return browser;
  return hasSpread ? 'unknown' : 'chromium';
}

/** Non-BiDi official engine factory names imported from `@e2e-dev/*` packages in comment-stripped `source`. */
function nonBidiEngineCallees(source: string): ReadonlySet<string> {
  const callees = new Set<string>();
  const nonBidi = /['"]@e2e-dev\/(?:web|mobile|desktop|electron)(?:\/engine)?['"]/u;
  for (const match of source.matchAll(/\bimport\s+(?:type\s+)?(?:(\w+)\s*,\s*)?\{([^}]*)\}\s*from\s*(['"][^'"]+['"])/gu)) {
    if (!nonBidi.test(match[3]!)) continue;
    if (match[1] !== undefined) callees.add(match[1]);
    for (const part of match[2]!.split(',')) {
      const trimmed = part.trim();
      if (trimmed === '' || /^type\s+/u.test(trimmed)) continue;
      const named = /^(\w+)(?:\s+as\s+(\w+))?$/u.exec(trimmed);
      if (named !== null) callees.add(named[2] ?? named[1]!);
    }
  }
  for (const match of source.matchAll(/\bimport\s+(?!type\b)(\w+)\s+from\s*(['"][^'"]+['"])/gu)) {
    if (nonBidi.test(match[2]!)) callees.add(match[1]!);
  }
  return callees;
}

/** Whether `expr` is a direct call to one of `callees` (for example `bidi(...)` or `web(...)`). */
function isDirectCalleeCall(expr: string, callees: ReadonlySet<string>): boolean {
  const open = expr.indexOf('(');
  if (open === -1) return false;
  const callee = expr.slice(0, open).trim();
  if (!callees.has(callee)) return false;
  return matchingClose(expr, open) === expr.length - 1;
}

/**
 * Whether every entry in a static `targets: [...]` literal has an inline
 * `engine: <knownEngine>(...)` property, proving no imported or spread target
 * can hide another BiDi browser.
 */
function targetsFullyVisible(clean: string, bidiNames: readonly string[]): boolean {
  const known = new Set<string>([...bidiNames, ...nonBidiEngineCallees(clean)]);
  const matches = [...clean.matchAll(/\btargets\s*:\s*\[/gu)];
  if (matches.length !== 1) return false;
  const m = matches[0]!;
  const open = m.index + m[0].length - 1;
  const close = matchingClose(clean, open);
  if (close === -1) return false;
  const entries = splitTopLevel(clean.slice(open + 1, close));
  if (entries.length === 0) return false;
  for (const entry of entries) {
    if (!entry.startsWith('{') || !entry.endsWith('}') || matchingClose(entry, 0) !== entry.length - 1) return false;
    let engineExpr: string | undefined;
    for (const prop of splitTopLevel(entry.slice(1, -1))) {
      if (prop.startsWith('...') || prop.startsWith('[')) return false;
      if (prop === 'engine') return false;
      const em = /^(?:engine|['"]engine['"])\s*:\s*([\s\S]+)$/u.exec(prop);
      if (em !== null) engineExpr = em[1]!.trim();
    }
    if (engineExpr === undefined || !isDirectCalleeCall(engineExpr, known)) return false;
  }
  return true;
}

/**
 * The BiDi browsers an existing config configures in `bidi(...)` calls.
 * Returns both browsers when the config does not statically reveal all targets
 * (for example, dynamic `browser` values or targets imported from another file)
 * so CI installs every browser and system library the run may need.
 */
export function bidiBrowsersInConfig(config: string): readonly BidiBrowser[] {
  const clean = stripJsComments(config);
  const callees = bidiCallees(clean);
  if (callees.length === 0 || !targetsFullyVisible(clean, callees)) return BIDI_BROWSERS;
  const found = new Set<BidiBrowser>();
  let calls = 0;
  for (const callee of callees) {
    for (const args of findCallArguments(clean, callee)) {
      calls++;
      const browser = browserFromCallArgs(args);
      if (browser === 'unknown') return BIDI_BROWSERS;
      found.add(browser);
    }
  }
  if (calls === 0) return BIDI_BROWSERS;
  return BIDI_BROWSERS.filter((browser) => found.has(browser));
}
