import { FIRST_SCREEN, type EngineFixtureContext, type LocatorExpression, type OperationContext } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { resolveOptions } from '../../src/options.ts';
import { createScreenMembers } from '../../src/screen-members.ts';
import { ElectronSurface } from '../../src/surface.ts';

const signal = new AbortController().signal;

function operation(screen?: string): OperationContext {
  return { signal, timeoutMs: 1_000, runId: 'run', attemptId: 'attempt', origin: 'test', ...(screen === undefined ? {} : { screen }) };
}

/** A screen's members over a context whose operations name `screen`. */
function members(surface: ElectronSurface, screen: string) {
  return createScreenMembers(surface, {
    signal,
    operation: () => operation(screen),
    fixture: <T extends object>(_name: string, made: T): T => made,
    locator: (expression: LocatorExpression) => expression,
  } as unknown as EngineFixtureContext);
}

describe('a screen of an app that is not running', () => {
  it('fails url() and evaluate() with ACTION_FAILED, on `screen` and on a window by id', async () => {
    const surface = new ElectronSurface(resolveOptions({}));
    const notRunning = { code: 'ACTION_FAILED', message: expect.stringMatching(/the app is not running/) };
    await expect(members(surface, FIRST_SCREEN).url()).rejects.toMatchObject(notRunning);
    await expect(members(surface, FIRST_SCREEN).evaluate(() => 1)).rejects.toMatchObject(notRunning);
    const closed = { code: 'ACTION_FAILED', message: expect.stringMatching(/has closed/) };
    await expect(members(surface, '1').url()).rejects.toMatchObject(closed);
    await expect(members(surface, '1').evaluate(() => 1)).rejects.toMatchObject(closed);
  });

  it('fails activate and close the same way, and input with INVALID_STATE', async () => {
    const surface = new ElectronSurface(resolveOptions({}));
    expect(() => surface.screenWindow(FIRST_SCREEN)).toThrow(expect.objectContaining({ code: 'ACTION_FAILED', message: expect.stringMatching(/the app is not running/) }));
    expect(() => surface.screenWindow('1')).toThrow(expect.objectContaining({ code: 'ACTION_FAILED' }));
    await expect(surface.pressKey('Enter', operation(FIRST_SCREEN))).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/the app is not running/) });
  });
});
