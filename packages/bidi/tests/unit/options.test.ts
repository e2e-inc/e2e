import { describe, expect, it } from 'vitest';
import { chromiumArgs, defaultChromiumSandbox } from '../../src/launch/flags.ts';
import { resolveOptions, type BidiOptions } from '../../src/options.ts';

describe('resolveOptions', () => {
  it('applies the defaults', () => {
    expect(resolveOptions({})).toEqual({ browser: 'chromium', args: [], viewport: { width: 1280, height: 720 }, testIdAttribute: 'data-testid', settleMs: 100 });
  });

  it('keeps given values, and reads settle: false as no wait', () => {
    expect(resolveOptions({ browser: 'firefox', executablePath: '/opt/firefox', args: ['--lang=pl'], viewport: { width: 800, height: 600 }, settle: false, testIdAttribute: 'data-test' })).toEqual({
      browser: 'firefox',
      executablePath: '/opt/firefox',
      args: ['--lang=pl'],
      viewport: { width: 800, height: 600 },
      testIdAttribute: 'data-test',
      settleMs: 0,
    });
  });

  it('accepts undefined for every option, as read from the environment', () => {
    expect(resolveOptions({ browser: undefined, executablePath: undefined, args: undefined, viewport: undefined, testIdAttribute: undefined, settle: undefined, screencast: undefined })).toEqual(resolveOptions({}));
  });

  it('keeps the screencast size and quality given', () => {
    expect(resolveOptions({ screencast: { size: { width: 800, height: 450 }, quality: 60 } }).screencast).toEqual({ size: { width: 800, height: 450 }, quality: 60 });
    expect(resolveOptions({ screencast: { quality: 0 } }).screencast).toEqual({ quality: 0 });
    expect(resolveOptions({ screencast: {} }).screencast).toEqual({});
  });

  it.each(['browser', 'executablePath', 'args', 'testIdAttribute', 'settle'])('refuses %s: null rather than taking the default', (key) => {
    expect(() => resolveOptions({ [key]: null } as unknown as BidiOptions)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it.each(['-user-data-dir=/tmp/x', ' --user-data-dir=/tmp/x', '--USER-DATA-DIR=/tmp/x', '--profile', '-PROFILE', '-remote-debugging-port=9222', '--Remote-Debugging-Pipe', '-headless'])(
    'refuses the engine-owned argument %j in any spelling both browsers read',
    (argument) => {
      expect(() => resolveOptions({ args: [argument] })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    },
  );

  it('refuses a switch with the / prefix on Windows only, where Chromium reads one', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      for (const value of ['win32', 'linux'] as const) {
        Object.defineProperty(process, 'platform', { value, configurable: true });
        for (const argument of ['/user-data-dir=C:\\elsewhere', '/REMOTE-DEBUGGING-PORT=9222', '\u0085/headless']) {
          if (value === 'win32') expect(() => resolveOptions({ args: [argument] }), argument).toThrow(/must not set/);
          else expect(resolveOptions({ args: [argument] }).args, argument).toEqual([argument]);
        }
      }
    } finally {
      if (platform !== undefined) Object.defineProperty(process, 'platform', platform);
    }
  });

  it.each([
    [{ browser: 'webkit' }, /WebKit has no WebDriver BiDi endpoint/],
    [{ browser: 'safari' }, /'chromium' or 'firefox'/],
    [{ executablePath: ' ' }, /executablePath/],
    [{ args: ['--user-data-dir=/tmp/x'] }, /fresh profile/],
    [{ args: ['-profile'] }, /fresh profile/],
    [{ args: ['--remote-debugging-port=9222'] }, /opens the endpoint/],
    [{ args: ['--headless'] }, /--headed/],
    [{ viewport: { width: 0, height: 10 } }, /viewport/],
    [{ testIdAttribute: 'data test' }, /attribute name/],
    [{ settle: -1 }, /settle/],
    [{ unknownOption: true }, /unknownOption/],
    [{ screencast: true }, /^bidi\(\{ screencast \}\) must be a plain object: \{ size\?, quality\? \}$/],
    [{ screencast: { fps: 30 } }, /bidi\(\{ screencast \}\) has unknown key "fps"; it is \{ size\?, quality\? \}/],
    [{ screencast: { size: { width: 800, height: 450, depth: 1 } } }, /bidi\(\{ screencast: \{ size \} \}\) has unknown key "depth"; it is \{ width, height \}/],
    [{ screencast: { size: { width: 0, height: 450 } } }, /bidi\(\{ screencast: \{ size \} \}\) must be \{ width, height \} in whole pixels, each at least 1/],
    [{ screencast: { size: { width: 800.5, height: 450 } } }, /in whole pixels/],
    [{ screencast: { quality: 101 } }, /bidi\(\{ screencast: \{ quality \} \}\) must be an integer from 0 through 100/],
    [{ screencast: { quality: 50.5 } }, /an integer from 0 through 100/],
  ])('refuses %j', (options, message) => {
    expect(() => resolveOptions(options as unknown as BidiOptions)).toThrow(message);
  });
});

describe('page options', () => {
  it('takes viewport: null as the window\'s own size', () => {
    expect(resolveOptions({ viewport: null }).viewport).toBeNull();
  });

  it('keeps the emulation options given, and adds none by default', () => {
    const resolved = resolveOptions({ locale: 'de-DE', timezoneId: 'Europe/Berlin', userAgent: 'agent/1', colorScheme: 'dark', reducedMotion: 'reduce', deviceScaleFactor: 2 });
    expect(resolved).toMatchObject({ locale: 'de-DE', timezoneId: 'Europe/Berlin', userAgent: 'agent/1', colorScheme: 'dark', reducedMotion: 'reduce', deviceScaleFactor: 2 });
    expect(Object.keys(resolveOptions({}))).not.toContain('locale');
  });

  it.each([
    [{ locale: 'und' }, 'bidi({ locale }) must be a BCP 47 language tag such as "de-DE", got "und"'],
    [{ locale: '' }, 'bidi({ locale }) must be a BCP 47 language tag such as "de-DE", got ""'],
    [{ timezoneId: 'europe/berlin' }, 'bidi({ timezoneId }) must be an IANA time zone such as "Europe/Berlin", got "europe/berlin"'],
    [{ timezoneId: '+01:00' }, 'bidi({ timezoneId }) must be an IANA time zone such as "Europe/Berlin", got "+01:00"'],
    [{ userAgent: '' }, 'bidi({ userAgent }) must be a non-empty string'],
    [{ userAgent: 'a\nb' }, 'bidi({ userAgent }) must not contain a control character'],
    [{ colorScheme: 'night' }, 'bidi({ colorScheme }) must be "light", "dark", or "no-preference", got "night"'],
    [{ reducedMotion: true }, 'bidi({ reducedMotion }) must be "reduce" or "no-preference", got true'],
    [{ deviceScaleFactor: 0 }, 'bidi({ deviceScaleFactor }) must be a number above 0'],
    [{ deviceScaleFactor: 2, viewport: null }, 'bidi({ deviceScaleFactor }) needs a viewport size; viewport: null leaves the window at its own scale'],
  ])('refuses %j', (options, message) => {
    expect(() => resolveOptions(options as BidiOptions)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message }));
  });

  it('takes chromiumSandbox as a boolean, and launches Chromium without the sandbox only when it is off', () => {
    expect(resolveOptions({ chromiumSandbox: true }).chromiumSandbox).toBe(true);
    expect(() => resolveOptions({ chromiumSandbox: 'yes' } as unknown as BidiOptions)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: 'bidi({ chromiumSandbox }) must be a boolean, got "yes"' }));
    expect(chromiumArgs('/p', false, [], false)).toContain('--no-sandbox');
    expect(chromiumArgs('/p', false, [], true)).not.toContain('--no-sandbox');
    expect(defaultChromiumSandbox('linux')).toBe(false);
    expect(defaultChromiumSandbox('darwin')).toBe(true);
  });

  it('accepts a time zone alias', () => {
    expect(resolveOptions({ timezoneId: 'US/Eastern' }).timezoneId).toBe('US/Eastern');
  });
});
