import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Refusal } from '../helpers/fake-driver.ts';
import { bootStateHarness, cleanupTempDirs, createAndroidRunner, endAttempt, makeTempDir, stateCall } from '../helpers/state-fixtures.ts';
import { packMobileStateBlob } from '../../src/state/codec.ts';
import { parseMobileAppState } from '../../src/state/index.ts';
import { validateAndroidTar } from '../../src/state/archive.ts';

const APP_ID = 'com.example.app';

function createApksimRoot(name = 'demo'): { readonly root: string; readonly instanceDir: string; readonly dataDir: string } {
  const root = makeTempDir('e2e-apksim-state-');
  const runs = path.join(root, 'run');
  const instanceDir = path.join(runs, name);
  const dataDir = path.join(instanceDir, 'data', 'data', APP_ID);
  mkdirSync(dataDir, { recursive: true });
  chmodSync(root, 0o700);
  chmodSync(runs, 0o700);
  chmodSync(instanceDir, 0o700);
  return { root, instanceDir, dataDir };
}

describe.skipIf(process.platform === 'win32')('apksim saved app state', () => {
  afterEach(async () => {
    vi.unstubAllEnvs();
    await cleanupTempDirs();
  });

  it('round-trips app data through canonical Android tar, excludes cache/external symlinks, and scrubs on close', async () => {
    const { root, dataDir } = createApksimRoot('1demo');
    vi.stubEnv('DROIDSIM_ROOT', root);
    const outside = makeTempDir('e2e-apksim-outside-');
    writeFileSync(path.join(outside, 'secret.txt'), 'do-not-pack');

    mkdirSync(path.join(dataDir, 'shared_prefs'), { recursive: true });
    mkdirSync(path.join(dataDir, 'cache'), { recursive: true });
    writeFileSync(path.join(dataDir, 'shared_prefs', 'auth.xml'), '<map><string name="tok">abc</string></map>');
    writeFileSync(path.join(dataDir, 'cache', 'temp.bin'), 'skip-me');
    symlinkSync(path.join(outside, 'secret.txt'), path.join(dataDir, 'escape.link'));

    const cleared: string[] = [];
    const h = await bootStateHarness({
      platform: 'android',
      bundleId: APP_ID,
      deviceId: 'apksim:1demo',
      deviceKind: 'simulator',
      runner: createAndroidRunner().runner,
    });
    const { handle, fake } = h;
    fake.respond('clearAppData', (appId) => {
      cleared.push(String(appId));
      for (const name of ['shared_prefs', 'cache', 'escape.link', 'extra.txt']) {
        rmSync(path.join(dataDir, name), { recursive: true, force: true });
      }
      return undefined;
    });

    const blob = await handle.storage!.get(stateCall());
    expect(fake.calls.some((call) => call.method === 'closeApp')).toBe(true);
    const parsed = await parseMobileAppState(blob, 'android', APP_ID);
    expect(parsed.platform).toBe('android');
    if (parsed.platform !== 'android') throw new Error('expected android state');
    await expect(validateAndroidTar(parsed.dataTar)).resolves.toBeInstanceOf(Buffer);

    writeFileSync(path.join(dataDir, 'shared_prefs', 'auth.xml'), '<map/>');
    writeFileSync(path.join(dataDir, 'extra.txt'), 'stale');

    await handle.storage!.set(blob, stateCall());
    expect(cleared).toContain(APP_ID);
    expect(readFileSync(path.join(dataDir, 'shared_prefs', 'auth.xml'), 'utf8')).toContain('abc');
    expect(existsSync(path.join(dataDir, 'cache', 'temp.bin'))).toBe(false);
    expect(existsSync(path.join(dataDir, 'escape.link'))).toBe(false);
    expect(existsSync(path.join(dataDir, 'extra.txt'))).toBe(false);

    await endAttempt(h);
    expect(cleared.length).toBeGreaterThanOrEqual(2);
    expect(existsSync(path.join(dataDir, 'shared_prefs'))).toBe(false);
  });

  it('captures and restores an empty app data directory cleanly', async () => {
    const { root } = createApksimRoot('_empty');
    vi.stubEnv('DROIDSIM_ROOT', root);
    const h = await bootStateHarness({
      platform: 'android',
      bundleId: APP_ID,
      deviceId: 'apksim:_empty',
      deviceKind: 'simulator',
      runner: createAndroidRunner().runner,
    });
    const empty = await h.handle.storage!.get(stateCall());
    const parsed = await parseMobileAppState(empty, 'android', APP_ID);
    expect(parsed.platform === 'android' && parsed.dataTar.length).toBe(0);
    await expect(h.handle.storage!.set(empty, stateCall())).resolves.toBeUndefined();
    expect(h.fake.calls.some((call) => call.method === 'clearAppData')).toBe(true);
  });

  it.each([
    ['pkg-symlink', /not a real directory/],
    ['data-symlink', /symbolic link/],
    ['group-writable', /written by other users/],
  ] as const)(
    'refuses %s before calling the driver and leaves outside files untouched',
    async (kind, messagePattern) => {
      const { root, instanceDir, dataDir } = createApksimRoot();
      vi.stubEnv('DROIDSIM_ROOT', root);
      const outside = makeTempDir('e2e-apksim-guard-');
      writeFileSync(path.join(outside, 'keep.txt'), 'safe');

      if (kind === 'pkg-symlink') {
        rmSync(dataDir, { recursive: true, force: true });
        symlinkSync(outside, dataDir);
      } else if (kind === 'data-symlink') {
        mkdirSync(path.join(outside, 'data', APP_ID), { recursive: true });
        rmSync(path.join(instanceDir, 'data'), { recursive: true, force: true });
        symlinkSync(outside, path.join(instanceDir, 'data'));
      } else {
        chmodSync(instanceDir, 0o775);
      }

      const { handle, fake } = await bootStateHarness({
        platform: 'android',
        bundleId: APP_ID,
        deviceId: 'apksim:demo',
        deviceKind: 'simulator',
        runner: createAndroidRunner().runner,
      });
      const before = fake.calls.length;
      const emptyBlob = await packMobileStateBlob({ platform: 'android', appId: APP_ID }, []);

      await expect(handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(messagePattern) });
      await expect(handle.storage!.set(emptyBlob, stateCall())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(messagePattern) });
      expect(fake.calls.slice(before)).toEqual([]);
      expect(readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('safe');
    },
  );

  it('reports not-installed on get/set with install hint and ignores APP_NOT_INSTALLED on clear', async () => {
    const { root, dataDir } = createApksimRoot();
    vi.stubEnv('DROIDSIM_ROOT', root);

    const h = await bootStateHarness({
      platform: 'android',
      bundleId: APP_ID,
      deviceId: 'apksim:demo',
      deviceKind: 'simulator',
      appPath: '/tmp/app.apk',
      runner: createAndroidRunner().runner,
    });
    const { handle, fake } = h;
    await handle.storage!.get(stateCall());
    rmSync(dataDir, { recursive: true, force: true });
    const emptyBlob = await packMobileStateBlob({ platform: 'android', appId: APP_ID }, []);

    await expect(handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(handle.storage!.set(emptyBlob, stateCall())).rejects.toMatchObject({
      code: 'INVALID_STATE',
      message: expect.stringContaining('app.install'),
    });

    let clearCalled = 0;
    fake.respond('clearAppData', () => {
      clearCalled += 1;
      throw new Refusal('APP_NOT_INSTALLED', 'not installed');
    });
    await expect(endAttempt(h)).resolves.toBeUndefined();
    expect(clearCalled).toBe(1);
  });
});
