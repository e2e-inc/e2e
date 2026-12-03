import { describe, expect, it } from 'vitest';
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
    expect(resolveOptions({ browser: undefined, executablePath: undefined, settle: undefined }).browser).toBe('chromium');
  });

  it.each([
    [{ browser: 'webkit' }, /'chromium' or 'firefox'/],
    [{ executablePath: ' ' }, /executablePath/],
    [{ args: ['--user-data-dir=/tmp/x'] }, /fresh profile/],
    [{ args: ['-profile'] }, /fresh profile/],
    [{ args: ['--remote-debugging-port=9222'] }, /opens the endpoint/],
    [{ args: ['--headless'] }, /--headed/],
    [{ viewport: { width: 0, height: 10 } }, /viewport/],
    [{ testIdAttribute: 'data test' }, /attribute name/],
    [{ settle: -1 }, /settle/],
    [{ unknownOption: true }, /unknownOption/],
  ])('refuses %j', (options, message) => {
    expect(() => resolveOptions(options as unknown as BidiOptions)).toThrow(message);
  });
});
