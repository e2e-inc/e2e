import { describe, expect, it } from 'vitest';
import { bidi } from '../../src/engine.ts';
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
    expect(
      resolveOptions({
        browser: undefined,
        executablePath: undefined,
        args: undefined,
        viewport: undefined,
        testIdAttribute: undefined,
        settle: undefined,
        initScripts: undefined,
        locale: undefined,
        timezoneId: undefined,
        userAgent: undefined,
        colorScheme: undefined,
        reducedMotion: undefined,
        deviceScaleFactor: undefined,
        chromiumSandbox: undefined,
      }),
    ).toEqual(resolveOptions({}));
  });

  it('accepts viewport: null, page emulation options, and chromiumSandbox', () => {
    expect(resolveOptions({ viewport: null }).viewport).toBeNull();
    expect(
      resolveOptions({
        locale: 'de-DE',
        timezoneId: 'Europe/Berlin',
        userAgent: 'TestAgent/1.0',
        colorScheme: 'dark',
        reducedMotion: 'reduce',
        deviceScaleFactor: 2,
        chromiumSandbox: true,
      }),
    ).toMatchObject({
      locale: 'de-DE',
      timezoneId: 'Europe/Berlin',
      userAgent: 'TestAgent/1.0',
      colorScheme: 'dark',
      reducedMotion: 'reduce',
      deviceScaleFactor: 2,
      chromiumSandbox: true,
    });
  });

  it('defaults Chromium sandbox on outside Linux, off on Linux, and honors chromiumSandbox', () => {
    expect(defaultChromiumSandbox('darwin')).toBe(true);
    expect(defaultChromiumSandbox('win32')).toBe(true);
    expect(defaultChromiumSandbox('linux')).toBe(false);
    expect(chromiumArgs('/tmp/p', false, [], true)).not.toContain('--no-sandbox');
    expect(chromiumArgs('/tmp/p', false, [], false)).toContain('--no-sandbox');
  });

  it.each(['browser', 'executablePath', 'args', 'testIdAttribute', 'settle', 'locale', 'timezoneId', 'userAgent', 'colorScheme', 'reducedMotion', 'deviceScaleFactor', 'chromiumSandbox', 'initScripts'])(
    'refuses %s: null rather than taking the default',
    (key) => {
      expect(() => resolveOptions({ [key]: null } as unknown as BidiOptions)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    },
  );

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
    [{ browser: 'webkit' }, /'chromium' or 'firefox'/],
    [{ executablePath: ' ' }, /executablePath/],
    [{ args: ['--user-data-dir=/tmp/x'] }, /fresh profile/],
    [{ args: ['-profile'] }, /fresh profile/],
    [{ args: ['--remote-debugging-port=9222'] }, /opens the endpoint/],
    [{ args: ['--headless'] }, /--headed/],
    [{ viewport: { width: 0, height: 10 } }, /viewport/],
    [{ viewport: { width: 800, height: 600, extra: 1 } }, /viewport/],
    [{ testIdAttribute: 'data test' }, /attribute name/],
    [{ settle: -1 }, /settle/],
    [{ locale: '' }, /BCP 47/],
    [{ locale: 'und' }, /BCP 47/],
    [{ locale: 'not a tag!' }, /BCP 47/],
    [{ timezoneId: '' }, /IANA time zone/],
    [{ timezoneId: '+01:00' }, /IANA time zone/],
    [{ timezoneId: 'europe/berlin' }, /IANA time zone/],
    [{ timezoneId: 'Mars/Phobos' }, /IANA time zone/],
    [{ userAgent: '' }, /non-empty string/],
    [{ userAgent: 'bad\nagent' }, /control character/],
    [{ colorScheme: 'sepia' }, /colorScheme/],
    [{ reducedMotion: 'fast' }, /reducedMotion/],
    [{ deviceScaleFactor: 0 }, /deviceScaleFactor/],
    [{ deviceScaleFactor: Number.POSITIVE_INFINITY }, /deviceScaleFactor/],
    [{ viewport: null, deviceScaleFactor: 2 }, /needs a viewport size/],
    [{ chromiumSandbox: 'yes' }, /chromiumSandbox/],
    [{ unknownOption: true }, /unknownOption/],
  ])('refuses %j', (options, message) => {
    expect(() => resolveOptions(options as unknown as BidiOptions)).toThrow(message);
  });
});

describe('bidi().validate', () => {
  const { validate } = bidi();
  const url = 'http://localhost:3000';
  const refused = (message: RegExp) => expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(message) });

  it('takes an http(s) app.url and refuses an app it cannot open as declared', () => {
    expect(() => validate!({ url }, {})).not.toThrow();
    expect(() => validate!({}, {})).toThrow(refused(/needs app\.url/));
    expect(() => validate!({ url, bundleId: 'com.example' }, {})).toThrow(refused(/declares app\.bundleId/));
    expect(() => validate!({ url, permissions: 'all' }, {})).not.toThrow();
    expect(() => validate!({ url, permissions: { geolocation: 'grant', notifications: 'deny', camera: 'reset' } }, {})).not.toThrow();
    expect(() => validate!({ url, permissions: { unknown: 'grant' } }, {})).toThrow(refused(/app\.permissions on chromium/));
    expect(() => validate!({ url, linkBase: 'myapp://' }, {})).toThrow(refused(/app\.linkBase/));
    expect(() => validate!({ url, identity: 'shop', environment: 'staging' }, {})).not.toThrow();
    expect(() => validate!({ url, ulr: 'http://localhost:3001' }, {})).toThrow(refused(/app has unknown key "ulr"/));
  });

  it('refuses app.permissions on a file app, a file app itself, and basic-auth credentials', () => {
    expect(() => validate!({ url: 'file:///tmp/site/index.html', permissions: 'all' }, { fileApp: true })).toThrow(refused(/sets app\.permissions for the app's origin/));
    expect(() => validate!({ url: 'file:///tmp/site/index.html' }, { fileApp: true })).toThrow(refused(/names a file for app\.url/));
    expect(() => validate!({ url, basicAuth: { username: 'ada', password: 'synthetic' } }, {})).toThrow(refused(/app\.basicAuth/));
  });
});
