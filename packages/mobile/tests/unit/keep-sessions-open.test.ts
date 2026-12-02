/** `keepSessionsOpen`: which sessions a run leaves open at its end, and what still closes them. */

import { describe, expect, it } from 'vitest';
import { AppError } from 'agent-device';
import type { OperationContext } from '@e2e-dev/core/engine';
import { boot, harness, PROJECT_ROOT, type Harness, type HarnessOptions } from '../helpers/harness.ts';
import { ignoreTrace, noSecrets } from '../helpers/secrets.ts';

const TARGET = 'ios';
const runInfo = { runId: 'run-1', targetName: TARGET, projectRoot: PROJECT_ROOT, slots: 1, env: {}, signal: new AbortController().signal, headed: false, log: () => undefined };
const hostInfo = { ...runInfo, hostId: 'abc123' };

const closes = (h: Harness): string[] => h.fake.methods().filter((method) => method === 'sessions.close');

function cleanup() {
  return { signal: new AbortController().signal, timeoutMs: 5_000 };
}

function operation(): OperationContext {
  return { signal: new AbortController().signal, timeoutMs: 30_000, runId: 'run-1', attemptId: 'a1', origin: 'agent' };
}

/** An engine over one booted simulator the pool discovers. */
function discovering(options: HarnessOptions): Harness {
  const h = harness({ device: undefined, ...options });
  h.fake.respond('devices.list', () => [{ platform: 'ios', id: 'B', name: 'B', booted: true }]);
  return h;
}

/** One worker of an `e2e run`: `init`, an attempt, and the pinned app opened. */
async function openAttempt(h: Harness): Promise<void> {
  await boot(h, TARGET);
  await h.engine.startAttempt!({ attemptId: 'a1', artifactsDir: '', signal: new AbortController().signal, resolveSecret: noSecrets, ...ignoreTrace });
  await h.engine.session!.restart!(operation());
}

/** `finish`, with the lines it logged. */
async function finish(h: Harness, info: typeof runInfo & { hostId?: string }): Promise<string[]> {
  const logged: string[] = [];
  await h.engine.finish!({ ...info, timeoutMs: 5_000, log: (line: string) => logged.push(line) });
  return logged;
}

