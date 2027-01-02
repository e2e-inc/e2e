import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineStorageData } from '@e2e-dev/core/engine';
import { packMobileStateBlob } from '../../src/state/codec.ts';
import {
  bootStateHarness,
  cleanupTempDirs,
  createAndroidRunner,
  endAttempt,
  makeTar,
  makeTempDir,
  stateCall,
} from '../helpers/state-fixtures.ts';

afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupTempDirs();
});

describe('Android state capture and restore', () => {
  it('captures via adb shell -T with safe ./ prefixes, drops external symlinks, and restores via run-as without pm clear', async () => {
    const sampleTar = await makeTar([
      { name: './shared_prefs', type: 'directory', mode: 0o755 },
      { name: './shared_prefs/auth.xml', mode: 0o4644, content: '<map><string name="token">abc</string></map>' },
      { name: './files/ext-link', type: 'symlink', linkname: '/system/etc/hosts' },
    ]);
    const mock = createAndroidRunner({ captureStdout: sampleTar });
    const h = await bootStateHarness({ platform: 'android', bundleId: 'com.example.app', runner: mock.runner });

    await h.handle.openApp!(undefined, stateCall());
    const state = await h.handle.storage!.get(stateCall());
    await expect(h.handle.observe!({}, stateCall())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await h.handle.openApp!({ launchArguments: { restored: true } }, stateCall());
    expect(h.fake.lastArgs('openApp')).toMatchObject({ relaunch: true });
    expect(state.data.type).toBe('application/gzip');
    const stopIdx = mock.calls.findIndex((c) => c.includes('am force-stop --user 0 com.example.app'));
    const captureIdx = mock.calls.findIndex((c) => c.includes('tar -cf -'));
    expect(stopIdx).toBeGreaterThanOrEqual(0);
    expect(captureIdx).toBeGreaterThan(stopIdx);
    const captureCall = mock.calls[captureIdx]!;
    expect(captureCall).toContain('shell -T');
    expect(captureCall).toContain('./$e');
    expect(captureCall).toContain('--exclude="*-shm"');

    const callsBeforeRestore = mock.calls.length;
    await h.handle.storage!.set(state, stateCall());
    const restoreCalls = mock.calls.slice(callsBeforeRestore);
    expect(mock.getRestoredTar()?.includes(Buffer.from('ext-link'))).toBe(false);
    expect(mock.getRestoredTar()?.includes(Buffer.from('shared_prefs/auth.xml'))).toBe(true);
    const restoreStopIdx = restoreCalls.findIndex((c) => c.includes('am force-stop --user 0 com.example.app'));
    const restoreClearIdx = restoreCalls.findIndex((c) => c.includes('rm -rf'));
    const restoreExtractIdx = restoreCalls.findIndex((c) => c.includes('shell -T run-as com.example.app tar -xof -'));
    expect(restoreStopIdx).toBeGreaterThanOrEqual(0);
    expect(restoreClearIdx).toBeGreaterThan(restoreStopIdx);
    expect(restoreExtractIdx).toBeGreaterThan(restoreClearIdx);
    expect(mock.calls.some((c) => c.includes('pm clear'))).toBe(false);

    const clearsBeforeEnd = mock.calls.filter((c) => c.includes('rm -rf')).length;
    await endAttempt(h);
    expect(mock.calls.filter((c) => c.includes('rm -rf')).length).toBe(clearsBeforeEnd + 1);
  });

  it('clears partial app data at close when extraction fails after the initial wipe', async () => {
    const { runner, calls } = createAndroidRunner();
    const appId = 'com.example.app';
    const target = await bootStateHarness({
      platform: 'android', bundleId: appId,
      runner: { ...runner, execWithStdin: async () => ({ exitCode: 1, stdout: '', stderr: 'extraction failed' }) },
    });
    const data = await makeTar([{ name: 'files/token', content: 'credentials' }]);
    const state = await packMobileStateBlob({ platform: 'android', appId }, [{ path: 'data.tar', data }]);
    await expect(target.handle.storage!.set(state, stateCall())).rejects.toThrow('could not restore Android app data');
    expect(calls.filter((call) => call.includes('rm -rf'))).toHaveLength(1);
    await endAttempt(target);
    expect(calls.filter((call) => call.includes('rm -rf'))).toHaveLength(2);
  });

  it.each([
    { output: 'a Package Manager error on stdout', pmPath: { exitCode: 1, stdout: 'Error: Could not access the Package Manager\n', stderr: '' }, cleared: false },
    { output: 'unexpected stdout with exit 0', pmPath: { exitCode: 0, stdout: 'unexpected\n', stderr: '' }, cleared: false },
    { output: 'a confirmed absent package', pmPath: { exitCode: 1, stdout: '', stderr: '' }, cleared: true },
  ])('cleanup after restore with pm path reporting $output', async ({ pmPath, cleared }) => {
    const mock = createAndroidRunner();
    let pmPathOverride: typeof pmPath | undefined;
    const runner = {
      ...mock.runner,
      execText: async (...args: Parameters<typeof mock.runner.execText>) =>
        pmPathOverride !== undefined && args[1].includes('pm') && args[1].includes('path') ? pmPathOverride : mock.runner.execText(...args),
    };
    const appId = 'com.example.app';
    const h = await bootStateHarness({ platform: 'android', bundleId: appId, runner });
    const data = await makeTar([{ name: 'files/token', content: 'credentials' }]);
    await h.handle.storage!.set(await packMobileStateBlob({ platform: 'android', appId }, [{ path: 'data.tar', data }]), stateCall());
    const clearsBefore = mock.calls.filter((c) => c.includes('rm -rf')).length;
    pmPathOverride = pmPath;
    const [result] = await Promise.allSettled([endAttempt(h)]);
    const unconfirmed = expect.objectContaining({ code: 'ENGINE_FAILURE', message: expect.stringContaining('could not confirm') });
    expect(result).toMatchObject(cleared ? { status: 'fulfilled' } : { status: 'rejected', reason: unconfirmed });
    expect(mock.calls.filter((c) => c.includes('rm -rf'))).toHaveLength(clearsBefore);
  });

  it.skipIf(process.platform === 'win32')('clear script removes normal, read-only, nested 000, dotfile, and symlink entries while keeping lib', async () => {
    const mock = createAndroidRunner();
    const appId = 'com.example.app';
    const h = await bootStateHarness({ platform: 'android', bundleId: appId, runner: mock.runner });
    const data = await makeTar([{ name: 'files/token', content: 'ok' }]);
    await h.handle.storage!.set(await packMobileStateBlob({ platform: 'android', appId }, [{ path: 'data.tar', data }]), stateCall());
    const clearCall = mock.calls.find((c) => c.includes('rm -rf -- "./$e"')) ?? '';
    const match = /sh -c '([^']+)'/.exec(clearCall);
    expect(match).not.toBeNull();
    const script = match![1]!;

    const root = makeTempDir('e2e-android-clear-script-');
    const externalTarget = makeTempDir('e2e-android-clear-target-');
    writeFileSync(path.join(externalTarget, 'keep.txt'), 'safe');
    mkdirSync(path.join(root, 'lib', 'arm64'), { recursive: true });
    writeFileSync(path.join(root, 'lib', 'arm64', 'libapp.so'), 'so');
    mkdirSync(path.join(root, 'files', 'sub'), { recursive: true });
    writeFileSync(path.join(root, 'files', 'sub', 'a.txt'), 'a');
    mkdirSync(path.join(root, 'ro', 'inner'), { recursive: true });
    writeFileSync(path.join(root, 'ro', 'inner', 'secret'), 's');
    writeFileSync(path.join(root, '.hidden'), 'h');
    writeFileSync(path.join(root, '..dotdot'), 'dd');
    symlinkSync('/nonexistent-target', path.join(root, 'dangling'));
    symlinkSync(externalTarget, path.join(root, 'linked-dir'));
    chmodSync(path.join(root, 'ro', 'inner'), 0o000);
    chmodSync(path.join(root, 'ro'), 0o500);

    try {
      execFileSync('sh', ['-c', script], { cwd: root });
      expect(readdirSync(root)).toEqual(['lib']);
      expect(readdirSync(path.join(root, 'lib', 'arm64'))).toEqual(['libapp.so']);
      expect(readdirSync(externalTarget)).toEqual(['keep.txt']);
    } finally {
      for (const rel of ['ro', 'ro/inner']) {
        const target = path.join(root, rel);
        if (existsSync(target)) chmodSync(target, 0o700);
      }
    }
  });

  it('supports direct root and su 0 with cd || exit 1 guards, chown, and restorecon', async () => {
    const sampleTar = await makeTar([{ name: 'files/session.json', content: '{"ok":true}' }]);
    for (const access of ['root', 'su-root'] as const) {
      const mock = createAndroidRunner({ access, captureStdout: sampleTar });
      const h = await bootStateHarness({ platform: 'android', bundleId: 'com.example.release', runner: mock.runner });

      const state = await h.handle.storage!.get(stateCall());
      await h.handle.storage!.set(state, stateCall());

      const extractCall = mock.calls.find((c) => c.includes('tar -xof -'));
      expect(extractCall).toContain(access === 'root' ? "sh -c '" : "su 0 sh -c '");
      expect(extractCall).toContain('cd "$DIR" || exit 1;');
      expect(mock.calls.some((c) => c.includes('chown -hR 10214:10214 -- "./$e" || exit $?') && c.includes('restorecon -RD .'))).toBe(true);
    }
  });

  it.each(['10', ''])('refuses to access user 0 when the active Android user is %j', async (currentUser) => {
    const mock = createAndroidRunner({ currentUser });
    const target = { platform: 'android' as const, bundleId: 'com.example.app', runner: mock.runner };
    const { handle } = await bootStateHarness(target);
    const state = await packMobileStateBlob({ platform: target.platform, appId: target.bundleId }, []);
    await expect(handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(handle.storage!.set(state, stateCall())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(mock.calls.some((command) => /run-as|force-stop|rm -rf/.test(command))).toBe(false);
  });

  it('offers no state for an apksim instance, whose id is no adb serial', async () => {
    const mock = createAndroidRunner();
    const { handle } = await bootStateHarness({ platform: 'android', bundleId: 'com.example.app', deviceId: 'apksim:demo', deviceKind: 'simulator', runner: mock.runner });
    expect(handle.storage).toBeUndefined();
    expect(mock.calls).toEqual([]);
  });

  it('handles empty data, resolves ANDROID_SDK_ROOT, and distinguishes offline, missing, unrooted, and corrupted tar errors', async () => {
    const fakeSdk = makeTempDir('e2e-android-sdk-');
    const adbPath = path.join(fakeSdk, 'platform-tools', 'adb');
    mkdirSync(path.dirname(adbPath), { recursive: true });
    writeFileSync(adbPath, '');

    vi.stubEnv('ANDROID_HOME', '');
    vi.stubEnv('ANDROID_SDK_ROOT', fakeSdk);
    const emptyMock = createAndroidRunner({ captureStdout: Buffer.alloc(0) });
    const hEmpty = await bootStateHarness({ platform: 'android', bundleId: 'com.example.app', runner: emptyMock.runner });
    const emptyState = await hEmpty.handle.storage!.get(stateCall());
    await hEmpty.handle.storage!.set(emptyState, stateCall());
    vi.unstubAllEnvs();
    expect(emptyMock.executables.every((file) => file === adbPath)).toBe(true);
    expect(emptyMock.getRestoredTar()).toBeUndefined();

    const preferredSdk = makeTempDir('e2e-android-home-');
    const preferredAdb = path.join(preferredSdk, 'platform-tools', 'adb');
    mkdirSync(path.dirname(preferredAdb), { recursive: true });
    writeFileSync(preferredAdb, '');
    vi.stubEnv('ANDROID_HOME', preferredSdk);
    vi.stubEnv('ANDROID_SDK_ROOT', fakeSdk);
    const prefMock = createAndroidRunner({ captureStdout: Buffer.alloc(0) });
    const hPref = await bootStateHarness({ platform: 'android', bundleId: 'com.example.app', runner: prefMock.runner });
    await hPref.handle.storage!.get(stateCall());
    vi.unstubAllEnvs();
    expect(prefMock.executables.every((file) => file === preferredAdb)).toBe(true);

    const hOffline = await bootStateHarness({ platform: 'android', bundleId: 'com.example.app', runner: createAndroidRunner({ offline: true }).runner });
    await expect(hOffline.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    const hMissing = await bootStateHarness({ platform: 'android', bundleId: 'com.example.missing', runner: createAndroidRunner({ installed: false }).runner });
    await expect(hMissing.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'INVALID_STATE' });

    const hNoAccess = await bootStateHarness({ platform: 'android', bundleId: 'com.example.release', runner: createAndroidRunner({ access: 'none' }).runner });
    await expect(hNoAccess.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    const secret = 'SUPER_SECRET_SESSION_TOKEN_999';
    const corrupt = createAndroidRunner({ captureStdout: Buffer.from(`not-a-tar ${secret}`) });
    const hCorrupt = await bootStateHarness({ platform: 'android', bundleId: 'com.example.app', runner: corrupt.runner });
    await expect(hCorrupt.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.not.stringContaining(secret) });

    const badRestore: EngineStorageData = await packMobileStateBlob(
      { platform: 'android', appId: 'com.example.app' },
      [{ path: 'data.tar', data: Buffer.from(secret) }],
    );
    await expect(hCorrupt.handle.storage!.set(badRestore, stateCall())).rejects.toMatchObject({
      code: 'INVALID_STATE', message: 'session state archive is invalid',
    });
    await endAttempt(hCorrupt);
    expect(corrupt.calls.filter((call) => call.includes('rm -rf'))).toHaveLength(1);
  });

  it('reports ENGINE_FAILURE on ADB disconnects during access probing without false-matching package names', async () => {
    const cases: readonly { readonly name: string; readonly match: (args: readonly string[]) => boolean; readonly reply: { exitCode: number; stdout: string; stderr: string } }[] = [
      { name: 'pm path eof', match: (a) => a.includes('pm') && a.includes('path'), reply: { exitCode: 255, stdout: '', stderr: '' } },
      { name: 'get-current-user', match: (a) => a.includes('get-current-user'), reply: { exitCode: 1, stdout: '', stderr: "error: device 'emulator-5554' not found\n" } },
      { name: 'run-as', match: (a) => a.includes('run-as'), reply: { exitCode: 1, stdout: '', stderr: 'adb.exe: device offline\n' } },
      { name: 'id -u', match: (a) => a.includes('id') && !a.includes('su'), reply: { exitCode: 1, stdout: '', stderr: 'error: closed\n' } },
      { name: 'su 0 id -u eof', match: (a) => a.includes('su'), reply: { exitCode: 255, stdout: '', stderr: '' } },
      { name: 'get-current-user non-zero', match: (a) => a.includes('get-current-user'), reply: { exitCode: 1, stdout: '', stderr: "Can't find service: activity\n" } },
    ];
    for (const { name, match, reply } of cases) {
      const base = createAndroidRunner({ access: 'none', captureStdout: Buffer.alloc(0) }).runner;
      const droppingRunner: typeof base = {
        ...base,
        execText: async (file, args, options) => (match(args) ? reply : base.execText(file, args, options)),
      };
      const h = await bootStateHarness({ platform: 'android', bundleId: 'com.example.app', runner: droppingRunner });
      await expect(h.handle.storage!.get(stateCall()), name).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    }

    const closedPkgMock = createAndroidRunner({ access: 'root', captureStdout: Buffer.alloc(0) });
    const closedPkgRunner: typeof closedPkgMock.runner = {
      ...closedPkgMock.runner,
      execText: async (file, args, options) => {
        if (args.includes('run-as')) {
          return { exitCode: 1, stdout: '', stderr: 'run-as: package not debuggable: com.acme.closedbeta\n' };
        }
        return closedPkgMock.runner.execText(file, args, options);
      },
    };
    const hClosedPkg = await bootStateHarness({ platform: 'android', bundleId: 'com.acme.closedbeta', runner: closedPkgRunner });
    await expect(hClosedPkg.handle.storage!.get(stateCall())).resolves.toBeDefined();
  });
});
