/**
 * The Linux system packages each browser needs, and how `e2e-bidi install
 * --with-deps` installs them with apt-get. The package lists are Playwright's
 * (`nativeDeps.ts`, Apache-2.0, Copyright Microsoft Corporation) for the same
 * distributions; see NOTICE.
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import type { BrowserName } from './builds.ts';

/** A distribution release the lists below name packages for. */
export type Distro = 'ubuntu22.04' | 'ubuntu24.04' | 'ubuntu26.04' | 'debian12' | 'debian13';

/** The packages one distribution release needs: fonts and Xvfb for every browser, then each browser's own. */
interface PackageLists {
  readonly tools: readonly string[];
  readonly chromium: readonly string[];
  readonly firefox: readonly string[];
}

/** Every distribution release's packages; arm64 takes the same names as x64. */
const PACKAGES: Readonly<Record<Distro, PackageLists>> = {
  'ubuntu22.04': {
    tools: ['xvfb', 'unzip', 'xz-utils', 'fonts-noto-color-emoji', 'fonts-unifont', 'libfontconfig1', 'libfreetype6', 'xfonts-cyrillic', 'xfonts-scalable', 'fonts-liberation', 'fonts-ipafont-gothic', 'fonts-wqy-zenhei', 'fonts-tlwg-loma-otf', 'fonts-freefont-ttf'],
    chromium: ['libasound2', 'libatk-bridge2.0-0', 'libatk1.0-0', 'libatspi2.0-0', 'libcairo2', 'libcups2', 'libdbus-1-3', 'libdrm2', 'libgbm1', 'libglib2.0-0', 'libnspr4', 'libnss3', 'libpango-1.0-0', 'libwayland-client0', 'libx11-6', 'libxcb1', 'libxcomposite1', 'libxdamage1', 'libxext6', 'libxfixes3', 'libxkbcommon0', 'libxrandr2'],
    firefox: ['ffmpeg', 'libasound2', 'libatk1.0-0', 'libcairo-gobject2', 'libcairo2', 'libdbus-1-3', 'libdbus-glib-1-2', 'libfontconfig1', 'libfreetype6', 'libgdk-pixbuf-2.0-0', 'libglib2.0-0', 'libgtk-3-0', 'libpango-1.0-0', 'libpangocairo-1.0-0', 'libx11-6', 'libx11-xcb1', 'libxcb-shm0', 'libxcb1', 'libxcomposite1', 'libxcursor1', 'libxdamage1', 'libxext6', 'libxfixes3', 'libxi6', 'libxrandr2', 'libxrender1', 'libxtst6'],
  },
  'ubuntu24.04': {
    tools: ['xvfb', 'unzip', 'xz-utils', 'fonts-noto-color-emoji', 'fonts-unifont', 'libfontconfig1', 'libfreetype6', 'xfonts-cyrillic', 'xfonts-scalable', 'fonts-liberation', 'fonts-ipafont-gothic', 'fonts-wqy-zenhei', 'fonts-tlwg-loma-otf', 'fonts-freefont-ttf'],
    chromium: ['libasound2t64', 'libatk-bridge2.0-0t64', 'libatk1.0-0t64', 'libatspi2.0-0t64', 'libcairo2', 'libcups2t64', 'libdbus-1-3', 'libdrm2', 'libgbm1', 'libglib2.0-0t64', 'libnspr4', 'libnss3', 'libpango-1.0-0', 'libx11-6', 'libxcb1', 'libxcomposite1', 'libxdamage1', 'libxext6', 'libxfixes3', 'libxkbcommon0', 'libxrandr2'],
    firefox: ['libasound2t64', 'libatk1.0-0t64', 'libavcodec60', 'libcairo-gobject2', 'libcairo2', 'libdbus-1-3', 'libfontconfig1', 'libfreetype6', 'libgdk-pixbuf-2.0-0', 'libglib2.0-0t64', 'libgtk-3-0t64', 'libpango-1.0-0', 'libpangocairo-1.0-0', 'libx11-6', 'libx11-xcb1', 'libxcb-shm0', 'libxcb1', 'libxcomposite1', 'libxcursor1', 'libxdamage1', 'libxext6', 'libxfixes3', 'libxi6', 'libxrandr2', 'libxrender1'],
  },
  'ubuntu26.04': {
    tools: ['xvfb', 'unzip', 'xz-utils', 'fonts-noto-color-emoji', 'fonts-unifont', 'libfontconfig1', 'libfreetype6', 'xfonts-cyrillic', 'xfonts-scalable', 'fonts-liberation', 'fonts-ipafont-gothic', 'fonts-wqy-zenhei', 'fonts-tlwg-loma-otf', 'fonts-freefont-ttf'],
    chromium: ['libasound2t64', 'libatk-bridge2.0-0t64', 'libatk1.0-0t64', 'libatspi2.0-0t64', 'libcairo2', 'libcups2t64', 'libdbus-1-3', 'libdrm2', 'libgbm1', 'libglib2.0-0t64', 'libnspr4', 'libnss3', 'libpango-1.0-0', 'libx11-6', 'libxcb1', 'libxcomposite1', 'libxdamage1', 'libxext6', 'libxfixes3', 'libxkbcommon0', 'libxrandr2'],
    firefox: ['libasound2t64', 'libatk1.0-0t64', 'libavcodec62', 'libcairo-gobject2', 'libcairo2', 'libdbus-1-3', 'libfontconfig1', 'libfreetype6', 'libgdk-pixbuf-2.0-0', 'libglib2.0-0t64', 'libgtk-3-0t64', 'libpango-1.0-0', 'libpangocairo-1.0-0', 'libx11-6', 'libx11-xcb1', 'libxcb-shm0', 'libxcb1', 'libxcomposite1', 'libxcursor1', 'libxdamage1', 'libxext6', 'libxfixes3', 'libxi6', 'libxrandr2', 'libxrender1'],
  },
  'debian12': {
    tools: ['xvfb', 'unzip', 'xz-utils', 'fonts-noto-color-emoji', 'fonts-unifont', 'libfontconfig1', 'libfreetype6', 'xfonts-scalable', 'fonts-liberation', 'fonts-ipafont-gothic', 'fonts-wqy-zenhei', 'fonts-tlwg-loma-otf', 'fonts-freefont-ttf'],
    chromium: ['libasound2', 'libatk-bridge2.0-0', 'libatk1.0-0', 'libatspi2.0-0', 'libcairo2', 'libcups2', 'libdbus-1-3', 'libdrm2', 'libgbm1', 'libglib2.0-0', 'libnspr4', 'libnss3', 'libpango-1.0-0', 'libx11-6', 'libxcb1', 'libxcomposite1', 'libxdamage1', 'libxext6', 'libxfixes3', 'libxkbcommon0', 'libxrandr2'],
    firefox: ['libasound2', 'libatk1.0-0', 'libavcodec59', 'libcairo-gobject2', 'libcairo2', 'libdbus-1-3', 'libdbus-glib-1-2', 'libfontconfig1', 'libfreetype6', 'libgdk-pixbuf-2.0-0', 'libglib2.0-0', 'libgtk-3-0', 'libharfbuzz0b', 'libpango-1.0-0', 'libpangocairo-1.0-0', 'libx11-6', 'libx11-xcb1', 'libxcb-shm0', 'libxcb1', 'libxcomposite1', 'libxcursor1', 'libxdamage1', 'libxext6', 'libxfixes3', 'libxi6', 'libxrandr2', 'libxrender1', 'libxtst6'],
  },
  'debian13': {
    tools: ['xvfb', 'unzip', 'xz-utils', 'fonts-noto-color-emoji', 'fonts-unifont', 'libfontconfig1', 'libfreetype6', 'xfonts-scalable', 'fonts-liberation', 'fonts-ipafont-gothic', 'fonts-wqy-zenhei', 'fonts-tlwg-loma-otf', 'fonts-freefont-ttf'],
    chromium: ['libasound2t64', 'libatk-bridge2.0-0t64', 'libatk1.0-0t64', 'libatspi2.0-0t64', 'libcairo2', 'libcups2t64', 'libdbus-1-3', 'libdrm2', 'libgbm1', 'libglib2.0-0t64', 'libnspr4', 'libnss3', 'libpango-1.0-0', 'libx11-6', 'libxcb1', 'libxcomposite1', 'libxdamage1', 'libxext6', 'libxfixes3', 'libxkbcommon0', 'libxrandr2'],
    firefox: ['libasound2', 'libatk1.0-0t64', 'libavcodec61', 'libcairo-gobject2', 'libcairo2', 'libdbus-1-3', 'libdbus-glib-1-2', 'libfontconfig1', 'libfreetype6', 'libgdk-pixbuf-2.0-0', 'libglib2.0-0t64', 'libgtk-3-0t64', 'libharfbuzz0b', 'libpango-1.0-0', 'libpangocairo-1.0-0', 'libx11-6', 'libx11-xcb1', 'libxcb-shm0', 'libxcb1', 'libxcomposite1', 'libxcursor1', 'libxdamage1', 'libxext6', 'libxfixes3', 'libxi6', 'libxrandr2', 'libxrender1', 'libxtst6'],
  },
};

