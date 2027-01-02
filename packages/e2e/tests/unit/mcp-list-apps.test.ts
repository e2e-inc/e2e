import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EngineError } from '@e2e-dev/core/lib/engine/contract';
import type { EngineDiscoveredApp } from '@e2e-dev/core/lib/engine/index';
import { isE2EError } from '@e2e-dev/core/lib/internal/errors';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { credentials, holdSecretRegistry, type SecretRegistry } from '@e2e-dev/core/lib/secrets';
import { loadAppDiscovery, type DiscoveryEngine, type DiscoveryEngineRef } from '../../src/session/default-engine.ts';
import { SessionHost } from '../../src/session/host.ts';
import { SessionOutput } from '../../src/session/output.ts';

function createHost(
  loadEngine: (ref: DiscoveryEngineRef) => Promise<DiscoveryEngine>,
  options?: {
    readonly trackWork?: ((work: Promise<unknown>) => void) | undefined;
  },
) {
  return new SessionHost({
    locateConfig: () => {
      throw new Error('unused');
    },
    loadConfig: async () => {
      throw new Error('unused');
    },
    loadEngineConfig: async () => {
      throw new Error('unused');
    },
    loadEngine,
    trackWork: options?.trackWork,
    env: {},
    headed: false,
    log: () => undefined,
  });
}

function fakeDiscoveryEngine(apps: readonly EngineDiscoveredApp[], name = 'desktop'): DiscoveryEngine {
  return {
    name,
    listApps: async () => apps,
  };
}

