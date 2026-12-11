import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { aptCommand, distroOf, installSystemDependencies, systemPackages, type SystemDepsHost } from '../../src/install/system-deps.ts';

const osRelease = (id: string, version?: string): string => `NAME="Some Linux"\nID=${id}\n${version === undefined ? '' : `VERSION_ID="${version}"\n`}`;

describe('distroOf', () => {
  it.each([
    [osRelease('ubuntu', '22.04'), { distro: 'ubuntu22.04', exact: true }],
    [osRelease('ubuntu', '24.04'), { distro: 'ubuntu24.04', exact: true }],
    [osRelease('ubuntu', '25.10'), { distro: 'ubuntu24.04', exact: false }],
    [osRelease('ubuntu', '26.04'), { distro: 'ubuntu26.04', exact: true }],
    [osRelease('pop', '22.04'), { distro: 'ubuntu22.04', exact: false }],
    [osRelease('linuxmint', '21'), { distro: 'ubuntu22.04', exact: false }],
    [osRelease('linuxmint', '22'), { distro: 'ubuntu24.04', exact: false }],
    [osRelease('debian', '12'), { distro: 'debian12', exact: true }],
    [osRelease('debian', '13'), { distro: 'debian13', exact: true }],
    [osRelease('debian'), { distro: 'debian13', exact: true }],
    [osRelease('raspbian', '12'), { distro: 'debian12', exact: false }],
    [osRelease('fedora', '41'), { distro: 'ubuntu24.04', exact: false }],
    ['', { distro: 'ubuntu24.04', exact: false }],
  ] as const)('maps %j', (text, match) => {
    expect(distroOf(text)).toEqual(match);
  });

  it("reads single-quoted values and ignores lines that aren't fields", () => {
    expect(distroOf("# comment\nID='debian'\nVERSION_ID='12'\n")).toEqual({ distro: 'debian12', exact: true });
  });

  it('recognizes Ubuntu derivatives through ID_LIKE and UBUNTU_CODENAME', () => {
    expect(distroOf('ID=zorin\nID_LIKE=ubuntu\nUBUNTU_CODENAME=jammy\nVERSION_ID="17"\n')).toEqual({ distro: 'ubuntu22.04', exact: false });
    expect(distroOf('ID=elementary\nID_LIKE="ubuntu debian"\nVERSION_ID="22.04"\n')).toEqual({ distro: 'ubuntu22.04', exact: false });
  });
});

describe('systemPackages', () => {
  it('lists the fonts and Xvfb, then each browser’s packages, each once', () => {
    const chromium = systemPackages(['chromium'], 'ubuntu24.04');
    expect(chromium[0]).toBe('xvfb');
    expect(chromium).toContain('libnss3');
    expect(chromium).not.toContain('libgtk-3-0t64');
    const both = systemPackages(['chromium', 'firefox'], 'ubuntu24.04');
    expect(both).toContain('libgtk-3-0t64');
    expect(both.filter((name) => name === 'libasound2t64')).toHaveLength(1);
    // The time64 renames are Ubuntu 24.04's; 22.04 keeps the old names.
    expect(systemPackages(['firefox'], 'ubuntu22.04')).toContain('libgtk-3-0');
  });
});

/** A host that records what it ran, on Linux unless `platform` says otherwise. */
function fakeHost(overrides: Partial<SystemDepsHost> & { commands?: readonly string[] } = {}) {
  const ran: (readonly string[])[] = [];
  const log: string[] = [];
  const commands = new Set(overrides.commands ?? ['apt-get', 'sudo']);
  const host: SystemDepsHost = {
    platform: 'linux',
    osRelease: () => osRelease('ubuntu', '24.04'),
    isRoot: false,
    has: async (command) => commands.has(command),
    run: async (command, args) => {
      ran.push([command, ...args]);
      return 0;
    },
    log: (line) => log.push(line),
    ...overrides,
  };
  return { host, ran, log };
}

