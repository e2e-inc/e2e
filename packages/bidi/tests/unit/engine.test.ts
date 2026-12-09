import { describe, expect, it } from 'vitest';
import { bidi } from '../../src/engine.ts';

describe('bidi()', () => {
  it('opens a file app: its browser runs on the runner, which reads the file', () => {
    const engine = bidi();
    expect(engine.fileApps).toBe(true);
    expect(() => engine.validateApp?.({ url: 'file:///srv/site/index.html' }, { targetName: 'web', fileApp: true })).not.toThrow();
  });
});

describe('bidi() file apps with permissions', () => {
  it('refuses permissions for a file app, which has no origin to set them for', () => {
    const engine = bidi();
    expect(() => engine.validateApp?.({ url: 'file:///srv/site/index.html', permissions: { geolocation: 'grant' } }, { targetName: 'web', fileApp: true })).toThrow(/app\.permissions/);
    expect(() => engine.validateApp?.({ url: 'http://localhost:3000', permissions: { geolocation: 'grant' } }, { targetName: 'web' })).not.toThrow();
  });

  it("refuses app.permissions: 'all' for a file app, which reaches the engine as allPermissions", () => {
    const engine = bidi();
    expect(() => engine.validateApp?.({ url: 'file:///srv/site/index.html', allPermissions: true }, { targetName: 'web', fileApp: true })).toThrow(/app\.permissions/);
    expect(() => engine.validateApp?.({ url: 'http://localhost:3000', allPermissions: true }, { targetName: 'web' })).not.toThrow();
  });
});

describe('bidi() file apps on a browser elsewhere', () => {
  it('refuses a file app on a browser it attaches to with connect', () => {
    const engine = bidi({ connect: { cdpEndpoint: () => Promise.resolve('ws://127.0.0.1:9222/devtools/browser/x') } });
    expect(() => engine.validateApp?.({ url: 'file:///srv/site/index.html' }, { targetName: 'web', fileApp: true })).toThrow(/bidi\(\{ connect \}\)/);
  });

  it('still opens an http app on a browser it attaches to', () => {
    const engine = bidi({ connect: { cdpEndpoint: () => Promise.resolve('ws://127.0.0.1:9222/devtools/browser/x') } });
    expect(() => engine.validateApp?.({ url: 'http://localhost:3000' }, { targetName: 'web' })).not.toThrow();
  });
});
