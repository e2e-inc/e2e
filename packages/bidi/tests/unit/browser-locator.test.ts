import { describe, expect, it } from 'vitest';
import type { EngineStepFactory, Locator, LocatorExpression } from '@e2e-dev/core/engine';
import { createScreen, locatorInternals, type ScreenContext } from '@e2e-dev/core/lib/locator/screen';
import { screenMembers } from '../../src/page-members.ts';
import type { BidiSurface } from '../../src/surface.ts';

const noSteps: EngineStepFactory = (_options, run) => (...args) => run({} as never, ...args);

function expressionOf(locator: Locator): LocatorExpression | undefined {
  return locatorInternals(locator)?.expression;
}

describe('screen.locator', () => {
  const screen = createScreen({ engine: { screen: 'tab-1' } } as unknown as ScreenContext);
  const members = screenMembers({} as BidiSurface, screen, noSteps, (url) => url);

  it('builds a selector expression, scoped to the matches of `within`', () => {
    expect(expressionOf(members.locator('p'))).toEqual({ kind: 'custom', type: 'selector', value: 'p' });
    const within = members.locator('div');
    expect(expressionOf(members.locator('p', { within }))).toEqual({
      kind: 'custom',
      type: 'selector',
      value: 'p',
      scope: { kind: 'custom', type: 'selector', value: 'div' },
    });
  });

  it('refuses an option it does not know', () => {
    expect(() => members.locator('p', { inside: members.locator('div') } as never)).toThrow(expect.objectContaining({ code: 'INVALID_LOCATOR' }));
  });

  it('refuses options on a frame locator, which has no within', () => {
    const frame = members.frameLocator('iframe');
    expect(expressionOf(frame.locator('p'))).toEqual({
      kind: 'custom',
      type: 'frame',
      value: 'iframe',
      source: { kind: 'custom', type: 'selector', value: 'p' },
    });
    expect(() => (frame.locator as (selector: string, options: unknown) => unknown)('p', { within: members.locator('div') })).toThrow(
      expect.objectContaining({ code: 'INVALID_LOCATOR' }),
    );
  });
});