describe('installSystemDependencies', () => {
  const line = aptCommand(systemPackages(['firefox'], 'ubuntu24.04'));

  it('runs apt-get through sudo with the generated command', async () => {
    const { host, ran } = fakeHost();
    expect(await installSystemDependencies(['firefox'], host)).toBe(0);
    expect(ran).toEqual([['sudo', '--', 'sh', '-c', line]]);
  });

  it('runs it directly as root, and through su without sudo', async () => {
    const root = fakeHost({ isRoot: true });
    await installSystemDependencies(['firefox'], root.host);
    expect(root.ran).toEqual([['sh', '-c', line]]);
    const noSudo = fakeHost({ commands: ['apt-get'] });
    await installSystemDependencies(['firefox'], noSudo.host);
    expect(noSudo.ran).toEqual([['su', 'root', '-c', line]]);
  });

  it('says when it stands in another distribution’s packages', async () => {
    const { host, log } = fakeHost({ osRelease: () => osRelease('fedora', '41') });
    await installSystemDependencies(['chromium'], host);
    expect(log.join('\n')).toContain('installing the ubuntu24.04 packages instead');
  });

  it('fails without apt-get and names the packages to find', async () => {
    const { host, ran, log } = fakeHost({ commands: [] });
    expect(await installSystemDependencies(['chromium'], host)).toBe(1);
    expect(ran).toEqual([]);
    expect(log.join('\n')).toMatch(/which this system does not have.*libnss3/);
  });

  it('passes the exit code of apt-get through', async () => {
    const { host } = fakeHost({ run: async () => 100 });
    expect(await installSystemDependencies(['chromium'], host)).toBe(100);
  });

  it('installs nothing off Linux', async () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const { host, ran } = fakeHost({ platform });
      expect(await installSystemDependencies(['chromium', 'firefox'], host)).toBe(0);
      expect(ran).toEqual([]);
    }
  });

  it('includes unzip and xz-utils in system packages and returns 130 when already aborted', async () => {
    expect(systemPackages(['chromium'], 'debian12')).toEqual(expect.arrayContaining(['unzip', 'xz-utils']));
    const { host, ran } = fakeHost();
    const aborted = new AbortController();
    aborted.abort();
    expect(await installSystemDependencies(['chromium'], host, aborted.signal)).toBe(130);
    expect(ran).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('aptCommand under sh', () => {
  let workdir: string;

  beforeEach(() => {
    workdir = mkdtempSync(path.join(tmpdir(), 'e2e-apt-cmd-'));
  });

  afterEach(() => {
    rmSync(workdir, { recursive: true, force: true });
  });

  /** Writes a stub `apt-get` on `PATH` and runs `aptCommand(packages)` under real `sh -c`. */
  function runUnderSh(
    packages: readonly string[],
    stub: string,
    options: { readonly stdin?: string; readonly keepStdinOpen?: boolean; readonly extraEnv?: NodeJS.ProcessEnv; readonly onStdout?: (chunk: string, child: ChildProcess) => void } = {},
  ): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
    const stubPath = path.join(workdir, 'apt-get');
    writeFileSync(stubPath, `#!/bin/sh\n${stub}\n`);
    chmodSync(stubPath, 0o755);
    return new Promise((resolve, reject) => {
      const { DEBIAN_FRONTEND: _ignored, ...baseEnv } = process.env;
      const child = spawn('sh', ['-c', aptCommand(packages)], {
        env: { ...baseEnv, ...options.extraEnv, PATH: `${workdir}:${baseEnv['PATH'] ?? '/usr/bin:/bin'}` },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => options.onStdout?.(chunk, child));
      if (options.stdin !== undefined) child.stdin.end(options.stdin);
      else if (options.keepStdinOpen !== true) child.stdin.end();
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
  }

  it('runs update then noninteractive install, preserves stdin across both, and exits 0', async () => {
    const logFile = path.join(workdir, 'apt.log');
    const result = await runUnderSh(
      ['xvfb', 'libnss3'],
      [
        'IFS= read -r line || line=""',
        'cmd=$1',
        'shift',
        'printf "%s|%s|%s|%s\\n" "$cmd" "${DEBIAN_FRONTEND:-}" "$line" "$*" >> "$LOG"',
      ].join('\n'),
      { stdin: 'from-update\nfrom-install\n', extraEnv: { LOG: logFile } },
    );
    expect(result).toEqual({ code: 0, signal: null });
    expect(readFileSync(logFile, 'utf8').trim().split('\n')).toEqual([
      'update||from-update|',
      'install|noninteractive|from-install|-y --no-install-recommends xvfb libnss3',
    ]);
  });

  it('propagates a failing apt-get update exit code without running install', async () => {
    const logFile = path.join(workdir, 'apt.log');
    const result = await runUnderSh(
      ['xvfb'],
      'printf "%s\\n" "$1" >> "$LOG"\nif [ "$1" = "update" ]; then exit 42; fi',
      { extraEnv: { LOG: logFile } },
    );
    expect(result).toEqual({ code: 42, signal: null });
    expect(readFileSync(logFile, 'utf8').trim().split('\n')).toEqual(['update']);
  });

  it('propagates a failing apt-get install exit code', async () => {
    const result = await runUnderSh(['xvfb'], 'if [ "$1" = "install" ]; then exit 100; fi');
    expect(result).toEqual({ code: 100, signal: null });
  });

  it('forwards TERM to the active apt-get child and exits 130', async () => {
    const termFile = path.join(workdir, 'termed');
    let signalled = false;
    const nodeScript = `const fs = require('node:fs'); process.on('SIGTERM', () => { fs.writeFileSync(process.env.TERM_FILE, 'termed\\n'); process.exit(143); }); process.stdout.write('ready\\n'); process.stdin.resume();`;
    const result = await runUnderSh(
      ['xvfb'],
      `exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(nodeScript)}`,
      {
        keepStdinOpen: true,
        extraEnv: { TERM_FILE: termFile },
        onStdout: (chunk, child) => {
          if (!signalled && chunk.includes('ready')) {
            signalled = true;
            child.kill('SIGTERM');
            child.stdin?.end();
          }
        },
      },
    );
    expect(result).toEqual({ code: 130, signal: null });
    await expect.poll(() => existsSync(termFile)).toBe(true);
    expect(readFileSync(termFile, 'utf8').trim()).toBe('termed');
  });
});
