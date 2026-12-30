import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { devNull } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineStorageData } from '@e2e-dev/core/engine';
import { packMobileStateBlob, SQLITE_HEADER } from '../../src/state/codec.ts';
import { parseMobileAppState } from '../../src/state/index.ts';
import { captureIosState, clearIosState, restoreIosState, type IosAppStateData } from '../../src/state/ios.ts';
import { defaultStateCommandRunner } from '../../src/state/runner.ts';
import { observed } from '../helpers/engine.ts';
import {
  bootStateHarness,
  cleanupTempDirs,
  createIosRunner,
  endAttempt,
  listTarPaths,
  makeFakeSqlite,
  makeSimulatorLayout,
  makeTar,
  makeTempDir,
  stateCall,
} from '../helpers/state-fixtures.ts';

afterEach(cleanupTempDirs);

describe('iOS simulator state capture and restore', () => {
  it('captures container, SQLite WAL backup, live preferences, App Groups, and keychain, restores across simulators, and scrubs both attempts', async () => {
    const groupId = 'group.com.example.shared';
    const simA = makeSimulatorLayout('UDID-A', 'APP-UUID-A', groupId);
    const simB = makeSimulatorLayout('UDID-B', 'APP-UUID-B', groupId);

    writeFileSync(path.join(simA.dataDir, 'Documents', 'session.json'), '{"user":"alice"}');
    writeFileSync(path.join(simA.dataDir, 'Library', 'Preferences', 'stale-disk-only.plist'), 'skip');
    const dbPath = path.join(simA.dataDir, 'Library', 'Application Support', 'app.sqlite');
    writeFileSync(dbPath, makeFakeSqlite('base-page'));
    writeFileSync(`${dbPath}-wal`, '+wal-commit');
    writeFileSync(`${dbPath}-shm`, 'stale-shm');
    writeFileSync(`${dbPath}-journal`, 'stale-rollback-journal');
    symlinkSync('session.json', path.join(simA.dataDir, 'Documents', 'current.json'));
    symlinkSync('/etc/hosts', path.join(simA.dataDir, 'Documents', 'outside-link'));
    writeFileSync(path.join(simA.dataDir, 'Library', 'Caches', 'big.bin'), 'cache');
    writeFileSync(path.join(simA.groupDir!, 'shared-token.txt'), 'group-alice');
    writeFileSync(simA.keychainPath, makeFakeSqlite('kc-alice'));
    writeFileSync(`${simA.keychainPath}-wal`, '+kc-wal');

    writeFileSync(path.join(simB.dataDir, 'Documents', 'stale-bob.json'), 'bob');
    writeFileSync(path.join(simB.dataDir, 'tmp', 'old.tmp'), 'old-tmp');
    writeFileSync(path.join(simB.groupDir!, 'stale-group.txt'), 'group-bob');
    writeFileSync(simB.keychainPath, makeFakeSqlite('kc-bob'));
    writeFileSync(`${simB.keychainPath}-wal`, 'bob-wal');

    const plistA = '<?xml version="1.0"?><plist version="1.0"><dict><key>loggedIn</key><true/></dict></plist>';
    const groupPlistA = '<?xml version="1.0"?><plist version="1.0"><dict><key>org</key><string>acme</string></dict></plist>';
    const defaultsA = new Map([['com.example.app.plist', plistA], [`${groupId}.plist`, groupPlistA]]);
    const suite = 'UITest Session 東京.plist';
    defaultsA.set(suite, plistA);
    writeFileSync(path.join(simA.dataDir, 'Library', 'Preferences', suite), plistA);
    const defaultsB = new Map([['stale-suite.plist', '<plist><dict/></plist>']]);
    writeFileSync(path.join(simB.dataDir, 'Library', 'Preferences', 'stale-suite.plist'), 'stale');

    const { runner, calls, sqliteBackups } = createIosRunner(
      new Map([
        ['UDID-A', { dataDir: simA.dataDir, keychainPath: simA.keychainPath, groups: new Map([[groupId, simA.groupDir!]]), defaults: defaultsA }],
        ['UDID-B', { dataDir: simB.dataDir, keychainPath: simB.keychainPath, groups: new Map([[groupId, simB.groupDir!]]), defaults: defaultsB }],
      ]),
    );

    const hA = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner });
    const captured = await hA.handle.storage!.get(stateCall());
    expect(captured.data.type).toBe('application/gzip');
    const parsed = (await parseMobileAppState(captured, 'ios', 'com.example.app')) as IosAppStateData;
    expect(calls.some((c) => c.includes(`defaults export ${path.join(realpathSync(simA.dataDir), 'Library', 'Preferences', 'com.example.app.plist')} -`))).toBe(true);
    expect(sqliteBackups).toEqual(expect.arrayContaining([dbPath, simA.keychainPath]));
    expect((await listTarPaths(parsed.containerTar)).some((p) => p.startsWith('Library/Preferences'))).toBe(false);

    await endAttempt(hA);
    expect(existsSync(path.join(simA.dataDir, 'Documents', 'session.json'))).toBe(false);
    expect(existsSync(simA.keychainPath)).toBe(false);
    expect(defaultsA.size).toBe(0);

    const hB = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-B', slot: 1, runner });
    await hB.handle.storage!.set(captured, stateCall());

    expect(calls).toContain('xcrun simctl terminate UDID-B com.example.app');
    expect(calls.some((c) => c.includes('cfprefsd'))).toBe(false);
    expect(calls.some((c) => c.includes('launchctl kickstart -k user/foreground/com.apple.securityd'))).toBe(true);

    expect(readFileSync(path.join(simB.dataDir, 'Documents', 'session.json'), 'utf8')).toBe('{"user":"alice"}');
    expect(existsSync(path.join(simB.dataDir, 'Documents', 'stale-bob.json'))).toBe(false);
    expect(existsSync(path.join(simB.dataDir, 'Documents', 'outside-link'))).toBe(false);
    expect(existsSync(path.join(simB.dataDir, 'tmp', 'old.tmp'))).toBe(false);
    expect(lstatSync(path.join(simB.dataDir, 'Documents', 'current.json')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(path.join(simB.dataDir, 'Documents', 'current.json'))).toBe('session.json');
    expect(readFileSync(path.join(simB.dataDir, 'Library', 'Application Support', 'app.sqlite')).toString('utf8', 200, 211)).toBe('+wal-commit');
    expect(existsSync(path.join(simB.dataDir, 'Library', 'Application Support', 'app.sqlite-journal'))).toBe(false);
    expect(readFileSync(path.join(simB.dataDir, '.com.apple.mobile_container_manager.metadata.plist'), 'utf8')).toBe('meta-APP-UUID-B');
    expect(readFileSync(path.join(simB.groupDir!, 'shared-token.txt'), 'utf8')).toBe('group-alice');
    expect(defaultsB.get('com.example.app.plist')).toBe(plistA);
    expect(defaultsB.get(suite)).toBe(plistA);
    expect(defaultsB.get(`${groupId}.plist`)).toBe(groupPlistA);
    expect(defaultsB.has('stale-suite.plist')).toBe(false);
    expect(readFileSync(simB.keychainPath).toString('utf8', 200, 207)).toBe('+kc-wal');
    expect(existsSync(`${simB.keychainPath}-wal`)).toBe(false);

    await endAttempt(hB);
    expect(existsSync(path.join(simB.dataDir, 'Documents', 'session.json'))).toBe(false);
    expect(existsSync(path.join(simB.groupDir!, 'shared-token.txt'))).toBe(false);
    expect(calls).toContain('xcrun simctl keychain UDID-B reset');
  });

  describe('WebView cookies in the simulator-wide file', () => {
    const appId = 'com.example.app';

    function simulator(udid: string, cookies?: string) {
      const sim = makeSimulatorLayout(udid, `APP-${udid}`);
      if (cookies !== undefined) {
        mkdirSync(path.dirname(sim.webViewCookiesPath), { recursive: true });
        writeFileSync(sim.webViewCookiesPath, cookies);
      }
      return sim;
    }

    async function boot(sim: ReturnType<typeof simulator>, deviceId: string, slot = 0, failTerminate = false) {
      const { runner } = createIosRunner(new Map([[deviceId, sim]]), { failTerminate });
      return bootStateHarness({ platform: 'ios', bundleId: appId, deviceId, slot, runner });
    }

    it.each([
      ['replaces the cookies of the last user', 'cook-bob'],
      ['creates the file on a simulator without one', undefined],
    ])('%s on restore and removes them at close', async (_case, before) => {
      const simA = simulator('UDID-A', 'cook-ada');
      const simB = simulator('UDID-B', before);
      const hA = await boot(simA, 'UDID-A');
      const saved = await hA.handle.storage!.get(stateCall());
      expect(readFileSync(simA.webViewCookiesPath, 'utf8')).toBe('cook-ada');
      await endAttempt(hA);
      expect(existsSync(simA.webViewCookiesPath)).toBe(false);

      const hB = await boot(simB, 'UDID-B', 1);
      await hB.handle.storage!.set(saved, stateCall());
      expect(readFileSync(simB.webViewCookiesPath, 'utf8')).toBe('cook-ada');
      expect(readdirSync(path.dirname(simB.webViewCookiesPath))).toEqual(['Cookies.binarycookies']);
      await endAttempt(hB);
      expect(existsSync(simB.webViewCookiesPath)).toBe(false);
    });

    it.each([
      ['has no cookie file', undefined],
      ['has an empty cookie file', ''],
    ])('removes the cookies of the last user when the saved simulator %s', async (_case, cookies) => {
      const saved = await (await boot(simulator('UDID-A', cookies), 'UDID-A')).handle.storage!.get(stateCall());
      const simB = simulator('UDID-B', 'cook-bob');
      await (await boot(simB, 'UDID-B', 1)).handle.storage!.set(saved, stateCall());
      expect(existsSync(simB.webViewCookiesPath)).toBe(false);
    });

    it('keeps the current cookies when the restore is refused or cannot stop the app', async () => {
      const container = { path: 'container.tar', data: Buffer.alloc(0) };
      const state = (cookies: string) => packMobileStateBlob({ platform: 'ios', appId }, [
        container,
        { path: 'webview-cookies.binarycookies', data: Buffer.from(cookies) },
      ]);
      const sim = simulator('UDID-A', 'cook-bob');
      const refused = await boot(sim, 'UDID-A');
      await expect(refused.handle.storage!.set(await state('not cookies'), stateCall())).rejects.toMatchObject({ code: 'INVALID_STATE' });
      const stuck = await boot(sim, 'UDID-A', 1, true);
      await expect(stuck.handle.storage!.set(await state('cook-ada'), stateCall())).rejects.toThrow('could not terminate');
      expect(readFileSync(sim.webViewCookiesPath, 'utf8')).toBe('cook-bob');
    });

    it('removes the cookies at close even when the app was uninstalled', async () => {
      const home = makeTempDir('e2e-home-');
      const cookies = path.join(home, 'Library/Developer/CoreSimulator/Devices/UDID-A/data/Library/Cookies/Cookies.binarycookies');
      mkdirSync(path.dirname(cookies), { recursive: true });
      writeFileSync(cookies, 'cook-ada');
      const { runner } = createIosRunner(new Map());
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      try {
        await expect(clearIosState({ platform: 'ios', deviceId: 'UDID-A', appId, env: {} }, runner, new AbortController().signal))
          .rejects.toThrow('reinstall the same build');
      } finally {
        vi.unstubAllEnvs();
      }
      expect(existsSync(cookies)).toBe(false);
    });

    it('counts the cookies toward the capture and restore limits', async () => {
      const sim = simulator('UDID-A', `cook${'x'.repeat(5_000)}`);
      const { runner } = createIosRunner(new Map([['UDID-A', sim]]));
      const context = { platform: 'ios' as const, deviceId: 'UDID-A', appId, env: {} };
      const { signal } = new AbortController();
      const data = (await parseMobileAppState(await captureIosState(context, runner, signal), 'ios', appId)) as IosAppStateData;
      const limits = { maxUncompressedBytes: data.containerTar.length + 4_000 };
      await expect(captureIosState(context, runner, signal, limits)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
      await expect(restoreIosState(data, context, runner, signal, limits)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    });
  });

  it('rejects symlinked Preferences, malformed plists, truncated keychains, and oversized paths before mutating', async () => {
    const outside = makeTempDir('e2e-outside-prefs-');
    writeFileSync(path.join(outside, 'secret.plist'), '<plist><dict/></plist>');

    const sim = makeSimulatorLayout('UDID-PREFS', 'APP-P');
    symlinkSync(path.join(outside, 'secret.plist'), path.join(sim.dataDir, 'Library', 'Preferences', 'secret.plist'));
    const { runner, calls } = createIosRunner(new Map([['UDID-PREFS', { dataDir: sim.dataDir }]]));
    const hCap = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-PREFS', runner });
    await hCap.handle.storage!.get(stateCall());
    expect(calls.some((c) => c.includes('secret.plist'))).toBe(false);

    rmSync(path.join(sim.dataDir, 'Library'), { recursive: true, force: true });
    symlinkSync(outside, path.join(sim.dataDir, 'Library'));
    const callsBefore = calls.length;
    await hCap.handle.storage!.get(stateCall());
    expect(calls.slice(callsBefore).some((c) => c.includes('defaults export'))).toBe(false);

    const simR = makeSimulatorLayout('UDID-R', 'APP-R');
    writeFileSync(path.join(simR.dataDir, 'Documents', 'keep.txt'), 'precious');
    const r = createIosRunner(new Map([['UDID-R', { dataDir: simR.dataDir, keychainPath: simR.keychainPath }]]));
    const hR = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-R', runner: r.runner });

    const validPlist = Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict><key>a</key><true/></dict></plist>');
    const manifest = { platform: 'ios' as const, appId: 'com.example.app' };
    const container = { path: 'container.tar', data: await makeTar([{ name: 'Documents', type: 'directory' }]) };
    const badStates: [EngineStorageData, RegExp][] = [
      [await packMobileStateBlob(manifest, [
        {
          path: 'container.tar',
          data: await makeTar([
            { name: 'Documents', type: 'directory' },
            { name: 'Library', type: 'symlink', linkname: 'Documents' },
          ]),
        },
      ]), /must not replace required directory/],
      [await packMobileStateBlob(manifest, [container, { path: `preferences/${'p'.repeat(260)}.plist`, data: validPlist }]), /invalid iOS preference file name/],
      [await packMobileStateBlob(manifest, [container, { path: 'preferences/com.example.app.plist', data: Buffer.from('<plist><broken') }]), /not a valid plist/],
      [await packMobileStateBlob(manifest, [container, { path: 'keychain.db', data: Buffer.concat([SQLITE_HEADER, Buffer.from('short')]) }]), /not a valid SQLite database/],
    ];
    for (const name of ['Documents', 'Library/Caches', 'tmp']) {
      const data = await makeTar([{ name, content: 'not a directory' }]);
      badStates.push([await packMobileStateBlob(manifest, [{ path: 'container.tar', data }]), /must not replace required directory/]);
    }
    for (const [bad, reason] of badStates) {
      await expect(hR.handle.storage!.set(bad, stateCall())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(reason) });
    }
    await endAttempt(hR);
    expect(r.calls.some((c) => c.includes('terminate') || c.includes('defaults'))).toBe(false);
    expect(readFileSync(path.join(simR.dataDir, 'Documents', 'keep.txt'), 'utf8')).toBe('precious');
  });

  describe('waits for iOS to suspend the app before it reads the container', () => {
    const appId = 'com.example.app';
    const cookies = 'Library/Cookies/com.example.app.binarycookies';

    async function openedApp(
      states: readonly (string | Error)[],
      { captureMs = 0, onCapture, ...runnerOptions }: Parameters<typeof createIosRunner>[1]
        & { captureMs?: number; onCapture?: () => void } = {},
    ) {
      const sim = makeSimulatorLayout('UDID-1', 'APP-1');
      const fake = createIosRunner(new Map([['UDID-1', sim]]), runnerOptions).runner;
      const runner = {
        ...fake,
        execText: async (...call: Parameters<typeof fake.execText>) => {
          if (call[1].at(-1) === 'data') {
            onCapture?.();
            if (captureMs > 0) await slow(captureMs);
          }
          return fake.execText(...call);
        },
      };
      const h = await bootStateHarness({ platform: 'ios', bundleId: appId, runner });
      h.fake.respond('apps.open', () => ({ session: 's', appName: 'Example', appBundleId: appId, identifiers: {} }));
      await h.handle.openApp!(undefined, stateCall());
      const left = [...states];
      h.fake.respond('command.appState', () => {
        const state = left.length > 1 ? left.shift()! : left[0]!;
        if (state instanceof Error) throw state;
        if (state === 'runningBackgroundSuspended') {
          mkdirSync(path.join(sim.dataDir, 'Library', 'Cookies'), { recursive: true });
          writeFileSync(path.join(sim.dataDir, cookies), 'sid=1');
        }
        return { platform: 'ios', appName: 'Example', appBundleId: appId, source: 'runner', state, surface: 'app' };
      });
      const opened = h.fake.calls.length;
      const commands = (): [string, unknown][] => h.fake.calls.slice(opened)
        .filter(({ method }) => method === 'command.home' || method === 'apps.open')
        .map(({ method, args }) => [method, args]);
      const save = async (timeoutMs?: number, signal?: AbortSignal): Promise<string[]> => {
        const saved = await h.handle.storage!.get(stateCall(timeoutMs, signal));
        return listTarPaths(((await parseMobileAppState(saved, 'ios', appId)) as IosAppStateData).containerTar);
      };
      return { h, sim, commands, save };
    }

    // oxlint-disable-next-line e2e/no-test-sleep -- a fake modeling a slow device
    const slow = (ms: number): Promise<void> => new Promise((resolve) => {
      setTimeout(resolve, ms);
    });

    const home = ['command.home', { platform: 'ios' }];
    const reopen = ['apps.open', { app: appId, platform: 'ios', snapshot: false }];

    it('sends an app in front home and reopens it without a relaunch', async () => {
      const { commands, save } = await openedApp(['runningForeground', 'runningForeground', 'runningBackground', 'runningBackgroundSuspended']);
      expect(await save()).toContain(cookies);
      expect(commands()).toEqual([home, reopen]);
    });

    it('rejects a node read before a save that failed after sending the app home', async () => {
      const { h, save } = await openedApp(['runningForeground', 'runningBackgroundSuspended'], {
        onCapture: () => {
          throw new Error('no data container');
        },
      });
      h.fake.respond('capture.snapshot', () => ({ nodes: [{ index: 0, type: 'Button', label: 'Submit', rect: { x: 0, y: 0, width: 10, height: 10 } }] }));
      const { ref } = await observed(h, 'Submit');
      await expect(save()).rejects.toThrow('no data container');
      await expect(h.handle.perform!(ref, { kind: 'tap' }, { ...stateCall(), origin: 'test' })).rejects.toMatchObject({ code: 'NODE_STALE' });
    });

    it('saves an app already in the background at once and leaves it there', async () => {
      const { h, commands, save } = await openedApp(['runningBackground', 'runningBackgroundSuspended']);
      expect(await save()).not.toContain(cookies);
      expect(commands()).toEqual([]);
      expect(h.fake.methods().filter((method) => method === 'command.appState')).toHaveLength(1);
    });

    it('saves an app that iOS never suspends once a third of the timeout has passed', async () => {
      const { h, commands, save } = await openedApp(['runningForeground', 'runningBackground']);
      let back = false;
      h.fake.respond('apps.open', async () => {
        await slow(200);
        back = true;
        return {};
      });
      expect(await save(1_500)).not.toContain(cookies);
      expect(commands()).toEqual([home, reopen]);
      expect(back).toBe(true);
    });

    it('keeps waiting when a state read fails after the app went home', async () => {
      const { commands, save } = await openedApp(['runningForeground', new Error('runner is busy'), 'runningBackgroundSuspended']);
      expect(await save()).toContain(cookies);
      expect(commands()).toEqual([home, reopen]);
    });

    it('sends no reopen once the call has no time left for it', async () => {
      let clock: { mockRestore(): void } | undefined;
      const { commands, save } = await openedApp(['runningForeground', 'runningBackgroundSuspended'], {
        onCapture: () => {
          clock ??= vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2_800);
        },
      });
      try {
        expect(await save(3_000)).toContain(cookies);
        expect(commands()).toEqual([home]);
      } finally {
        clock?.mockRestore();
      }
    });

    async function saveUnderShortTimeout(hanging?: string) {
      const { h, save } = await openedApp(['runningForeground', 'runningBackground'], { captureMs: 1_600 });
      let release = (): void => undefined;
      const stuck = new Promise<void>((resolve) => {
        release = resolve;
      });
      if (hanging !== undefined) h.fake.respond(hanging, () => stuck);
      try {
        expect(await save(3_000)).toContain('Documents');
      } finally {
        release();
      }
      return h;
    }

    it('leaves two thirds of the timeout to the capture when iOS never suspends the app', async () => {
      await saveUnderShortTimeout();
    });

    it.each([
      ['the home press hangs', 'command.home'],
      ['the state read hangs', 'command.appState'],
    ])('cancels the call and leaves two thirds of the timeout to the capture when %s', async (_case, hanging) => {
      const h = await saveUnderShortTimeout(hanging);
      expect(h.fake.calls.findLast(({ method }) => method === hanging)?.signal?.aborted).toBe(true);
    });

    it.each([
      ['agent-device cannot read the state', new Error('runner is gone')],
      ['the app is not running', 'notRunning'],
    ])('saves without going home when %s', async (_case, state) => {
      const { commands, save } = await openedApp([state]);
      await save();
      expect(commands()).toEqual([]);
    });

    it('saves without going home when the state read is for another app', async () => {
      const { h, commands, save } = await openedApp(['runningForeground']);
      h.fake.respond('command.appState', () => ({ platform: 'ios', appName: 'Settings', appBundleId: 'com.apple.Preferences', source: 'runner', state: 'runningForeground', surface: 'app' }));
      await save();
      expect(commands()).toEqual([]);
    });

    it('still saves when the home press fails', async () => {
      const { h, commands, save } = await openedApp(['runningForeground', 'runningBackgroundSuspended']);
      h.fake.respond('command.home', () => {
        throw new Error('the press timed out');
      });
      expect(await save()).toContain(cookies);
      expect(commands()).toEqual([home, reopen]);
    });

    it('stops waiting after 10 seconds however long the timeout is', async () => {
      const { commands, save } = await openedApp(['runningForeground', 'runningBackground']);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const saving = save(120_000);
        await vi.advanceTimersByTimeAsync(9_000);
        expect(commands()).toEqual([home]);
        await vi.advanceTimersByTimeAsync(1_500);
        vi.useRealTimers();
        await saving;
        expect(commands()).toEqual([home, reopen]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('returns the saved state when the app cannot be reopened', async () => {
      const { h, commands, save } = await openedApp(['runningForeground', 'runningBackgroundSuspended']);
      h.fake.respond('apps.open', () => {
        throw new Error('launch failed');
      });
      expect(await save()).toContain(cookies);
      expect(commands()).toEqual([home, reopen]);
    });

    it('returns the saved state within the timeout when the app does not come back', async () => {
      const { h, save } = await openedApp(['runningForeground', 'runningBackgroundSuspended']);
      let release = (): void => undefined;
      const stuck = new Promise<void>((resolve) => {
        release = resolve;
      });
      h.fake.respond('apps.open', () => stuck);
      try {
        expect(await save(1_500)).toContain('Documents');
      } finally {
        release();
      }
    });

    it('does not reopen the app after a cancelled save', async () => {
      const { h, commands, save } = await openedApp(['runningForeground', 'runningBackground']);
      const cancel = new AbortController();
      const saving = save(30_000, cancel.signal);
      await vi.waitFor(() => expect(commands()).toEqual([home]));
      cancel.abort();
      await expect(saving).rejects.toMatchObject({ code: 'CANCELLED' });
      await h.handle.closeApp!(stateCall());
      expect(commands()).toEqual([home]);
    }, 5_000);

    it('stops waiting once iOS says the app is not running', async () => {
      const { commands, save } = await openedApp(['runningForeground', 'notRunning']);
      await save(30_000);
      expect(commands()).toEqual([home, reopen]);
    }, 5_000);

    it('stops waiting once the handle closes', async () => {
      const { h, commands, save } = await openedApp(['runningForeground', 'runningBackground']);
      const saving = save(30_000).catch(() => undefined);
      await vi.waitFor(() => expect(commands()).toEqual([home]));
      await h.surface.close({ signal: new AbortController().signal, timeoutMs: 5_000 });
      await saving;
    }, 5_000);

    it('cancels in agent-device a reopen that the save stops waiting for', async () => {
      const { h, save } = await openedApp(['runningForeground', 'runningBackgroundSuspended']);
      let sent: AbortSignal | undefined;
      let release = (): void => undefined;
      const stuck = new Promise<void>((resolve) => {
        release = resolve;
      });
      h.fake.respond('apps.open', (options) => {
        sent = (options as { signal?: AbortSignal }).signal;
        return stuck;
      });
      try {
        await save(1_500);
        await vi.waitFor(() => expect(sent?.aborted).toBe(true));
      } finally {
        release();
      }
    });

    it('asks for no state before the app is opened', async () => {
      const sim = makeSimulatorLayout('UDID-1', 'APP-1');
      const h = await bootStateHarness({ platform: 'ios', bundleId: appId, runner: createIosRunner(new Map([['UDID-1', sim]])).runner });
      await h.handle.storage!.get(stateCall());
      expect(h.fake.methods()).toEqual(['devices.boot']);
    });

    it('reopens the app and reports the capture error when the capture fails', async () => {
      const { sim, commands, save } = await openedApp(['runningForeground', 'runningBackgroundSuspended'], { backupReturnsUndefined: true });
      writeFileSync(sim.keychainPath, makeFakeSqlite('kc'));
      await expect(save()).rejects.toThrow('could not back up iOS simulator keychain');
      expect(commands()).toEqual([home, reopen]);
    });
  });

  it('does not schedule a wipe when termination fails before the first restore write', async () => {
    const sim = makeSimulatorLayout('UDID-1', 'APP-1');
    const keep = path.join(sim.dataDir, 'Documents', 'keep.txt');
    writeFileSync(keep, 'untouched');
    const { runner, calls } = createIosRunner(new Map([['UDID-1', sim]]), { failTerminate: true });
    const appId = 'com.example.app';
    const target = await bootStateHarness({ platform: 'ios', bundleId: appId, runner });
    const state = await packMobileStateBlob({ platform: 'ios', appId }, [{ path: 'container.tar', data: Buffer.alloc(0) }]);
    await expect(target.handle.storage!.set(state, stateCall())).rejects.toThrow('could not terminate');
    await endAttempt(target);
    expect(calls.filter((command) => command.includes('terminate'))).toHaveLength(1);
    expect(readFileSync(keep, 'utf8')).toBe('untouched');
  });

  it('evicts a replaced domain before import fails and clears partially restored files at close', async () => {
    const sim = makeSimulatorLayout('UDID-1', 'APP-1');
    const suite = 'secondary.plist';
    const defaults = new Map([[suite, 'old credentials']]);
    writeFileSync(path.join(sim.dataDir, 'Library', 'Preferences', suite), 'old credentials');
    const { runner } = createIosRunner(new Map([['UDID-1', { ...sim, defaults }]]));
    const appId = 'com.example.app';
    const target = await bootStateHarness({
      platform: 'ios', bundleId: appId,
      runner: {
        ...runner,
        execWithStdin: async (file, args, stdin, options) => args.includes('import')
          ? { exitCode: 1, stdout: '', stderr: 'import failed' }
          : runner.execWithStdin(file, args, stdin, options),
      },
    });
    const state = await packMobileStateBlob({ platform: 'ios', appId }, [
      { path: 'container.tar', data: await makeTar([{ name: 'Documents/token', content: 'new credentials' }]) },
      { path: `preferences/${suite}`, data: Buffer.from('<plist><dict><key>signedIn</key><true/></dict></plist>') },
    ]);
    await expect(target.handle.storage!.set(state, stateCall())).rejects.toThrow('could not restore iOS preferences');
    expect(defaults.has(suite)).toBe(false);
    const token = path.join(sim.dataDir, 'Documents', 'token');
    expect(readFileSync(token, 'utf8')).toBe('new credentials');
    await endAttempt(target);
    expect(existsSync(token)).toBe(false);
  });

  it('clears destination App Groups, resets keychain, and deletes stale preferences when restoring an empty snapshot', async () => {
    const groupId = 'group.com.example.shared';
    const simA = makeSimulatorLayout('UDID-A', 'APP-A');
    const simB = makeSimulatorLayout('UDID-B', 'APP-B', groupId);
    writeFileSync(path.join(simB.groupDir!, 'stale.txt'), 'secret');
    writeFileSync(simB.keychainPath, makeFakeSqlite('stale-kc'));
    const defaultsB = new Map([['com.example.app.plist', 'stale']]);
    writeFileSync(path.join(simB.dataDir, 'Library', 'Preferences', 'com.example.app.plist'), 'stale');

    const { runner, calls } = createIosRunner(
      new Map([
        ['UDID-A', { dataDir: simA.dataDir, keychainPath: simA.keychainPath }],
        ['UDID-B', { dataDir: simB.dataDir, keychainPath: simB.keychainPath, groups: new Map([[groupId, simB.groupDir!]]), defaults: defaultsB }],
      ]),
    );
    const hA = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner });
    const emptySnapshot = await hA.handle.storage!.get(stateCall());

    const hB = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-B', slot: 1, runner });
    await hB.handle.storage!.set(emptySnapshot, stateCall());

    expect(existsSync(path.join(simB.groupDir!, 'stale.txt'))).toBe(false);
    expect(existsSync(path.join(simB.groupDir!, 'Library', 'Preferences'))).toBe(false);
    expect(defaultsB.size).toBe(0);
    expect(calls).toContain('xcrun simctl keychain UDID-B reset');
  });

  describe('context.storage.clear()', () => {
    const groupId = 'group.com.example.shared';

    async function clearOn(containerPath: (dataDir: string) => string | undefined, options: Parameters<typeof createIosRunner>[1] = {}, platform: 'ios' | 'android' = 'ios') {
      const sim = makeSimulatorLayout('UDID-A', 'APP-A', groupId);
      const token = path.join(sim.groupDir!, 'token');
      writeFileSync(token, 'secret');
      mkdirSync(path.join(sim.groupDir!, 'Library', 'Preferences'));
      writeFileSync(path.join(sim.groupDir!, 'Library', 'Preferences', `${groupId}.plist`), 'user');
      const defaults = new Map([[`${groupId}.plist`, 'user'], ['com.example.app.plist', 'user']]);
      const { runner, calls } = createIosRunner(
        new Map([['UDID-A', { dataDir: sim.dataDir, keychainPath: sim.keychainPath, groups: new Map([[groupId, sim.groupDir!]]), defaults }]]),
        options,
      );
      const h = await bootStateHarness({ platform, bundleId: 'Example App', deviceId: 'UDID-A', runner });
      h.fake.respond('settings.update', (args) =>
        (args as { setting: string }).setting === 'clear-app-state' ? { bundleId: 'com.example.app', containerPath: containerPath(sim.dataDir) } : {});
      await h.handle.openApp!(undefined, stateCall());
      const reset = h.handle.reset!(stateCall());
      return { h, reset, calls, defaults, token, metadata: path.join(sim.groupDir!, '.com.apple.mobile_container_manager.metadata.plist'), set: path.join(sim.simDataRoot, '..', '..') };
    }

    it.skipIf(process.platform === 'win32')("empties the app's preferences and App Groups in the simulator set agent-device cleared", async () => {
      const { h, reset, calls, defaults, token, metadata, set } = await clearOn((dataDir) => dataDir);
      await reset;
      expect(existsSync(token)).toBe(false);
      expect(defaults.size).toBe(0);
      expect(existsSync(metadata)).toBe(true);
      expect(calls).toContain(`xcrun simctl --set ${set} get_app_container UDID-A com.example.app groups`);
      expect(calls.every((call) => call.startsWith(`xcrun simctl --set ${set} `))).toBe(true);
      expect(h.fake.lastArgs('settings.update')).toMatchObject({ permission: 'all', state: 'reset' });
    });

    it.each([
      ['is on another host', () => '/Users/remote/Devices/UDID-A/data/Containers/Data/Application/APP-A'],
      ['is not reported', () => undefined],
      ['is not an app data container', (dataDir: string) => path.dirname(dataDir)],
    ])('runs no simctl command when the container %s', async (_, containerPath) => {
      const { reset, calls, token } = await clearOn(containerPath);
      await reset;
      expect(calls).toEqual([]);
      expect(existsSync(token)).toBe(true);
    });

    it('runs no simctl command on Android', async () => {
      const { reset, calls } = await clearOn((dataDir) => dataDir, {}, 'android');
      await reset;
      expect(calls).toEqual([]);
    });

    it.skipIf(process.platform === 'win32')('cancels while a simctl command is still running, and the next attempt waits for it', async () => {
      const sim = makeSimulatorLayout('UDID-A', 'APP-A', groupId);
      const { runner } = createIosRunner(new Map([['UDID-A', { dataDir: sim.dataDir, groups: new Map([[groupId, sim.groupDir!]]) }]]));
      let started!: (signal: AbortSignal) => void;
      const running = new Promise<AbortSignal>((resolve) => { started = resolve; });
      let finish!: () => void;
      const slow: typeof runner = {
        ...runner,
        execText: (_file, _args, { signal }) => {
          started(signal);
          return new Promise((_resolve, reject) => {
            finish = () => reject(signal.reason);
          });
        },
      };
      const h = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner: slow });
      h.fake.respond('settings.update', () => ({ bundleId: 'com.example.app', containerPath: sim.dataDir }));
      const abort = new AbortController();
      const reset = h.handle.reset!(stateCall(10_000, abort.signal));
      const passed = await running;
      abort.abort();
      await expect(reset).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(passed.aborted).toBe(true);
      await endAttempt(h);
      let opened = false;
      const next = h.open().then(() => { opened = true; });
      // oxlint-disable-next-line e2e/no-test-sleep -- negative wait: the next attempt must not open yet
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(opened).toBe(false);
      finish();
      await next;
      await endAttempt(h);
    });

    it.skipIf(process.platform === 'win32')('fails when an App Group cannot be emptied, and leaves the app closed', async () => {
      const { h, reset } = await clearOn((dataDir) => dataDir, { failPreferenceDeleteOnce: `${groupId}.plist` });
      await expect(reset).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
      expect(h.fake.lastArgs('settings.update')).toMatchObject({ permission: 'all', state: 'reset' });
      await expect(h.handle.observe!({}, stateCall())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    });
  });

  it('fails closed on missing App Group, keychain backup failure, securityd kickstart failure, physical devices, non-macOS, and missing apps', async () => {
    const groupId = 'group.com.example.shared';
    const simA = makeSimulatorLayout('UDID-A', 'APP-A', groupId);
    const simB = makeSimulatorLayout('UDID-B', 'APP-B');
    writeFileSync(path.join(simA.groupDir!, 'shared.txt'), 'tok');
    writeFileSync(simA.keychainPath, makeFakeSqlite('kc'));

    const failBackup = createIosRunner(new Map([['UDID-A', { dataDir: simA.dataDir }]]), { backupReturnsUndefined: true });
    const hFail = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner: failBackup.runner });
    await expect(hFail.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    const good = createIosRunner(
      new Map([
        ['UDID-A', { dataDir: simA.dataDir, keychainPath: simA.keychainPath, groups: new Map([[groupId, simA.groupDir!]]) }],
        ['UDID-B', { dataDir: simB.dataDir }],
      ]),
    );
    const hA = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner: good.runner });
    const captured = await hA.handle.storage!.get(stateCall());

    const hB = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-B', slot: 1, runner: good.runner });
    await expect(hB.handle.storage!.set(captured, stateCall())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining(groupId) });

    const fb = createIosRunner(new Map([['UDID-A', { dataDir: simA.dataDir, keychainPath: simA.keychainPath, groups: new Map([[groupId, simA.groupDir!]]) }]]), { kickstartFgFails: true });
    const hFb = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner: fb.runner });
    await hFb.handle.storage!.set(captured, stateCall());
    expect(fb.calls.some((c) => c.includes('launchctl kickstart -k system/com.apple.securityd'))).toBe(true);

    const bothFail = createIosRunner(new Map([['UDID-A', { dataDir: simA.dataDir, keychainPath: simA.keychainPath, groups: new Map([[groupId, simA.groupDir!]]) }]]), { kickstartFgFails: true, kickstartSysFails: true });
    const hBoth = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner: bothFail.runner });
    await expect(hBoth.handle.storage!.set(captured, stateCall())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    const empty = createIosRunner(new Map());
    const hPhysical = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceKind: 'device', runner: empty.runner });
    expect(hPhysical.handle.storage).toBeUndefined();
    await expect(
      captureIosState({ platform: 'ios', deviceId: 'UDID-1', deviceKind: 'device', appId: 'com.example.app', env: {} }, empty.runner, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    const linux = createIosRunner(new Map(), { hostPlatform: 'linux' });
    const hLinux = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', runner: linux.runner });
    expect(hLinux.handle.storage).toBeUndefined();
    await expect(
      captureIosState({ platform: 'ios', deviceId: 'UDID-1', deviceKind: 'simulator', appId: 'com.example.app', env: {} }, linux.runner, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    const hMissing = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.missing', runner: empty.runner });
    await expect(hMissing.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('enforces cumulative compressed and uncompressed limits across iOS capture and restore payloads', async () => {
    const groupId = 'group.com.example.shared';
    const sim = makeSimulatorLayout('UDID-LIM', 'APP-LIM', groupId);
    writeFileSync(path.join(sim.dataDir, 'Documents', 'a.bin'), Buffer.alloc(600, 0x41));
    writeFileSync(path.join(sim.groupDir!, 'b.bin'), Buffer.alloc(600, 0x42));
    const plist = `<?xml version="1.0"?><plist version="1.0"><dict><key>k</key><string>${'v'.repeat(400)}</string></dict></plist>`;
    const defaults = new Map([['com.example.app.plist', plist]]);
    const { runner, calls } = createIosRunner(
      new Map([['UDID-LIM', { dataDir: sim.dataDir, groups: new Map([[groupId, sim.groupDir!]]), defaults }]]),
    );
    const context = {
      platform: 'ios' as const,
      deviceId: 'UDID-LIM',
      appId: 'com.example.app',
      env: {},
    };
    const signal = new AbortController().signal;

    const captured = await captureIosState(context, runner, signal);
    const data = (await parseMobileAppState(captured, 'ios', 'com.example.app')) as IosAppStateData;

    await expect(
      captureIosState(context, runner, signal, { maxUncompressedBytes: 1300 }),
    ).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    const compressedLimit = captured.data.size - 1;
    await expect(
      captureIosState(context, runner, signal, { maxCompressedBytes: compressedLimit }),
    ).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    const callsBefore = calls.length;
    await expect(
      parseMobileAppState(captured, 'ios', 'com.example.app', { maxCompressedBytes: compressedLimit }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(
      parseMobileAppState(captured, 'ios', 'com.example.app', { maxUncompressedBytes: data.containerTar.length + 64 }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(
      restoreIosState(data, context, runner, signal, { maxUncompressedBytes: data.containerTar.length + 64 }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(calls.slice(callsBefore).some((c) => c.includes('terminate'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('removes the backup and fails if SQLite cannot switch to DELETE mode', async () => {
    const directory = makeTempDir('e2e-sqlite-mode-');
    const source = path.join(directory, 'live.db');
    writeFileSync(source, makeFakeSqlite('wal'));
    const marker = path.join(directory, 'staging-path');
    writeFileSync(path.join(directory, 'sqlite3'), '#!/bin/sh\n[ "$3" = -cmd ] || exit 1\npwd > "$MARKER"\n/bin/cp "$5" "${6#.backup }"\n', { mode: 0o700 });
    const options = { env: { PATH: directory, MARKER: marker }, signal: new AbortController().signal };
    await expect(defaultStateCommandRunner.backupSqlite(source, options)).rejects.toThrow(/DELETE journal mode/);
    const stagingPath = readFileSync(marker, 'utf8').trim();
    expect(stagingPath).not.toBe(realpathSync(directory));
    expect(existsSync(stagingPath)).toBe(false);
    expect(readdirSync(directory).toSorted()).toEqual(['live.db', 'sqlite3', 'staging-path']);
  });

  it('produces a standalone backup of a WAL-mode SQLite database that opens read-only on first launch without -shm', async () => {
    const execOptions = { env: process.env, signal: new AbortController().signal };
    const probe = await defaultStateCommandRunner.execText('sqlite3', ['--version'], execOptions).catch(() => undefined);
    if (probe === undefined || probe.exitCode !== 0) return;

    const srcDir = makeTempDir('e2e-sqlite-wal-src-');
    const dstDir = makeTempDir('e2e-sqlite-wal-dst-');
    const config = makeTempDir('e2e-sqlite-config-');
    const init = '.headers on\n.mode column\n.timer on\n';
    mkdirSync(path.join(config, 'sqlite3'));
    writeFileSync(path.join(config, '.sqliterc'), init);
    writeFileSync(path.join(config, 'sqlite3', 'sqliterc'), init);
    const srcDb = path.join(srcDir, 'live.db');
    const writer = new DatabaseSync(srcDb);
    let backup: Buffer | undefined;
    try {
      writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE items(v TEXT); INSERT INTO items VALUES ('wal-only');");
      expect(readFileSync(srcDb).includes('wal-only')).toBe(false);
      expect(readFileSync(`${srcDb}-wal`).includes('wal-only')).toBe(true);
      chmodSync(srcDir, 0o555);
      backup = await defaultStateCommandRunner.backupSqlite(srcDb, {
        ...execOptions, env: { ...process.env, HOME: config, XDG_CONFIG_HOME: config },
      });
    } finally {
      chmodSync(srcDir, 0o700);
      writer.close();
    }
    expect(backup).toBeDefined();
    expect(backup![18]).toBe(1);
    expect(backup![19]).toBe(1);

    const restoredDb = path.join(dstDir, 'live.db');
    writeFileSync(restoredDb, backup!);
    const readOnly = await defaultStateCommandRunner.execText(
      'sqlite3',
      ['-init', devNull, `file:${restoredDb}?mode=ro`, 'SELECT v FROM items;'],
      execOptions,
    );
    expect(readOnly.exitCode).toBe(0);
    expect(readOnly.stdout.trim()).toBe('wal-only');
  });
});