/** The distribution release `/etc/os-release` names, and whether the lists were written for it or only stand in. */
export interface DistroMatch {
  readonly distro: Distro;
  readonly exact: boolean;
}

/** The fields of an os-release file, keys lowercased, quotes removed. */
function osReleaseFields(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at <= 0) continue;
    let value = line.slice(at + 1).trim();
    if (value.length >= 2 && (value.startsWith('"') || value.startsWith("'")) && value.endsWith(value[0]!)) value = value.slice(1, -1);
    fields.set(line.slice(0, at).trim().toLowerCase(), value);
  }
  return fields;
}

/**
 * The lists that fit the distribution an os-release file names, mapped the
 * way Playwright maps it: an Ubuntu derivative to its Ubuntu base, Debian by
 * release, and anything else to Ubuntu 24.04 as a stand-in.
 */
export function distroOf(osRelease: string): DistroMatch {
  const fields = osReleaseFields(osRelease);
  const id = fields.get('id') ?? '';
  const version = fields.get('version_id') ?? '';
  const major = Number.parseInt(version, 10);
  if (['ubuntu', 'pop', 'neon', 'tuxedo'].includes(id)) {
    const exact = id === 'ubuntu' && ['22.04', '24.04', '26.04'].includes(version);
    if (major < 24) return { distro: 'ubuntu22.04', exact };
    if (major < 26) return { distro: 'ubuntu24.04', exact };
    return { distro: 'ubuntu26.04', exact };
  }
  if (id === 'linuxmint') return { distro: major <= 21 ? 'ubuntu22.04' : 'ubuntu24.04', exact: false };
  if (id === 'debian' || id === 'raspbian') {
    if (version === '12') return { distro: 'debian12', exact: id === 'debian' };
    // A testing or unstable system names no version.
    if (version === '13' || version === '') return { distro: 'debian13', exact: id === 'debian' };
  }
  const idLike = (fields.get('id_like') ?? '').toLowerCase().split(/\s+/);
  if (idLike.includes('ubuntu')) {
    const codename = (fields.get('ubuntu_codename') ?? '').toLowerCase();
    if (codename === 'jammy') return { distro: 'ubuntu22.04', exact: false };
    if (codename === 'noble') return { distro: 'ubuntu24.04', exact: false };
    if (codename === 'resolute') return { distro: 'ubuntu26.04', exact: false };
    if (Number.isFinite(major)) return { distro: major < 24 ? 'ubuntu22.04' : major < 26 ? 'ubuntu24.04' : 'ubuntu26.04', exact: false };
  }
  return { distro: 'ubuntu24.04', exact: false };
}

