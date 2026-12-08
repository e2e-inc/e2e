import { describe, expect, it } from 'vitest';
import { applyPermissions, validatePermissions } from '../../src/permissions.ts';
import type { BidiConnection } from '../../src/protocol/connection.ts';

/** A connection that records what it was sent, refusing the names in `refuse`. */
function recorder(refuse: readonly string[] = []) {
  const sent: Record<string, unknown>[] = [];
  const connection = {
    send: (_method: string, params: { descriptor: { name: string } }) => {
      sent.push(params);
      return refuse.includes(params.descriptor.name) ? Promise.reject(new Error('invalid argument')) : Promise.resolve({});
    },
  } as unknown as BidiConnection;
  return { sent, connection };
}

describe('app.permissions', () => {
  it('refuses a name the browser cannot set, per browser', () => {
    expect(() => validatePermissions('web', 'chromium', { 'clipboard-read': 'grant', geolocation: 'deny' })).not.toThrow();
    expect(() => validatePermissions('web', 'firefox', { 'clipboard-read': 'grant' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('target "web" app.permissions on firefox') }));
    expect(() => validatePermissions('web', 'chromium', { 'midi-sysex': 'grant' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('sets each state on the app origin of the user context', async () => {
    const { sent, connection } = recorder();
    await applyPermissions(connection, 'uc', 'chromium', { origin: 'http://127.0.0.1:3000', permissions: { geolocation: 'grant', notifications: 'deny', camera: 'reset' } });
    expect(sent).toEqual([
      { descriptor: { name: 'geolocation' }, state: 'granted', origin: 'http://127.0.0.1:3000', userContext: 'uc' },
      { descriptor: { name: 'notifications' }, state: 'denied', origin: 'http://127.0.0.1:3000', userContext: 'uc' },
      { descriptor: { name: 'camera' }, state: 'prompt', origin: 'http://127.0.0.1:3000', userContext: 'uc' },
    ]);
  });

  it('grants every name the browser takes for all, and sets nothing without an origin', async () => {
    const { sent, connection } = recorder();
    await applyPermissions(connection, 'uc', 'firefox', { origin: 'http://a.test', allPermissions: true });
    expect(sent.map((params) => (params['descriptor'] as { name: string }).name)).toEqual(['camera', 'geolocation', 'microphone', 'midi', 'notifications', 'persistent-storage', 'push', 'screen-wake-lock']);
    sent.length = 0;
    await applyPermissions(connection, 'uc', 'firefox', { allPermissions: true });
    expect(sent).toEqual([]);
  });

  it('names the permission the browser refused', async () => {
    const { connection } = recorder(['camera']);
    await expect(applyPermissions(connection, 'uc', 'chromium', { origin: 'http://a.test', permissions: { camera: 'grant' } })).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: 'app.permissions.camera could not be set on chromium: invalid argument' });
  });
});
