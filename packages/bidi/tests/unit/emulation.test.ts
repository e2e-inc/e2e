import { describe, expect, it } from 'vitest';
import { applyEmulation, applyMedia, checkMediaChange, firefoxPreferences } from '../../src/emulation.ts';
import { firefoxArgs } from '../../src/launch/flags.ts';
import { mediaLabel } from '../../src/media.ts';
import { resolveOptions } from '../../src/options.ts';
import type { BidiConnection } from '../../src/protocol/connection.ts';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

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
