import { describe, expect, it } from 'vitest';
import { applyPermissions, validatePermissions } from '../../src/permissions.ts';
import { BidiClosedError, BidiError, type BidiConnection } from '../../src/protocol/connection.ts';

/** A connection that records what it was sent, refusing the names in `refuse`. */
function recorder(refuse: readonly string[] = [], fail?: (name: string) => Error) {
  const sent: Record<string, unknown>[] = [];
  const connection = {
    send: (method: string, params: { descriptor: { name: string } }) => {
      if (method !== 'permissions.setPermission') return Promise.reject(new Error(`unexpected BiDi method: ${method}`));
      sent.push(params);
      if (fail !== undefined && refuse.includes(params.descriptor.name)) return Promise.reject(fail(params.descriptor.name));
      return refuse.includes(params.descriptor.name) ? Promise.reject(new BidiError(method, 'invalid argument', `Unknown permission type: ${params.descriptor.name}`)) : Promise.resolve({});
    },
  } as unknown as BidiConnection;
  return { sent, connection };
}

describe('app.permissions', () => {
  it('refuses a name or state the browser cannot set, per browser', () => {
    expect(() => validatePermissions('chromium', 'all')).not.toThrow();
    expect(() => validatePermissions('chromium', { 'clipboard-read': 'grant', geolocation: 'deny', camera: 'reset' })).not.toThrow();
    expect(() => validatePermissions('firefox', { 'clipboard-read': 'grant' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('app.permissions on firefox') }));
    expect(() => validatePermissions('chromium', { 'midi-sysex': 'grant' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => validatePermissions('chromium', { camera: 'allow' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('grant, deny, or reset') }));
    expect(() => validatePermissions('chromium', { accelerometer: 'deny', gyroscope: 'grant' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('sensor permissions') }));
    expect(() => validatePermissions('chromium', { accelerometer: 'deny', gyroscope: 'deny' })).not.toThrow();
    expect(() => validatePermissions('chromium', ['camera'])).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('sets each state on the app origin of the user context', async () => {
    const { sent, connection } = recorder();
    await applyPermissions(connection, 'uc', 'chromium', {
      origin: 'http://127.0.0.1:3000',
      declared: { permissions: { geolocation: 'grant', notifications: 'deny', camera: 'reset' } },
    });
    expect(sent).toEqual([
      { descriptor: { name: 'geolocation' }, state: 'granted', origin: 'http://127.0.0.1:3000', userContext: 'uc' },
      { descriptor: { name: 'notifications' }, state: 'denied', origin: 'http://127.0.0.1:3000', userContext: 'uc' },
      { descriptor: { name: 'camera' }, state: 'prompt', origin: 'http://127.0.0.1:3000', userContext: 'uc' },
    ]);
  });

  it('grants every name the browser takes for all, and sets nothing without an origin', async () => {
    const { sent, connection } = recorder();
    await applyPermissions(connection, 'uc', 'firefox', { origin: 'http://a.test', declared: { permissions: 'all' } });
    expect(sent.map((params) => (params['descriptor'] as { name: string }).name)).toEqual(['camera', 'geolocation', 'microphone', 'midi', 'notifications', 'persistent-storage', 'push', 'screen-wake-lock']);
    sent.length = 0;
    await applyPermissions(connection, 'uc', 'firefox', { declared: { permissions: 'all' } });
    expect(sent).toEqual([]);
  });

  it('names the permission the browser refused', async () => {
    const { connection } = recorder(['camera']);
    await expect(applyPermissions(connection, 'uc', 'chromium', { origin: 'http://a.test', declared: { permissions: { camera: 'grant' } } })).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringContaining('app.permissions.camera could not be set on chromium:'),
    });
  });

  it('skips unknown names for all on older browsers, and rethrows connection loss or removed-context errors', async () => {
    const { sent, connection } = recorder(['local-network-access', 'local-fonts']);
    await applyPermissions(connection, 'uc', 'chromium', { origin: 'http://a.test', declared: { permissions: 'all' } });
    expect(sent.map((params) => (params['descriptor'] as { name: string }).name)).toContain('notifications');
    const closed = recorder(['camera'], () => new BidiClosedError('eof'));
    await expect(applyPermissions(closed.connection, 'uc', 'chromium', { origin: 'http://a.test', declared: { permissions: 'all' } })).rejects.toBeInstanceOf(BidiClosedError);

    const removedFirefox = recorder(['camera'], () => new BidiError('permissions.setPermission', 'no such user context', 'gone'));
    await expect(applyPermissions(removedFirefox.connection, 'uc', 'firefox', { origin: 'http://a.test', declared: { permissions: { camera: 'grant' } } })).rejects.toMatchObject({
      name: 'BidiError',
      error: 'no such user context',
    });

    const removedChromium = recorder(['camera'], () => new BidiError('permissions.setPermission', 'invalid argument', 'Failed to find context with id uc'));
    await expect(applyPermissions(removedChromium.connection, 'uc', 'chromium', { origin: 'http://a.test', declared: { permissions: 'all' } })).rejects.toMatchObject({
      name: 'BidiError',
      error: 'invalid argument',
    });
  });
});