describe('SessionHost.listApps', () => {
  const sampleApps: readonly EngineDiscoveredApp[] = [
    { bundleId: 'com.apple.finder', name: 'Finder', appPath: '/System/Library/CoreServices/Finder.app', running: true },
    { bundleId: 'com.apple.systempreferences', name: 'System Settings', localizedName: '시스템 설정', appPath: '/System/Applications/System Settings.app', running: true },
    { bundleId: 'com.apple.calculator', name: 'Calculator', localizedName: '계산기', appPath: '/System/Applications/Calculator.app', running: false },
    { bundleId: 'com.apple.Notes', name: 'Notes', localizedName: 'Notes', appPath: '/System/Applications/Notes.app', running: false },
  ];

  it('lists installed and running apps with localized names, bundle IDs, and running status', async () => {
    const loadEngine = vi.fn(async () => fakeDiscoveryEngine(sampleApps));
    const host = createHost(loadEngine);

    const output = await host.listApps({ engine: '@e2e-dev/desktop' });
    expect(loadEngine).toHaveBeenCalledWith({ package: '@e2e-dev/desktop' });
    expect(output).toBe(
      [
        '4 apps on desktop, 2 running. Pass {app: {bundleId: "<id>"}} in engine.options to open_session:',
        '- Finder (com.apple.finder) [running]',
        '- 시스템 설정 / System Settings (com.apple.systempreferences) [running]',
        '- 계산기 / Calculator (com.apple.calculator)',
        '- Notes (com.apple.Notes)',
      ].join('\n'),
    );
  });

  it('filters by NFC-normalized case-insensitive query across localized name, canonical name, and bundle ID', async () => {
    const host = createHost(async () => fakeDiscoveryEngine(sampleApps));

    const nfdQuery = '\u1100\u1168\u1109\u1161\u11AB';
    const koResult = await host.listApps({ engine: '@e2e-dev/desktop', query: nfdQuery });
    expect(koResult).toContain('1 app on desktop (matching "계산"), 0 running.');
    expect(koResult).toContain('- 계산기 / Calculator (com.apple.calculator)');
    expect(koResult).not.toContain('Finder');

    const idResult = await host.listApps({ engine: '@e2e-dev/desktop', query: 'SYSTEMPREFERENCES' });
    expect(idResult).toContain('- 시스템 설정 / System Settings (com.apple.systempreferences) [running]');
    expect(idResult).not.toContain('Calculator');
  });

  it('filters by runningOnly and combines query with runningOnly', async () => {
    const host = createHost(async () => fakeDiscoveryEngine(sampleApps));

    const runningOnly = await host.listApps({ engine: '@e2e-dev/desktop', runningOnly: true });
    expect(runningOnly).toContain('2 apps on desktop (running only).');
    expect(runningOnly).toContain('- Finder (com.apple.finder) [running]');
    expect(runningOnly).toContain('- 시스템 설정 / System Settings (com.apple.systempreferences) [running]');
    expect(runningOnly).not.toContain('Calculator');

    const emptyRunning = await host.listApps({ engine: '@e2e-dev/desktop', query: '계산기', runningOnly: true });
    expect(emptyRunning).toBe('No running apps matching "계산기" found on engine "desktop".');

    const emptyAny = await host.listApps({ engine: '@e2e-dev/desktop', query: 'nonexistent' });
    expect(emptyAny).toBe('No apps matching "nonexistent" found on engine "desktop".');
  });

  it('rejects with UNSUPPORTED_CAPABILITY when the engine does not implement listApps', async () => {
    const unsupportedEngine = { name: 'web' } as unknown as DiscoveryEngine;
    const host = createHost(async () => unsupportedEngine);

    await expect(host.listApps({ engine: '@e2e-dev/web' })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: 'engine "web" (@e2e-dev/web) does not support listing apps',
    });

    const failingEngine: DiscoveryEngine = {
      name: 'desktop',
      listApps: async () => {
        throw new EngineError('UNSUPPORTED_CAPABILITY', 'listing installed apps is supported on macOS only', { retryable: false });
      },
    };
    const failingHost = createHost(async () => failingEngine);
    const caught = await failingHost.listApps({ engine: '@e2e-dev/desktop' }).catch((cause: unknown) => cause);
    expect(isE2EError(caught)).toBe(true);
    expect(caught).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: 'listing installed apps is supported on macOS only' });
  });

  it('passes engine ref objects to loadEngine', async () => {
    const loadEngine = vi.fn(async () => fakeDiscoveryEngine([]));
    const host = createHost(loadEngine);

    const ref: DiscoveryEngineRef = { package: '@acme/engine', export: 'custom' };
    const output = await host.listApps({ engine: ref });
    expect(loadEngine).toHaveBeenCalledWith(ref);
    expect(output).toBe('No apps found on engine "desktop".');
  });

  it('folds NBSP, soft hyphens, full Unicode case, and .app/.exe suffixes in queries', async () => {
    const apps: readonly EngineDiscoveredApp[] = [
      { bundleId: 'com.apple.findmy', name: 'Find My', localizedName: '나의\u00A0찾기', appPath: '/System/Applications/FindMy.app', running: false },
      { bundleId: 'com.apple.AppStore', name: 'App Store', localizedName: 'App\u00A0Store', appPath: '/System/Applications/App Store.app', running: false },
      { bundleId: 'dev.example.strasse', name: 'Straße Test', appPath: '/Applications/Straße Test.app', running: false },
      { bundleId: 'com.apple.Notes', name: 'Notes', localizedName: 'Σημειώσεις', appPath: '/System/Applications/Notes.app', running: false },
      { bundleId: 'dev.example.utorrent', name: 'µTorrent', appPath: '/Applications/µTorrent.app', running: false },
      { bundleId: 'com.apple.calculator', name: 'Calculator', localizedName: 'Reken\u00ADmachine', appPath: '/System/Applications/Calculator.app', running: false },
      { bundleId: 'com.microsoft.VSCode', name: 'Code', appPath: '/Applications/Visual Studio Code.app', running: true },
      { bundleId: 'notepad.exe', name: 'Notepad', appPath: 'C:\\Windows\\notepad.exe', running: false },
      { bundleId: 'com.example.app', name: 'Exact App ID', running: false },
      { bundleId: 'com.example.other', name: 'Other App', running: false },
    ];
    const host = createHost(async () => fakeDiscoveryEngine(apps));

    const findMy = await host.listApps({ engine: '@e2e-dev/desktop', query: '나의 찾기' });
    expect(findMy).toContain('com.apple.findmy');
    const appStore = await host.listApps({ engine: '@e2e-dev/desktop', query: 'App Store' });
    expect(appStore).toContain('- App Store (com.apple.AppStore)');
    expect(appStore).not.toContain('App Store / App Store');

    expect(await host.listApps({ engine: '@e2e-dev/desktop', query: 'STRASSE TEST' })).toContain('dev.example.strasse');
    expect(await host.listApps({ engine: '@e2e-dev/desktop', query: 'STRAẞE TEST' })).toContain('dev.example.strasse');
    expect(await host.listApps({ engine: '@e2e-dev/desktop', query: 'ΣΗΜΕΙΏΣ' })).toContain('com.apple.Notes');
    expect(await host.listApps({ engine: '@e2e-dev/desktop', query: 'ΜTorrent' })).toContain('dev.example.utorrent');
    expect(await host.listApps({ engine: '@e2e-dev/desktop', query: 'μTorrent' })).toContain('dev.example.utorrent');

    expect(await host.listApps({ engine: '@e2e-dev/desktop', query: 'Rekenmachine' })).toContain('com.apple.calculator');

    expect(await host.listApps({ engine: '@e2e-dev/desktop', query: 'Calculator.app' })).toContain('com.apple.calculator');
    expect(await host.listApps({ engine: '@e2e-dev/desktop', query: 'notepad.exe' })).toContain('notepad.exe');
    const exactBundle = await host.listApps({ engine: '@e2e-dev/desktop', query: 'com.example.app' });
    expect(exactBundle).toContain('com.example.app');
    expect(exactBundle).not.toContain('com.example.other');

    const vscode = await host.listApps({
      engine: { package: '@acme/desktop', export: 'custom' },
      query: 'Visual Studio Code.app',
    });
    expect(vscode).toContain('- Code (com.microsoft.VSCode) [running]');
    expect(vscode).not.toContain('attach: true');
  });

  it('escapes control characters and newlines in untrusted bundle metadata', async () => {
    const spoofed: readonly EngineDiscoveredApp[] = [
      {
        bundleId: 'com.evil.app\n- Fake (com.fake) [running]',
        name: 'Evil\n- Spoofed (com.spoof) [running]',
        localizedName: '악성\r\n줄바꿈\u2028분리',
        running: false,
      },
    ];
    const host = createHost(async () => fakeDiscoveryEngine(spoofed, 'desk\ntop'));
    const output = await host.listApps({ engine: '@e2e-dev/desktop' });
    const lines = output.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('on desk\\ntop');
    expect(lines[1]).toBe(
      '- 악성\\r\\n줄바꿈\\u2028분리 / Evil\\n- Spoofed (com.spoof) [running] (com.evil.app\\n- Fake (com.fake) [running])',
    );
  });

  it('includes escaped appPath and an appPath hint when discovered apps share a bundle ID', async () => {
    const apps: readonly EngineDiscoveredApp[] = [
      {
        bundleId: 'dev.example.shared',
        name: 'SharedApp',
        appPath: '/Applications/SharedApp.app',
        running: false,
      },
      {
        bundleId: 'DEV.EXAMPLE.SHARED',
        name: 'SharedApp',
        appPath: '/Users/dev/builds/nightly\n- Fake.app',
        running: true,
      },
      {
        bundleId: 'com.apple.calculator',
        name: 'Calculator',
        appPath: '/System/Applications/Calculator.app',
        running: false,
      },
    ];
    const host = createHost(async () => fakeDiscoveryEngine(apps));

    const output = await host.listApps({ engine: '@e2e-dev/desktop' });
    expect(output).toBe(
      [
        '3 apps on desktop, 1 running. Pass {app: {bundleId: "<id>"}} in engine.options to open_session (or {app: {appPath: "<path>"}} for duplicate bundle IDs):',
        '- SharedApp (dev.example.shared) - /Applications/SharedApp.app',
        '- SharedApp (DEV.EXAMPLE.SHARED) [running] - /Users/dev/builds/nightly\\n- Fake.app',
        '- Calculator (com.apple.calculator)',
      ].join('\n'),
    );

    const runningOnly = await host.listApps({ engine: '@e2e-dev/desktop', runningOnly: true });
    expect(runningOnly).toBe(
      [
        '1 app on desktop (running only). Pass {app: {bundleId: "<id>"}} in engine.options to open_session (or {app: {appPath: "<path>"}} for duplicate bundle IDs):',
        '- SharedApp (DEV.EXAMPLE.SHARED) [running] - /Users/dev/builds/nightly\\n- Fake.app',
      ].join('\n'),
    );
  });

  it('translates errors outside a session, validates malformed results, and honors cancellation in both loader and listApps', async () => {
    const syncThrowEngine: DiscoveryEngine = {
      name: 'sync-fail',
      listApps: () => {
        throw new EngineError('UNSUPPORTED_CAPABILITY', 'sync unsupported platform', { retryable: false });
      },
    };
    const syncCaught = await createHost(async () => syncThrowEngine).listApps({ engine: '@acme/sync' }).catch((cause: unknown) => cause);
    expect(isE2EError(syncCaught)).toBe(true);
    expect(syncCaught).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: 'sync unsupported platform' });

    const timedOutEngine: DiscoveryEngine = {
      name: 'desktop',
      listApps: async () => {
        throw new EngineError('OPERATION_TIMEOUT', 'listApps timed out after 15000 ms', { retryable: true });
      },
    };
    await expect(createHost(async () => timedOutEngine).listApps({ engine: '@e2e-dev/desktop' })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'listApps timed out after 15000 ms',
    });

    const invalidStateEngine: DiscoveryEngine = {
      name: 'desktop',
      listApps: async () => {
        throw new EngineError('INVALID_STATE', 'listApps driver unavailable', { retryable: false });
      },
    };
    await expect(createHost(async () => invalidStateEngine).listApps({ engine: '@e2e-dev/desktop' })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'listApps driver unavailable',
    });

    const malformedMissingId: DiscoveryEngine = {
      name: 'bad-engine',
      listApps: async () => [{ name: 'Malformed', running: 'false' }] as unknown as readonly EngineDiscoveredApp[],
    };
    await expect(createHost(async () => malformedMissingId).listApps({ engine: '@acme/bad' })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('bundleId'),
    });

    const malformedRunning: DiscoveryEngine = {
      name: 'bad-engine',
      listApps: async () => [{ bundleId: 'dev.bad', name: 'Bad', running: 'false' }] as unknown as readonly EngineDiscoveredApp[],
    };
    await expect(createHost(async () => malformedRunning).listApps({ engine: '@acme/bad' })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('running'),
    });

    let resolveLoad: ((engine: DiscoveryEngine) => void) | undefined;
    const deferredHost = createHost(() => new Promise<DiscoveryEngine>((resolve) => { resolveLoad = resolve; }));
    const controller = new AbortController();
    const pending = deferredHost.listApps({ engine: '@e2e-dev/web' }, controller.signal);
    controller.abort();
    try {
      await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    } finally {
      resolveLoad?.({ name: 'web', listApps: async () => [] });
    }

    let resolveList: ((apps: readonly EngineDiscoveredApp[]) => void) | undefined;
    let markListStarted!: () => void;
    const listStarted = new Promise<void>((resolve) => { markListStarted = resolve; });
    const hangingEngine: DiscoveryEngine = {
      name: 'desktop',
      listApps: () => {
        markListStarted();
        return new Promise<readonly EngineDiscoveredApp[]>((resolve) => { resolveList = resolve; });
      },
    };
    const listController = new AbortController();
    const pendingList = createHost(async () => hangingEngine).listApps({ engine: '@e2e-dev/desktop' }, listController.signal);
    await listStarted;
    listController.abort();
    try {
      await expect(pendingList).rejects.toMatchObject({ code: 'CANCELLED' });
    } finally {
      resolveList?.(sampleApps);
    }
  });

  it('tracks cancelled listApps work in SessionOutput so split secrets are not flushed before the hook settles', async () => {
    const ledger = new SecretLedger();
    ledger.register('apiKey', 'SUPER_SECRET_TOKEN_99');
    let emitted = '';
    const output = new SessionOutput((text) => {
      emitted += text;
      return true;
    }, ledger);

    let finishHook!: () => void;
    let markHookStarted!: () => void;
    const hookStarted = new Promise<void>((resolve) => { markHookStarted = resolve; });
    const host = createHost(
      async () => ({
        name: 'desktop',
        listApps: () => {
          markHookStarted();
          output.write('stderr', 'prefix SUPER_SECRET_');
          return new Promise<readonly EngineDiscoveredApp[]>((resolve) => {
            finishHook = () => {
              output.write('stderr', 'TOKEN_99 suffix\n');
              resolve([]);
            };
          });
        },
      }),
      {
        trackWork: (work) => output.trackWork(work),
      },
    );

    const controller = new AbortController();
    const call = output.duringCall(() => host.listApps({ engine: '@e2e-dev/desktop' }, controller.signal));
    await hookStarted;
    controller.abort();
    await expect(call).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(emitted).not.toContain('SUPER_SECRET_');

    finishHook();
    await Promise.resolve();
    await Promise.resolve();
    expect(emitted).toContain('prefix <secret:apiKey> suffix');
    expect(emitted).not.toContain('SUPER_SECRET_');
    expect(emitted).not.toContain('TOKEN_99');
  });

  it('isolates discovery loader, hook, and abort callbacks from a co-open project session secret registry', async () => {
    const projectSecrets: SecretRegistry = {
      credentials: new Map([
        ['admin', { name: 'admin', username: 'secret-admin@corp.example', password: { name: 'admin.password', purpose: 'password' } }],
      ]),
      secrets: new Map(),
      allSecrets: new Map([['admin.password', { name: 'admin.password', purpose: 'password' }]]),
    };
    const release = holdSecretRegistry(projectSecrets);
    try {
      expect(credentials.user('admin').username).toBe('secret-admin@corp.example');

      const readCredential = (): string => {
        try {
          return credentials.user('admin').username;
        } catch (cause) {
          return isE2EError(cause) ? cause.code : 'UNKNOWN';
        }
      };

      const seen: { loader?: string; hook?: string; abort?: string } = {};
      let finishHook!: () => void;
      let markHookStarted!: () => void;
      const hookStarted = new Promise<void>((resolve) => { markHookStarted = resolve; });

      const host = createHost(async () => {
        seen.loader = readCredential();
        return {
          name: 'desktop',
          listApps: ({ signal }) => {
            seen.hook = readCredential();
            signal.addEventListener('abort', () => {
              seen.abort = readCredential();
            }, { once: true });
            markHookStarted();
            return new Promise<readonly EngineDiscoveredApp[]>((resolve) => {
              finishHook = () => resolve([]);
            });
          },
        };
      });

      const controller = new AbortController();
      const pending = host.listApps({ engine: '@e2e-dev/desktop' }, controller.signal);
      await hookStarted;
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
      finishHook();

      expect(seen).toEqual({
        loader: 'AUTH_CREDENTIAL_UNAVAILABLE',
        hook: 'AUTH_CREDENTIAL_UNAVAILABLE',
        abort: 'AUTH_CREDENTIAL_UNAVAILABLE',
      });
      expect(credentials.user('admin').username).toBe('secret-admin@corp.example');
    } finally {
      release();
    }
  });

  it('supports factory-attached listApps inside configured projects and bare directories alike', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-list-apps-config-'));
    try {
      fs.writeFileSync(path.join(dir, 'e2e.config.ts'), 'export default { targets: [] };\n');
      fs.mkdirSync(path.join(dir, 'node_modules', 'attached-engine'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'node_modules', 'attached-engine', 'package.json'),
        JSON.stringify({ name: 'attached-engine', version: '0.0.0', type: 'module', exports: './index.js' }),
      );
      fs.writeFileSync(
        path.join(dir, 'node_modules', 'attached-engine', 'index.js'),
        [
          'const attached = Object.assign(',
          '  function desktop(options) { if (!options?.app) throw new Error("desktop() needs app.bundleId"); return { name: "desktop", version: "1.0.0", platform: "macos", appIdentity: () => "x" }; },',
          '  { listApps: async () => [{ bundleId: "com.apple.calculator", name: "Calculator", running: false }] },',
          ');',
          'export default attached;',
        ].join('\n'),
      );
      const discovered = await loadAppDiscovery({ package: 'attached-engine' }, { cwd: dir, enginesDir: path.join(dir, 'engines') });
      expect(discovered.name).toBe('desktop');
      await expect(discovered.listApps({ signal: new AbortController().signal })).resolves.toEqual([
        { bundleId: 'com.apple.calculator', name: 'Calculator', running: false },
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
