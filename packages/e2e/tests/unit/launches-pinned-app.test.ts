/**
 * Unified initial app startup (`openInitialApp`): calls `openApp` whenever the
 * engine implements it, treats `APP_URL_REQUIRED` without `app.url` as nothing
 * to open yet, and falls back to `navigate` when `app.url` is set without `openApp`.
 */

import { describe, expect, it, vi } from 'vitest';
import { launch } from '@e2e-dev/core';
import { ConfigurationError, defineEngine, type EngineSessionHandle } from '@e2e-dev/core/engine';
import { openInitialApp } from '@e2e-dev/core/lib/run/app';

function engineOf(handle: Partial<EngineSessionHandle>) {
  return defineEngine({
    name: 'probe',
    version: '1.0.0',
    platform: 'kiosk',
    start: async () => ({
      open: async () => ({
        observe: async () => ({ revision: '1', root: { ref: { id: 'root', revision: '1' }, role: 'root' }, viewport: { width: 800, height: 600 } }),
        locate: async () => [],
        perform: async () => undefined,
        actions: { kinds: ['tap'] as const },
        artifacts: { screenshot: async () => new Blob([new Uint8Array()], { type: 'image/png' }) },
        dispose: async () => undefined,
        ...handle,
      }),
      dispose: async () => undefined,
    }),
  });
}

describe('openInitialApp', () => {
  it('calls openApp for an engine with openApp and app.url (even when navigate also exists)', async () => {
    const openApp = vi.fn(async () => undefined);
    const navigate = vi.fn(async () => undefined);
    await using context = await launch(engineOf({ openApp, navigate }), { app: { url: 'https://app.example.com' } });
    expect(await openInitialApp(context.app)).toBe(true);
    expect(openApp).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('treats APP_URL_REQUIRED without app.url as nothing to open yet', async () => {
    const openApp = vi.fn(async () => {
      throw new ConfigurationError('APP_URL_REQUIRED', 'no app.url configured');
    });
    await using context = await launch(engineOf({ openApp, navigate: async () => undefined }));
    expect(await openInitialApp(context.app)).toBe(false);
    expect(openApp).toHaveBeenCalledTimes(1);
  });

  it('launches a pinned app when openApp succeeds without app.url', async () => {
    const openApp = vi.fn(async () => undefined);
    await using context = await launch(engineOf({ openApp, navigate: async () => undefined }), { app: { bundleId: 'com.example.app' } });
    expect(await openInitialApp(context.app)).toBe(true);
    expect(openApp).toHaveBeenCalledTimes(1);
  });

  it('returns false when neither openApp nor app.url is present', async () => {
    await using context = await launch(engineOf({ navigate: async () => undefined }));
    expect(await openInitialApp(context.app)).toBe(false);
  });
});
