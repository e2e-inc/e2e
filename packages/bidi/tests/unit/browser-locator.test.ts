import { describe, expect, it } from 'vitest';
import type { EngineFixtureContext, LocatorExpression } from '@e2e-dev/core/engine';
import type { Locator } from 'e2e';
import { createBrowserFixture } from '../../src/browser.ts';
import type { BidiSurface } from '../../src/surface.ts';

/** A fixture context whose locators are the expressions they were built from. */
function fixtureContext(): EngineFixtureContext {
  const context = {
    locator: (expression: LocatorExpression) => expression,
    locatorWithin: (_api: string, within: Locator, build: (scope: LocatorExpression) => LocatorExpression) => build(within as unknown as LocatorExpression),
    screen: () => ({}),
    expectable: <T>(target: T) => target,
    fixture: <T>(_name: string, target: T) => target,
  };
  return context as unknown as EngineFixtureContext;
}

describe('browser.locator', () => {
  const browser = createBrowserFixture({} as BidiSurface, fixtureContext());

  it('builds a selector expression, scoped to the matches of `within`', () => {
    expect(browser.locator('p')).toEqual({ kind: 'selector', selector: 'p' });
    const within = browser.locator('div');
    expect(browser.locator('p', { within })).toEqual({ kind: 'selector', selector: 'p', scope: { kind: 'selector', selector: 'div' } });
  });

  it('refuses an option it does not know', () => {
    expect(() => browser.locator('p', { inside: browser.locator('div') } as never)).toThrow(expect.objectContaining({ code: 'INVALID_LOCATOR' }));
  });

  it('refuses options on a frame locator, which has no within', () => {
    const frame = browser.frameLocator('iframe');
    expect(frame.locator('p')).toEqual({ kind: 'frame', selector: 'iframe', source: { kind: 'selector', selector: 'p' } });
    expect(() => (frame.locator as (selector: string, options: unknown) => unknown)('p', { within: browser.locator('div') })).toThrow(
      expect.objectContaining({ code: 'INVALID_LOCATOR' }),
    );
  });
});