describe('keepSessionsOpen', () => {
  it.each([
    { keepSessionsOpen: true, closed: 0 },
    { keepSessionsOpen: false, closed: 1 },
    { keepSessionsOpen: undefined, closed: 1 },
  ])('dispose closes the session $closed time(s) with keepSessionsOpen: $keepSessionsOpen', async ({ keepSessionsOpen, closed }) => {
    const h = harness({ keepSessionsOpen });
    await openAttempt(h);
    await h.engine.endAttempt!(cleanup());
    await h.engine.dispose!(cleanup());
    expect(closes(h)).toHaveLength(closed);
    // The app is left as the last test left it: nothing closes or relaunches it on the way out.
    expect(h.fake.methods()).not.toContain('apps.close');
  });

  it.each(['true', 1, null])('rejects a keepSessionsOpen of %j with INVALID_CONFIG', (value) => {
    expect(() => harness({ keepSessionsOpen: value as unknown as boolean })).toThrow(expect.objectContaining({
      code: 'INVALID_CONFIG',
      message: expect.stringContaining('`keepSessionsOpen` must be true or false'),
    }));
  });

  it.each([
    { secondStop: 'succeeds', closed: 0 },
    { secondStop: 'fails', closed: 1 },
  ])('stops a screen recording the attempt could not stop, and closes the session $closed time(s) when that stop $secondStop', async ({ secondStop, closed }) => {
    const h = harness({ keepSessionsOpen: true });
    let stops = 0;
    h.fake.respond('recording.record', (args) => {
      if ((args as { action: string }).action === 'start') return { recording: 'started' };
      stops++;
      // endAttempt's stop fails, so the recording is still marked at dispose.
      if (stops === 1 || secondStop === 'fails') throw new AppError('COMMAND_FAILED', 'stop refused');
      return { recording: 'stopped', artifacts: [] };
    });
    await openAttempt(h);
    await h.engine.artifacts!.startVideo!(operation());
    await h.engine.endAttempt!(cleanup());
    await h.engine.dispose!(cleanup());
    expect(stops).toBe(2);
    expect(h.fake.lastArgs('recording.record')).toEqual({ platform: 'ios', action: 'stop' });
    // A recording nothing stopped would run on after the run, so the close that ends it wins over keeping the session.
    expect(closes(h)).toHaveLength(closed);
  });

  it('finish keeps a run\'s sessions open, logs how to release them, and forgets them', async () => {
    const h = discovering({ keepSessionsOpen: true });
    await h.prepare(runInfo);
    expect(await finish(h, runInfo)).toEqual([expect.stringMatching(/^keepSessionsOpen: agent-device session "e2e-ios-0" stays open.*agent-device close --session <name>/)]);
    expect(closes(h)).toHaveLength(0);
    expect(await finish(h, runInfo)).toEqual([]);
  });

  it('binds each kept session to the device it still holds, whatever order the inventory lists them in', async () => {
    const device = (id: string, session?: string) => ({ platform: 'ios', id, name: id, booted: true, ...(session === undefined ? {} : { claimedBy: { session } }) });
    const bound = async (inventory: readonly object[], slots: number): Promise<unknown> => {
      const h = harness({ device: undefined, keepSessionsOpen: true });
      h.fake.respond('devices.list', () => inventory);
      const result = await h.prepare({ ...runInfo, slots });
      return JSON.parse(Object.values((result as { env: Record<string, string> }).env)[0]!);
    };
    // The last run kept slot 0 on A and slot 1 on B; this inventory lists B first.
    const kept = [device('B', 'e2e-ios-1'), device('C'), device('A', 'e2e-ios-0')];
    expect(await bound(kept, 3)).toEqual([{ deviceId: 'A' }, { deviceId: 'B' }, { deviceId: 'C' }]);
    // A slot with no device left drops out, and the kept session behind it moves down under its own name.
    expect(await bound([device('B', 'e2e-ios-1')], 2)).toEqual([{ deviceId: 'B', session: 'e2e-ios-1' }]);
    // With nothing kept, slots take the free devices in inventory order, as before.
    expect(await bound([device('B'), device('A')], 2)).toEqual([{ deviceId: 'B' }, { deviceId: 'A' }]);
  });

  it('keeps a launch() host\'s session only under a `session` name a later host shares', async () => {
    // An unnamed host's session carries its random id: kept, its device would stay held with nothing to resume it.
    const unnamed = discovering({ keepSessionsOpen: true });
    await unnamed.prepare(hostInfo);
    await unnamed.engine.init!({ ...hostInfo, app: unnamed.app, workerSlot: 0 });
    await unnamed.engine.dispose!(cleanup());
    expect(closes(unnamed)).toHaveLength(1);
    expect(await finish(unnamed, hostInfo)).toEqual([expect.stringMatching(/^keepSessionsOpen: agent-device session "e2e-ios-abc123-0" is closed.*set `session` to keep it/)]);
    expect(closes(unnamed)).toHaveLength(2);

    const refusing = discovering({ keepSessionsOpen: true });
    refusing.fake.respond('sessions.close', () => { throw new AppError('COMMAND_FAILED', 'daemon refused'); });
    await refusing.prepare(hostInfo);
    await expect(finish(refusing, hostInfo)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    const named = discovering({ keepSessionsOpen: true, session: 'checkout' });
    await named.prepare(hostInfo);
    await named.engine.init!({ ...hostInfo, app: named.app, workerSlot: 0 });
    await named.engine.dispose!(cleanup());
    expect(await finish(named, hostInfo)).toEqual([expect.stringContaining('session "checkout-0" stays open')]);
    expect(closes(named)).toHaveLength(0);
  });

  it('closes a device provider\'s sessions before the lease goes back', async () => {
    const released: string[] = [];
    const h = harness({
      keepSessionsOpen: true,
      device: {
        name: 'toy-cloud',
        acquire: async (request: { slot: number }) => ({ id: `lease-${request.slot}`, daemon: { baseUrl: 'https://0.example' }, deviceId: 'A' }),
        release: async (lease: { id: string }) => { released.push(lease.id); },
      },
    });
    await h.prepare(runInfo);
    await boot(h, TARGET);
    await h.engine.dispose!(cleanup());
    // A provider's `release()` need not end the session, so the engine does not leave one behind on a returned device.
    expect(closes(h)).toHaveLength(1);
    expect(await finish(h, runInfo)).toEqual(['toy-cloud: released 1 device(s)']);
    expect(closes(h)).toHaveLength(2);
    expect(released).toEqual(['lease-0']);
  });
});
