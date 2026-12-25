import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandExecOptions, CommandTextResult, StateCommandRunner } from '../../src/state/runner.ts';
import { deferred } from '../helpers/engine.ts';
import { cleanup, contextOn, harness, openHandle, type Harness } from '../helpers/harness.ts';

afterEach(() => vi.unstubAllEnvs());

const UDID = '7E9D3F27-8CAD-45BC-B919-D323C4374E17';
const CLEAR = ['location', UDID, 'clear'];
const OFF = [expect.objectContaining({ setting: 'location', state: 'off' })];

function scripted(result: Partial<CommandTextResult> = {}, hostPlatform: NodeJS.Platform = 'darwin') {
  const calls: string[][] = [];
  const signals: AbortSignal[] = [];
  const unused = () => Promise.reject(new Error('unexpected command'));
  const runner: StateCommandRunner = {
    hostPlatform,
    execText: async (file, args, options: CommandExecOptions) => {
      calls.push([file, ...args]);
      signals.push(options.signal);
      return { exitCode: 0, stdout: '', stderr: '', ...result };
    },
    execBuffer: unused,
    execWithStdin: unused,
    backupSqlite: unused,
  };
  return { runner, calls, signals };
}

interface Listed {
  readonly platform?: 'ios' | 'android';
  readonly kind?: string;
  readonly set?: string | null;
  readonly binding?: Record<string, unknown>;
}

async function opened(runner: StateCommandRunner, { platform = 'ios', kind = 'simulator', set, binding = {} }: Listed = {}): Promise<Harness> {
  const h = harness({ platform, bundleId: 'com.example.app' }, true, runner);
  h.fake.respond('sessions.list', () => [
    { name: 'other', device: { platform, id: 'OTHER', kind: 'simulator' } },
    { name: 'mine', device: { platform, id: UDID, kind, ios: { udid: UDID, simulatorSetPath: set } } },
  ]);
  await openHandle(h, { resource: { binding, session: 'mine', runId: 'run-1', targetName: platform } });
  return h;
}

const settings = (h: Harness): unknown[] => h.fake.calls.filter((call) => call.method === 'settings.update').map((call) => call.args);

