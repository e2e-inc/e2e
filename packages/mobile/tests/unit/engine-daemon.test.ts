import { AppError } from 'agent-device';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildEngine, mobileRuntime } from '../../src/engine.ts';
import { createFakeClient } from '../helpers/fake-client.ts';
import { PROJECT_ROOT } from '../helpers/harness.ts';

const common = { projectRoot: PROJECT_ROOT, headed: false, onEvent: () => undefined };

function engine(startDaemon: () => Promise<void>) {
  return buildEngine(mobileRuntime({ app: { bundleId: 'Settings' }, platform: 'ios' }, () => createFakeClient().client, startDaemon));
}

beforeEach(() => {
  vi.stubEnv('AGENT_DEVICE_SESSION', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('agent-device daemon start', () => {
  it('starts no local daemon when starting a provider-backed worker without prepared data', async () => {
    const startDaemon = vi.fn(async () => undefined);
    const provider = { name: 'toy-cloud', acquire: vi.fn(), release: vi.fn() };
    const handle = buildEngine(mobileRuntime({ app: { bundleId: 'Settings' }, platform: 'ios', device: provider }, () => createFakeClient().client, startDaemon));
    await expect(handle.start!({ ...common, signal: new AbortController().signal })).rejects.toThrow(/provider|prepare/i);
    expect(startDaemon).not.toHaveBeenCalled();
  });

  it('doctor identifies incompatible agent-device versions without printing the shared state path', async () => {
    const cause = new AppError('COMMAND_FAILED', 'The running daemon cannot serve this client.', {
      reason: 'daemon-incompatible',
      mismatch: 'newer',
      daemon: { pid: 123, version: '0.22.6' },
      client: { version: '0.22.5' },
      stateDir: '/shared/agent-device',
      hint: 'Stop it with agent-device daemon stop --state-dir /shared/agent-device, then retry.',
    });
    const handle = engine(async () => { throw cause; });
    const checks = await handle.doctor!({ ...common, signal: new AbortController().signal });
    expect(checks).toEqual([{ id: 'daemon-version', status: 'fail', message: expect.stringContaining('AGENT_DEVICE_STATE_DIR') }]);
    expect(checks[0]?.message).toMatch(/daemon .*0\.22\.6.*client .*0\.22\.5/);
    expect(checks[0]?.message).not.toContain('/shared/agent-device');
  });

  it.each([
    { version: '0.22.5', codeOrigin: 'checkout' },
    { pid: 123 },
  ])('doctor preserves a daemon error without a confirmed version conflict (%o)', async (daemon) => {
    const cause = new AppError('COMMAND_FAILED', 'The running daemon cannot serve this client.', {
      reason: 'daemon-incompatible',
      mismatch: 'no-quiesce',
      daemon,
      client: { version: '0.22.5', codeOrigin: 'installed' },
    });
    const handle = engine(async () => { throw cause; });
    await expect(handle.doctor!({ ...common, signal: new AbortController().signal })).rejects.toBe(cause);
  });

  it.each(['provision', 'doctor', 'prepare'] as const)('%s settles as cancelled when interrupted during the daemon start', async (step) => {
    const startDaemon = vi.fn(() => new Promise<void>(() => undefined));
    const handle = engine(startDaemon);
    const controller = new AbortController();
    const { signal } = controller;
    const pending = {
      provision: () => handle.provision!({ ...common, runId: 'run-1', targetName: 'ios', demand: 1, signal }),
      doctor: () => handle.doctor!({ ...common, signal }),
      prepare: () => handle.start!({ ...common, signal }),
    }[step]();
    await vi.waitFor(() => expect(startDaemon).toHaveBeenCalledOnce());
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
