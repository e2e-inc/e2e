/** The media features a new browser context takes, per browser. */

import { describe, expect, it } from 'vitest';
import { contextMedia } from '../../src/media.ts';

describe('contextMedia', () => {
  it('keeps forcedColors off a Firefox context, which emulateMedia could not turn off', () => {
    expect(contextMedia('firefox', { forcedColors: 'active', colorScheme: 'dark' })).toEqual({ colorScheme: 'dark' });
  });

  it('passes every feature to a Chromium or WebKit context', () => {
    const media = { forcedColors: 'active', colorScheme: 'dark', reducedMotion: 'reduce' } as const;
    expect(contextMedia('chromium', media)).toEqual(media);
    expect(contextMedia('webkit', media)).toEqual(media);
  });

  it('leaves a Firefox context unchanged when forcedColors is not set', () => {
    expect(contextMedia('firefox', { colorScheme: 'light' })).toEqual({ colorScheme: 'light' });
  });
});