describe('context.clearLocation', () => {
  it.each([
    { name: 'a booted simulator', binding: {} },
    { name: 'an attached session', binding: { deviceId: UDID, session: 'mine', attached: true } },
  ])('stops the simulated location of $name and leaves the permission alone', async ({ binding }) => {
    const { runner, calls } = scripted();
    const h = await opened(runner, { binding });
    await contextOn(h.handle).clearLocation();
    expect(calls).toEqual([['xcrun', 'simctl', ...CLEAR]]);
    expect(settings(h)).toEqual([]);
  });

  it("finds its session by address when another session has that name", async () => {
    const { runner, calls } = scripted();
    const h = await opened(runner);
    h.fake.respond('sessions.list', () => [
      { name: 'mine', address: 'cwd:mine', device: { platform: 'ios', id: 'OTHER', kind: 'simulator' } },
      { name: 'someone-else', address: 'mine', device: { platform: 'ios', id: UDID, kind: 'simulator' } },
    ]);
    await contextOn(h.handle).clearLocation();
    expect(calls).toEqual([['xcrun', 'simctl', ...CLEAR]]);
  });

  it.each([
    { set: '/tmp/devices', flags: ['--set', '/tmp/devices'] },
    { set: null, flags: [] },
    { set: '', flags: [] },
  ])("uses the device set agent-device lists for the session ($set), not the run's own", async ({ set, flags }) => {
    vi.stubEnv('AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET', '/tmp/not-this-one');
    const { runner, calls } = scripted();
    const h = await opened(runner, { set });
    await contextOn(h.handle).clearLocation();
    expect(calls).toEqual([['xcrun', 'simctl', ...flags, ...CLEAR]]);
  });

  it.each([
    { name: 'cannot be listed', list: () => { throw new Error('no session list'); } },
    { name: 'is not listed', list: () => [] },
  ])('leaves a session that $name to agent-device', async ({ list }) => {
    const { runner, calls } = scripted();
    const h = await opened(runner);
    h.fake.respond('sessions.list', list);
    await contextOn(h.handle).clearLocation();
    expect(calls).toEqual([]);
    expect(settings(h)).toEqual(OFF);
  });

  it('opens no session after the app is closed', async () => {
    const { runner, calls } = scripted();
    const h = await opened(runner);
    await h.surface.closeApp(new AbortController().signal);
    h.fake.respond('sessions.list', () => []);
    const before = h.fake.calls.length;
    await contextOn(h.handle).clearLocation();
    expect(calls).toEqual([]);
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['sessions.list', 'settings.update']);
  });

  it('fails with what simctl printed', async () => {
    const { runner } = scripted({ exitCode: 149, stderr: 'Unable to lookup in current state: Shutdown\n' });
    const h = await opened(runner);
    await expect(contextOn(h.handle).clearLocation()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: `context.clearLocation could not stop the simulated location on simulator ${UDID}: Unable to lookup in current state: Shutdown`,
    });
  });

  it('is cancelled with its call, and stops simctl', async () => {
    const { runner, signals } = scripted();
    const started = deferred();
    const h = await opened({
      ...runner,
      execText: (_file, _args, options) => {
        signals.push(options.signal);
        started.resolve();
        return new Promise(() => undefined);
      },
    });
    const abort = new AbortController();
    const pending = h.surface.clearLocation(abort.signal);
    await started.promise;
    abort.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  });

  it('keeps a cancelled simctl in flight: the next attempt waits for the runner to settle', async () => {
    const { runner } = scripted();
    const started = deferred();
    const exited = deferred();
    const h = await opened({
      ...runner,
      execText: async () => {
        started.resolve();
        await exited.promise;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    const abort = new AbortController();
    const pending = h.surface.clearLocation(abort.signal);
    await started.promise;
    abort.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    await h.handle.dispose(cleanup());
    let reopened = false;
    const next = h.open().then(() => { reopened = true; });
    // oxlint-disable-next-line e2e/no-test-sleep -- negative wait: the next attempt must not open before the runner settles
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reopened).toBe(false);
    exited.resolve();
    await next;
    expect(reopened).toBe(true);
  });

  it('is in flight while it looks up the session, so the worker waits for the clear', async () => {
    const { runner, calls } = scripted();
    const h = await opened(runner);
    const started = deferred();
    const listed = deferred();
    h.fake.respond('sessions.list', async () => {
      started.resolve();
      await listed.promise;
      return [{ name: 'mine', device: { platform: 'ios', id: UDID, kind: 'simulator' } }];
    });
    const pending = h.surface.clearLocation(new AbortController().signal);
    await started.promise;
    let clearedAtSettle: number | undefined;
    h.surface.whenSettled(() => { clearedAtSettle = calls.length; });
    listed.resolve();
    await pending;
    await vi.waitFor(() => expect(clearedAtSettle).toBe(1));
  });

  it.each([
    { name: 'the session', list: [{ name: 'mine', device: { platform: 'ios', id: UDID, kind: 'simulator' } }] },
    { name: 'no session', list: [] },
  ])('sends nothing when its lookup returns $name after the worker was disposed', async ({ list }) => {
    const { runner, calls } = scripted();
    const h = await opened(runner);
    const started = deferred();
    const listed = deferred();
    h.fake.respond('sessions.list', async () => {
      started.resolve();
      await listed.promise;
      return list;
    });
    const pending = h.surface.clearLocation(new AbortController().signal);
    await started.promise;
    await h.worker.dispose(cleanup());
    listed.resolve();
    await expect(pending).rejects.toThrow('the handle has closed');
    expect(calls).toEqual([]);
    expect(settings(h)).toEqual([]);
  });

  it.each([
    { name: 'a physical iPhone', listed: { kind: 'device' } },
    { name: 'an Android emulator', listed: { platform: 'android', kind: 'emulator' } },
    { name: 'a host without simulators', listed: {}, host: 'linux' },
    { name: 'a remote daemon', listed: {}, daemonUrl: 'https://daemon.example.com' },
    { name: 'a leased simulator', listed: { binding: { leaseId: 'lease-1' } } },
    { name: 'a simulator on another daemon', listed: { binding: { daemon: { baseUrl: 'https://daemon.example.com' } } } },
  ] as const)('leaves $name to agent-device', async ({ listed, ...rest }) => {
    if ('daemonUrl' in rest) vi.stubEnv('AGENT_DEVICE_DAEMON_BASE_URL', rest.daemonUrl);
    const { runner, calls } = scripted({}, 'host' in rest ? rest.host : 'darwin');
    const h = await opened(runner, listed);
    await contextOn(h.handle).clearLocation();
    expect(calls).toEqual([]);
    expect(settings(h)).toEqual(OFF);
  });
});