/** The packages `browsers` need on `distro`, each once, the fonts and Xvfb first. */
export function systemPackages(browsers: readonly BrowserName[], distro: Distro): string[] {
  const lists = PACKAGES[distro];
  return [...new Set([...lists.tools, ...browsers.flatMap((browser) => lists[browser])])];
}

/**
 * The shell line that installs `packages`: apt-get's index first, never a
 * question, and trapping INT/TERM so cancelling the outer `sh`/`sudo`/`su`
 * stops the active `apt-get` child without detaching from `/dev/tty`.
 */
export function aptCommand(packages: readonly string[]): string {
  const install = `DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${packages.join(' ')}`;
  return `exec 3<&0; pid=; trap '[ -n "$pid" ] && kill -TERM "$pid" 2>/dev/null; exit 130' INT TERM; apt-get update <&3 & pid=$!; wait "$pid" || exit $?; ${install} <&3 & pid=$!; wait "$pid"`;
}

/** What `installSystemDependencies` reads of the host and runs; tests replace it. */
export interface SystemDepsHost {
  readonly platform: NodeJS.Platform;
  /** `/etc/os-release`'s text, or undefined when there is none. */
  readonly osRelease: () => string | undefined;
  /** Whether this process runs as root. */
  readonly isRoot: boolean;
  /** Whether a command is on the PATH. */
  readonly has: (command: string) => Promise<boolean>;
  /** Runs a command on this process's terminal and resolves to its exit code. */
  readonly run: (command: string, args: readonly string[], signal?: AbortSignal) => Promise<number>;
  readonly log: (line: string) => void;
}

