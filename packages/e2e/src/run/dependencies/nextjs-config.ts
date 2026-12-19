/**
 * A Next.js app's config as the app's own Next.js loads it, in the env of
 * the app's command: `nextjs-config-child.ts` loads it once with each
 * `TURBOPACK` value the Next.js CLI sets, `auto` with no bundler flag and
 * `1` with `--turbopack`, and once as webpack does, since a wrapper may
 * pick what it adds by the bundler, and what any gives counts.
 */

import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** One rewrite: the regex Next.js matches a path with basePath by, and its destination as Next.js holds it, with basePath. */
export type Rewrite = {
  readonly regex: RegExp;
  readonly destination: string;
};

/** How the app's config maps paths to pages, and how its bundler resolves imports. */
export type Config = {
  /** Why nothing of the config is known, as said after `the config of the app in <root>`, or undefined when it is. */
  readonly problem: string | undefined;
  /** `''` without one; undefined when not known. */
  readonly basePath: string | undefined;
  /** Whether the config sets Pages Router `i18n`, which may serve any path from any page. */
  readonly i18n: boolean;
  /** Whether Next.js routes paths to the app's pages: with `useFileSystemPublicRoutes` off, a custom server routes them. */
  readonly fileSystemRoutes: boolean;
  /** Undefined when not known. */
  readonly pageExtensions: readonly string[] | undefined;
  readonly rewrites: readonly Rewrite[];
  /** The regexes each middleware file's matcher runs it by, by its absolute path; none for a file that runs for every path. */
  readonly middleware: ReadonlyMap<string, readonly RegExp[]>;
  /** Whether the config, or how its bundler resolves imports, is not known. */
  readonly unreadable: boolean;
  /** The bundler's aliases: where each specifier may also lead, an absolute path or a package. */
  readonly aliases: ReadonlyMap<string, readonly string[]>;
  /** The modules the config names that the app loads whatever path it serves, such as an image loader or a cache handler, absolute. */
  readonly modules: readonly string[];
};

/** What one load of the config gave, as `nextjs-config-child.ts` sends it. */
const OUTPUT = z.object({
  basePath: z.string(),
  i18n: z.boolean(),
  useFileSystemPublicRoutes: z.boolean(),
  pageExtensions: z.array(z.string()),
  rewrites: z.array(z.object({ regex: z.string(), destination: z.string() })),
  middleware: z.record(z.string(), z.array(z.string())),
  aliases: z.array(z.tuple([z.string(), z.array(z.string())])),
  modules: z.array(z.string()),
  unreadable: z.boolean(),
});

type Output = z.output<typeof OUTPUT>;

/** The extensions of page files without a `pageExtensions` config. */
export const DEFAULT_PAGE_EXTENSIONS: readonly string[] = ['tsx', 'ts', 'jsx', 'js'];

/** The child, beside this module, as built or as source. */
const CHILD = fileURLToPath(new URL(`./nextjs-config-child${path.extname(fileURLToPath(import.meta.url))}`, import.meta.url));

/** How long one load of the config may take. */
const TIMEOUT_MS = 60_000;

/** Loads the config of the app in `root` once in a child process with `env`, with the `TURBOPACK` value `turbopack`, empty as webpack runs, with the middleware `matchers`. */
function load(root: string, turbopack: string, env: Readonly<Record<string, string>>, matchers: string): Promise<Output> {
  return new Promise((resolve, reject) => {
    const child = fork(CHILD, [root, turbopack, matchers], { cwd: root, env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'json', timeout: TIMEOUT_MS });

    child.on('message', (message) => {
      const output = OUTPUT.safeParse(message);

      if (output.success) {
        resolve(output.data);
      }
    });
    child.on('error', reject);
    child.on('exit', () => {
      reject(new Error('it exited before it gave the config'));
    });
  });
}

/** The value `pick` reads of each output when all agree, else undefined. */
function agreed<T>(outputs: readonly Output[], pick: (output: Output) => T): T | undefined {
  const [first, ...rest] = outputs.map(pick);
  return rest.every((value) => JSON.stringify(value) === JSON.stringify(first)) ? first : undefined;
}

/**
 * The routing of the app in `root` by its config, from `files`, its
 * next.config files, loaded with `env`, the env of the app's command, as
 * the dev server loads it, with the regexes of each middleware file's
 * `matchers`, as written, by its absolute path. Without a config it is the
 * defaults. Without an env, or when the config does not load, nothing of
 * it is known.
 */
export async function readConfig(root: string, files: readonly string[], env: Readonly<Record<string, string>> | undefined, matchers: ReadonlyMap<string, unknown>): Promise<Config> {
  const base = { aliases: new Map(), middleware: new Map(), i18n: false, fileSystemRoutes: true, rewrites: [], modules: [] };

  if (files.length === 0 && matchers.size === 0) {
    return { ...base, problem: undefined, basePath: '', pageExtensions: DEFAULT_PAGE_EXTENSIONS, unreadable: false };
  }

  const unknown = (problem: string): Config => ({ ...base, problem, basePath: undefined, pageExtensions: undefined, unreadable: true });

  // The config is read only in the env of the app's command.
  if (env === undefined) {
    return unknown('is not known, since the env of its command is not known');
  }

  let outputs: Output[];

  try {
    outputs = await Promise.all(['auto', '1', ''].map((turbopack) => load(root, turbopack, env, JSON.stringify(Object.fromEntries(matchers)))));
  } catch {
    return unknown('did not load in the env of its command');
  }

  const pageExtensions = agreed(outputs, (output) => output.pageExtensions);

  // Which files are pages is not known when the bundlers disagree on it.
  if (pageExtensions === undefined) {
    return unknown('gives Turbopack and webpack other page extensions');
  }

  const middleware = new Map<string, RegExp[]>();
  const aliases = new Map<string, string[]>();

  for (const output of outputs) {
    for (const [file, regexes] of Object.entries(output.middleware)) {
      middleware.set(file, [...(middleware.get(file) ?? []), ...regexes.map((regex) => new RegExp(regex, 'i'))]);
    }

    for (const [specifier, targets] of output.aliases) {
      aliases.set(specifier, [...(aliases.get(specifier) ?? []), ...targets]);
    }
  }

  return {
    problem: undefined,
    basePath: agreed(outputs, (output) => output.basePath),
    i18n: outputs.some((output) => output.i18n),
    fileSystemRoutes: outputs.every((output) => output.useFileSystemPublicRoutes),
    pageExtensions,
    rewrites: outputs.flatMap((output) => output.rewrites.map(({ regex, destination }) => ({ regex: new RegExp(regex, 'i'), destination }))),
    middleware,
    aliases,
    modules: [...new Set(outputs.flatMap((output) => output.modules))],
    unreadable: outputs.some((output) => output.unreadable),
  };
}
