import { describe, expect, it } from 'vitest';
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

  it('runs apt-get through sudo, never asking a question, and forwards TERM to apt-get', async () => {
    const { host, ran } = fakeHost();
    expect(await installSystemDependencies(['firefox'], host)).toBe(0);
    expect(ran).toEqual([['sudo', '--', 'sh', '-c', line]]);
    expect(line).toContain("trap '[ -n \"$pid\" ] && kill -TERM \"$pid\" 2>/dev/null; exit 130' INT TERM");
    expect(line).toMatch(/^exec 3<&0; .*apt-get update <&3 & pid=\$!; wait "\$pid" \|\| exit \$\?; DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends xvfb .*libgtk-3-0t64 .* <&3 & pid=\$!; wait "\$pid"$/);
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