/**
 * Installs the system packages `browsers` need on Linux with apt-get, as
 * root: directly, else through `sudo`, else through `su`. Off Linux there is
 * nothing to install. Resolves to the exit code; a system with no apt-get
 * gets a message naming the packages to find another way.
 */
export async function installSystemDependencies(browsers: readonly BrowserName[], host: SystemDepsHost, signal?: AbortSignal): Promise<number> {
  const cancelled = (): boolean => signal?.aborted === true;
  if (cancelled()) return 130;
  if (host.platform !== 'linux') {
    host.log(`no system dependencies to install on ${host.platform}`);
    return 0;
  }
  const match = distroOf(host.osRelease() ?? '');
  const packages = systemPackages(browsers, match.distro);
  if (!(await host.has('apt-get'))) {
    host.log(`--with-deps installs packages with apt-get, which this system does not have; install the equivalents of these ${match.distro} packages yourself: ${packages.join(' ')}`);
    return 1;
  }
  if (cancelled()) return 130;
  if (!match.exact) host.log(`this distribution is not one the package lists were written for; installing the ${match.distro} packages instead`);
  const line = aptCommand(packages);
  host.log(`installing system dependencies for ${browsers.join(', ')}`);
  if (host.isRoot) return host.run('sh', ['-c', line], signal);
  if (await host.has('sudo')) return host.run('sudo', ['--', 'sh', '-c', line], signal);
  return host.run('su', ['root', '-c', line], signal);
}

/** Resolves to whether `command` is on the PATH, asked of the shell. */
function onPath(command: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', 'command -v "$1" >/dev/null 2>&1', 'sh', command], { stdio: 'ignore' });
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
}

/**
 * Runs a command with this process's terminal and resolves to its exit code,
 * 128 plus the signal number when a signal ended it, 127 when it could not start.
 */
function runInherited(command: string, args: readonly string[], signal?: AbortSignal): Promise<number> {
  if (signal?.aborted === true) return Promise.resolve(130);
  return new Promise((resolve) => {
    // Stay in the caller's session so sudo/su keeps /dev/tty for password prompts; aptCommand's trap forwards SIGTERM to apt-get.
    const child = spawn(command, args, { stdio: 'inherit' });
    const stop = (): void => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Already exited.
      }
    };
    const finish = (code: number): void => {
      signal?.removeEventListener('abort', stop);
      resolve(signal?.aborted === true ? 130 : code);
    };
    child.once('error', () => finish(127));
    child.once('close', (code, term) => finish(code ?? (term === null ? 1 : 128 + os.constants.signals[term])));
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted === true) stop();
  });
}

/** `/etc/os-release`'s text, or undefined when it cannot be read. */
function readOsRelease(): string | undefined {
  try {
    return readFileSync('/etc/os-release', 'utf8');
  } catch {
    return undefined;
  }
}

/** This machine, for `installSystemDependencies`, logging to `log`. */
export function processHost(log: (line: string) => void): SystemDepsHost {
  return {
    platform: process.platform,
    osRelease: readOsRelease,
    isRoot: process.getuid?.() === 0,
    has: onPath,
    run: runInherited,
    log,
  };
}
