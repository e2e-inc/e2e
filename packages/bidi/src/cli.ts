/** The `e2e-bidi` command: installs the browser builds this engine pins, and on Linux the system libraries they need. */

import { isE2EError } from '@e2e-dev/core/engine';
import { describeBrowser, ensureBrowser, type BrowserName } from './install/index.ts';
import { installSystemDependencies, processHost } from './install/system-deps.ts';

const BROWSERS: readonly BrowserName[] = ['chromium', 'firefox'];
const OPTIONS = ['--with-deps', '--only-shell'] as const;
const BROWSER_ARGS = `[${BROWSERS.join('|')} ...] [--with-deps] [--only-shell]`;

const USAGE = `Usage: npx @e2e-dev/bidi install ${BROWSER_ARGS}
       bunx @e2e-dev/bidi install ${BROWSER_ARGS}
       pnpm exec e2e-bidi install ${BROWSER_ARGS}

Installs the browser builds @e2e-dev/bidi pins into the cache a run launches
from (E2E_BIDI_BROWSERS_PATH when set). Installs chromium when no browser is
named: Chrome for Testing for --headed runs and its headless shell for
headless ones, or the headless shell alone with --only-shell. --with-deps
also installs the system libraries the browsers need on Linux, with apt-get.
`;

/** One build to install: a browser, and for Chromium whether it is the headed build. */
export interface InstallRequest {
  readonly browser: BrowserName;
  readonly headed: boolean;
}

/** What `main` writes to and runs; tests replace them. */
export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** Installs the system libraries `browsers` need and resolves to an exit code. */
  readonly installDeps: (browsers: readonly BrowserName[], signal?: AbortSignal) => Promise<number>;
  /** Installs one pinned build when it is missing, narrating through `log`, and resolves to one line saying where it is. */
  readonly install: (request: InstallRequest, log: (line: string) => void, signal: AbortSignal) => Promise<string>;
}

/** Installs one build into this host's cache, and says where it is when it was there already. */
async function installBuild({ browser, headed }: InstallRequest, log: (line: string) => void, signal: AbortSignal): Promise<string> {
  let narrated = false;
  await ensureBrowser(browser, headed, {
    env: process.env,
    log: (line) => {
      if (!line.startsWith('waiting ')) narrated = true;
      log(line);
    },
    signal,
  });
  return narrated ? '' : describeBrowser(browser, headed, process.env).message;
}

const PROCESS_IO: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  installDeps: (browsers, signal) => installSystemDependencies(browsers, processHost((line) => process.stdout.write(`${line}\n`)), signal),
  install: installBuild,
};

/** The builds `install` fetches for the named browsers. */
function installRequests(browsers: readonly BrowserName[], onlyShell: boolean): InstallRequest[] {
  return browsers.flatMap((browser): InstallRequest[] =>
    browser === 'chromium' && !onlyShell ? [{ browser, headed: false }, { browser, headed: true }] : [{ browser, headed: false }],
  );
}

/** Runs `e2e-bidi` with the arguments after the command name and resolves to the exit code. */
export async function main(args: readonly string[], io: CliIo = PROCESS_IO, signal?: AbortSignal): Promise<number> {
  const [command, ...rest] = args;
  if (command === 'help' || args.some((arg) => arg === '--help' || arg === '-h')) {
    io.stdout(USAGE);
    return 0;
  }
  if (command !== 'install') {
    io.stderr(`${command === undefined ? 'missing command' : `unknown command "${command}"`}\n\n${USAGE}`);
    return 2;
  }
  const options = rest.filter((arg) => arg.startsWith('-'));
  const names = rest.filter((arg) => !arg.startsWith('-'));
  const unknownOption = options.find((option) => !(OPTIONS as readonly string[]).includes(option));
  if (unknownOption !== undefined) {
    io.stderr(`unknown option "${unknownOption}"\n\n${USAGE}`);
    return 2;
  }
  const unknownBrowser = names.find((name) => !(BROWSERS as readonly string[]).includes(name));
  if (unknownBrowser !== undefined) {
    io.stderr(`unknown browser "${unknownBrowser}"; expected one of ${BROWSERS.join(', ')}\n`);
    return 2;
  }
  const browsers = [...new Set(names.length > 0 ? (names as BrowserName[]) : (['chromium'] as const))];
  const cancelled = (): boolean => signal?.aborted === true;
  if (cancelled()) {
    io.stderr('installing was cancelled\n');
    return 130;
  }
  if (options.includes('--with-deps')) {
    const code = await io.installDeps(browsers, signal);
    if (cancelled()) {
      io.stderr('installing was cancelled\n');
      return 130;
    }
    if (code !== 0) {
      io.stderr(`installing system dependencies failed (exit ${String(code)})\n`);
      return code;
    }
  }
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    for (const request of installRequests(browsers, options.includes('--only-shell'))) {
      const done = await io.install(request, (line) => io.stdout(`${line}\n`), controller.signal);
      if (done !== '') io.stdout(`${done}\n`);
    }
    return 0;
  } catch (cause) {
    const text = cause instanceof Error ? cause.message : String(cause);
    io.stderr(`${text}\n`);
    return isE2EError(cause) && cause.code === 'CANCELLED' ? 130 : 1;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}
