import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EngineCall } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { applyEmulation, applyMedia, checkMediaChange, firefoxPreferences } from '../../src/emulation.ts';
import { firefoxArgs } from '../../src/launch/flags.ts';
import { mediaLabel } from '../../src/media.ts';
import { resolveOptions } from '../../src/options.ts';
import { PageSetup } from '../../src/page-setup.ts';
import type { BidiConnection } from '../../src/protocol/connection.ts';

/** A connection that records what it was sent. */
function recorder() {
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const connection = {
    send: (method: string, params: Record<string, unknown>) => {
      sent.push({ method, params });
      return Promise.resolve({});
    },
  } as unknown as BidiConnection;
  return { sent, connection };
}

const call: EngineCall = { origin: 'test', timeoutMs: 1_000, signal: new AbortController().signal };

describe('emulation', () => {
  it('sets only the configured overrides on the user context', async () => {
    const { sent, connection } = recorder();
    await applyEmulation(connection, 'uc', resolveOptions({ locale: 'de-DE', userAgent: 'agent/1' }));
    expect(sent).toEqual([
      { method: 'emulation.setLocaleOverride', params: { locale: 'de-DE', userContexts: ['uc'] } },
      { method: 'emulation.setUserAgentOverride', params: { userAgent: 'agent/1', userContexts: ['uc'] } },
    ]);
  });

  it('sends no-preference as no color-scheme override, and reduced motion on Chromium only', async () => {
    const { sent, connection } = recorder();
    await applyMedia(connection, 'uc', { colorScheme: 'no-preference', reducedMotion: 'reduce' }, 'chromium');
    await applyMedia(connection, 'uc', { colorScheme: 'dark', reducedMotion: 'reduce' }, 'firefox');
    expect(sent.map(({ params }) => params['features'])).toEqual([
      { 'prefers-color-scheme': null, 'prefers-reduced-motion': 'reduce' },
      { 'prefers-color-scheme': 'dark' },
    ]);
  });

  it('refuses a reduced-motion change on Firefox, other than the one it launched with', () => {
    expect(() => checkMediaChange({ reducedMotion: 'reduce' }, resolveOptions({ browser: 'firefox' }))).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
    expect(() => checkMediaChange({ reducedMotion: 'reduce' }, resolveOptions({ browser: 'firefox', reducedMotion: 'reduce' }))).not.toThrow();
    expect(() => checkMediaChange({ colorScheme: 'dark' }, resolveOptions({ browser: 'firefox' }))).not.toThrow();
    expect(() => checkMediaChange({ reducedMotion: 'reduce' }, resolveOptions({}))).not.toThrow();
  });

  it('applies viewport and scale on the user context, replays media and viewport across replacements, and skips setViewport for null', async () => {
    const { sent, connection } = recorder();
    const setup = new PageSetup(resolveOptions({ viewport: { width: 560, height: 400 }, colorScheme: 'dark', deviceScaleFactor: 3 }), { connection: () => connection, userContext: () => 'uc1' });
    await setup.install(connection, 'uc1');
    await setup.emulateMedia({ reducedMotion: 'reduce' }, call);
    await setup.install(connection, 'uc2', { width: 800, height: 600 });
    await setup.sizeUserContext('uc2', { width: 640, height: 480 });
    await setup.sizeUserContext('uc2', null);
    expect(sent).toEqual([
      { method: 'browsingContext.setViewport', params: { userContexts: ['uc1'], viewport: { width: 560, height: 400 }, devicePixelRatio: 3 } },
      { method: 'emulation.setMediaFeaturesOverride', params: { features: { 'prefers-color-scheme': 'dark', 'prefers-reduced-motion': null }, userContexts: ['uc1'] } },
      { method: 'emulation.setMediaFeaturesOverride', params: { features: { 'prefers-color-scheme': 'dark', 'prefers-reduced-motion': 'reduce' }, userContexts: ['uc1'] } },
      { method: 'browsingContext.setViewport', params: { userContexts: ['uc2'], viewport: { width: 800, height: 600 }, devicePixelRatio: 3 } },
      { method: 'emulation.setMediaFeaturesOverride', params: { features: { 'prefers-color-scheme': 'dark', 'prefers-reduced-motion': 'reduce' }, userContexts: ['uc2'] } },
      { method: 'browsingContext.setViewport', params: { userContexts: ['uc2'], viewport: { width: 640, height: 480 }, devicePixelRatio: 3 } },
    ]);

    const nullViewport = recorder();
    const unsized = new PageSetup(resolveOptions({ viewport: null }), { connection: () => nullViewport.connection, userContext: () => 'uc3' });
    await unsized.install(nullViewport.connection, 'uc3');
    expect(nullViewport.sent).toEqual([]);
  });

  it('serializes concurrent emulateMedia calls so neither feature is lost on replay', async () => {
    const sent: Record<string, unknown>[] = [];
    let releaseFirst!: () => void;
    const connection = {
      send: (_method: string, params: Record<string, unknown>) => {
        sent.push(params);
        if (sent.length === 1) return new Promise<Record<string, unknown>>((resolve) => { releaseFirst = () => resolve({}); });
        return Promise.resolve({});
      },
    } as unknown as BidiConnection;
    const setup = new PageSetup(resolveOptions({}), { connection: () => connection, userContext: () => 'uc1' });
    const both = Promise.all([
      setup.emulateMedia({ colorScheme: 'dark' }, call),
      setup.emulateMedia({ reducedMotion: 'reduce' }, call),
    ]);
    await Promise.resolve();
    releaseFirst();
    await both;
    await setup.install(connection, 'uc2');
    expect(sent.at(-1)).toEqual({ features: { 'prefers-color-scheme': 'dark', 'prefers-reduced-motion': 'reduce' }, userContexts: ['uc2'] });
  });

  it('launches Firefox with the reduced-motion preference', () => {
    expect(firefoxPreferences(resolveOptions({ reducedMotion: 'reduce' }))).toEqual({ 'ui.prefersReducedMotion': 1 });
    expect(firefoxPreferences(resolveOptions({}))).toEqual({});
    const profile = mkdtempSync(path.join(tmpdir(), 'bidi-prefs-'));
    try {
      firefoxArgs(profile, false, [], { 'ui.prefersReducedMotion': 1 });
      expect(readFileSync(path.join(profile, 'user.js'), 'utf8')).toContain('user_pref("ui.prefersReducedMotion", 1);');
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });

  it('labels an emulateMedia step by the features it sets', () => {
    expect(mediaLabel({ colorScheme: 'dark', reducedMotion: 'bogus' })).toBe('colorScheme: dark');
    expect(mediaLabel(null)).toBe('');
  });
});
