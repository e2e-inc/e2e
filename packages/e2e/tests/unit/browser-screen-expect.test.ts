/** Runner-owned screen (`toHaveTitle`, `toHaveURL`) and locator (`toHaveClass`) assertions over `EngineSessionHandle.screens` and `@e2e-dev/dom/testing`. */

import { describe, expect, it } from 'vitest';
import {
  defineEngine,
  EngineError,
  FIRST_SCREEN,
  scopeScreen,
  TestError,
  type EngineCall,
  type EngineEvent,
  type EngineScreen,
  type EngineSessionHandle,
  type LocatorExpression,
  type SemanticNode,
} from '@e2e-dev/core/lib/engine/index';
import type { WindowScreen } from '@e2e-dev/core/lib/types';
import { handleShapeProblem } from '@e2e-dev/core/lib/engine/results';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { publishAttempt } from '../../src/expect/attempt.ts';
import { expect as check } from '../../src/expect/index.ts';
import { SoftFailures } from '../../src/expect/soft.ts';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { snapshot } from '../helpers/snapshot.ts';

type BrowserScreen = WindowScreen & { url(): Promise<string> };

interface FakeScreenOptions {
  readonly url?: (call: EngineCall) => Promise<string>;
  readonly omitUrl?: boolean;
  readonly title?: (call: EngineCall) => Promise<string>;
  readonly omitTitle?: boolean;
  readonly base?: string;
  readonly navigate?: boolean;
  readonly locate?: (expression: LocatorExpression, call: EngineCall) => Promise<readonly SemanticNode[]>;
  readonly screens?: readonly EngineScreen[];
  readonly onEvent?: (emit: (event: EngineEvent) => void) => void;
  readonly actionTimeout?: number;
  readonly assertionTimeout?: number;
}

const DEFAULT_BASE = 'http://127.0.0.1:4321/';

async function screenFixture(options: FakeScreenOptions = {}) {
  const calls: { readonly kind: 'url' | 'title' | 'locate'; readonly call: EngineCall }[] = [];
  let emit: (event: EngineEvent) => void = () => undefined;
  const baseScreens: readonly EngineScreen[] = options.screens ?? [
    { id: 'tab-1', title: 'First', location: `${DEFAULT_BASE}home` },
    { id: 'tab-2', title: 'Second', location: `${DEFAULT_BASE}other` },
  ];
  const engine = defineEngine({
    name: 'fake-page',
    version: '1.0.0',
    platform: 'web',
    prepare: async () => ({
      launch: async ({ onEvent }) => {
        emit = onEvent ?? (() => undefined);
        options.onEvent?.(emit);
        const handle: EngineSessionHandle = {
          observe: async () => snapshot([]),
          locate: async (expression, call) => {
            calls.push({ kind: 'locate', call });
            return options.locate ? await options.locate(expression, call) : [];
          },
          screens: {
            list: async () => ({ screens: baseScreens, primaryId: 'tab-1', activeId: 'tab-1' }),
            focus: async () => undefined,
            close: async () => undefined,
            ...(!options.omitUrl && {
              url: async (call: EngineCall) => {
                calls.push({ kind: 'url', call });
                return options.url ? await options.url(call) : `${DEFAULT_BASE}home`;
              },
            }),
            ...(!options.omitTitle && {
              title: async (call: EngineCall) => {
                calls.push({ kind: 'title', call });
                return options.title ? await options.title(call) : 'Home';
              },
            }),
          },
          ...(options.navigate && { navigate: async () => undefined }),
          extend: () => ({
            screen: (screen) => ({
              frame: () => scopeScreen(screen, (expression) => ({ kind: 'custom', type: 'frame', value: 'iframe', source: expression })),
            }),
          }),
          close: async () => undefined,
        };
        return handle;
      },
      close: async () => undefined,
    }),
  });
  const result = await attemptFixtures(engine, {
    ...(options.base && { app: { url: options.base } }),
    config: {
      actionTimeout: options.actionTimeout ?? 30_000,
      assertionTimeout: options.assertionTimeout ?? 500,
    },
  });
  return {
    ...result,
    screen: result.fixtures.screen as unknown as BrowserScreen & { frame(): typeof result.fixtures.screen },
    calls,
    emit: (event: EngineEvent) => emit(event),
  };
}

function node(id: string, attributes?: Readonly<Record<string, string>>, secure = false): SemanticNode {
  return {
    ref: { id, revision: 'r1' },
    role: 'generic',
    ...(attributes === undefined ? {} : { attributes }),
    ...(secure ? { states: { secure: true } } : {}),
  };
}

describe('browser screen assertions (toHaveURL, toHaveTitle, toHaveClass)', () => {
  it('uses the same selected screen for direct reads and assertions without recording nested steps', async () => {
    const { screen, calls, steps } = await screenFixture();
    expect(await screen.url()).toBe(`${DEFAULT_BASE}home`);
    expect(await screen.title()).toBe('Home');
    await check(screen).toHaveURL(`${DEFAULT_BASE}home`);
    await check(screen).toHaveTitle('Home');
    expect(calls.map(({ kind }) => kind)).toEqual(['url', 'title', 'url', 'title']);
    expect(calls.every(({ call }) => call.screenId === FIRST_SCREEN)).toBe(true);
    expect(steps.all().map(({ api }) => api)).toEqual(['screen.url', 'expect.toHaveURL', 'expect.toHaveTitle']);
  });

  it('requires an app URL for relative expectations on a navigable screen', async () => {
    const { screen } = await screenFixture({ navigate: true });
    await expect(check(screen).toHaveURL('/path')).rejects.toMatchObject({ code: 'APP_URL_REQUIRED' });
  });

  it('resolves relative URLs, supports ignoreCase and RegExp, and records one assertion step with no nested steps', async () => {
    let currentUrl = `${DEFAULT_BASE}start`;
    let reads = 0;
    const { screen, steps, calls } = await screenFixture({
      url: async () => {
        reads += 1;
        if (reads >= 2) currentUrl = `${DEFAULT_BASE}Dashboard?tab=1`;
        return currentUrl;
      },
      base: DEFAULT_BASE,
    });

    await check(screen).toHaveURL('/dashboard?tab=1', { ignoreCase: true });
    await check(screen).toHaveURL(/dashboard/i);
    await check(screen).not.toHaveURL('/dashboard?tab=1', { timeout: 100 });
    await check(screen).toHaveURL(/DASHBOARD/, { ignoreCase: true });

    expect(calls.every((entry) => entry.call.screenId === FIRST_SCREEN)).toBe(true);
    expect(steps.all().map((step) => [step.kind, step.api])).toEqual([
      ['assertion', 'expect.toHaveURL'],
      ['assertion', 'expect.toHaveURL'],
      ['assertion', 'expect.not.toHaveURL'],
      ['assertion', 'expect.toHaveURL'],
    ]);
    expect(steps.lastVerifiedStepIndex).toBe(3);

    await expect(check(screen).toHaveURL('/about', { timeout: 60 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: `expect.toHaveURL failed\nexpected: URL ${DEFAULT_BASE}about\nobserved: URL ${DEFAULT_BASE}Dashboard?tab=1`,
    });
    await expect(check(screen, 'nav').not.toHaveURL('/dashboard?tab=1', { ignoreCase: true, timeout: 60 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: `nav: expect.not.toHaveURL failed\nexpected: not URL ${DEFAULT_BASE}dashboard?tab=1 (ignoring case)\nobserved: URL ${DEFAULT_BASE}Dashboard?tab=1`,
    });
  });

  it('preserves Electron-style refusal of relative URLs and validates options and patterns', async () => {
    const { screen } = await screenFixture({
      url: async () => 'file:///app/index.html',
    });

    await check(screen).toHaveURL('file:///app/index.html');
    await check(screen).toHaveURL(/index\.html$/);
    await expect(check(screen).toHaveURL('/relative')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('expect.toHaveURL takes an absolute URL or a RegExp'),
    });
    await expect(check(screen).not.toHaveURL('/relative')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('expect.not.toHaveURL takes an absolute URL or a RegExp'),
    });
    await expect(check(screen).toHaveURL('/ok', { ignoreCase: 'yes' as unknown as boolean })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('ignoreCase must be a boolean'),
    });
    await expect(check(screen).toHaveTitle('Home', { ignoreCase: true } as unknown as { timeout?: number })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('expect.toHaveTitle options has no key "ignoreCase"'),
    });
    await expect(check(screen).toHaveURL((() => true) as unknown as string)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });

  it('retries retryable navigation/window errors on title and URL reads and fails immediately on non-retryable INVALID_STATE', async () => {
    let attempts = 0;
    const { screen } = await screenFixture({
      title: async () => {
        attempts += 1;
        if (attempts < 3) throw new EngineError('NODE_STALE', 'the window was loading or closing', { retryable: true });
        return '  Loaded   Title  ';
      },
    });

    await check(screen).toHaveTitle('Loaded Title');
    expect(attempts).toBe(3);

    const closed = await screenFixture({
      title: async () => {
        throw new EngineError('INVALID_STATE', 'the app is not running', { retryable: false });
      },
    });
    await expect(check(closed.screen).toHaveTitle('Anything', { timeout: 1_000 })).rejects.toMatchObject({
      code: 'APP_NOT_OPEN',
    });

    const alwaysLoading = await screenFixture({
      title: async () => {
        throw new EngineError('NODE_STALE', 'the window was loading or closing', { retryable: true });
      },
    });
    await expect(check(alwaysLoading.screen).not.toHaveTitle('Anything', { timeout: 80 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringContaining('observed: nothing: the window was loading or closing'),
    });
  });

  it('bounds hung screen reads by the single assertion deadline instead of actionTimeout', async () => {
    const { screen, calls } = await screenFixture({
      actionTimeout: 30_000,
      title: (call) => new Promise((_resolve, reject) => {
        call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true });
      }),
      locate: (_expression, call) => new Promise((_resolve, reject) => {
        call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true });
      }),
    });

    const startedTitle = Date.now();
    await expect(check(screen).toHaveTitle('Never', { timeout: 120 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(Date.now() - startedTitle).toBeLessThan(1_000);
    expect(calls.find((entry) => entry.kind === 'title')?.call.timeoutMs).toBeLessThanOrEqual(120);

    const startedClass = Date.now();
    await expect(check(screen.getByRole('button')).not.toHaveClass('active', { timeout: 120 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(Date.now() - startedClass).toBeLessThan(1_000);
    expect(calls.find((entry) => entry.kind === 'locate')?.call.timeoutMs).toBeLessThanOrEqual(120);
  });

  it('enforces missing-node semantics under negation, empty vs absent class, ambiguity, secure fields, and option validation for expect(locator).toHaveClass', async () => {
    let nodes: readonly SemanticNode[] = [];
    const { screen, steps } = await screenFixture({
      locate: async () => nodes,
    });
    const badge = screen.getByTestId('badge');

    // Missing node keeps polling under negation and fails as ASSERTION_FAILED observing no node.
    await expect(check(badge).not.toHaveClass('active', { timeout: 80 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringContaining('observed: no node'),
    });

    // Absent class attribute is distinct from an empty class attribute.
    nodes = [node('n1', {})];
    await expect(check(badge).toHaveClass('', { timeout: 80 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringContaining('observed: no class attribute'),
    });
    await check(badge).not.toHaveClass('');

    // Empty class attribute matches '' and whitespace is normalized.
    nodes = [node('n1', { class: '' })];
    await check(badge).toHaveClass('');

    nodes = [node('n1', { class: '  card   active  ' })];
    await check(badge).toHaveClass('card active');
    await check(badge).toHaveClass(/active/);
    await check(badge).not.toHaveClass(/idle/);
    await check(badge).not.toHaveClass('card');

    // Unknown options are rejected before reading.
    expect(() => check(badge).toHaveClass('card', { ignoreCase: true } as unknown as { timeout?: number })).toThrow(
      expect.objectContaining({
        code: 'INVALID_ARGUMENT',
        message: expect.stringContaining('expect.toHaveClass options has no key "ignoreCase"'),
      }),
    );

    // Ambiguous locator fails immediately with custom message.
    nodes = [node('n1', { class: 'dup' }), node('n2', { class: 'dup' })];
    await expect(check(badge, 'row').toHaveClass('dup', { timeout: 1_000 })).rejects.toMatchObject({
      code: 'LOCATOR_AMBIGUOUS',
      message: expect.stringMatching(/^row: /),
    });

    // Secure field is denied, negated or not.
    nodes = [node('n1', { class: 'secret' }, true)];
    await expect(check(badge).toHaveClass('secret')).rejects.toMatchObject({
      code: 'POLICY_DENIED',
    });
    await expect(check(badge).not.toHaveClass('secret')).rejects.toMatchObject({
      code: 'POLICY_DENIED',
    });

    // No nested locator steps were recorded: only the assertion steps themselves.
    expect(steps.all().every((step) => step.kind === 'assertion' && step.api.startsWith('expect.'))).toBe(true);
  });

  it('supports toHaveTitle on windowed screens without URL (desktop) and keeps toHaveURL off them', async () => {
    const windowOnly = await screenFixture({
      omitUrl: true,
      omitTitle: true,
      screens: [{ id: 'tab-1', title: 'Notes' }],
    });
    const expectation = check(windowOnly.screen as WindowScreen);
    expect('toHaveTitle' in expectation).toBe(true);
    expect('toHaveURL' in expectation).toBe(false);
    expect('toHaveClass' in expectation).toBe(false);

    await expectation.toHaveTitle('Notes');
    await expectation.not.toHaveTitle('Settings', { timeout: 60 });
    await expect(expectation.toHaveTitle('Settings', { timeout: 60 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: 'expect.toHaveTitle failed\nexpected: title "Settings"\nobserved: title "Notes"',
    });
  });

  it('does not infer toHaveClass from URL: locator.toHaveClass works without screens.url and in scoped frames', async () => {
    const plainEngine = defineEngine({
      name: 'plain-dom',
      version: '1.0.0',
      platform: 'custom',
      prepare: async () => ({
        launch: async () => ({
          observe: async () => snapshot([]),
          locate: async () => [node('n1', { class: '  pill   ready  ' })],
          close: async () => undefined,
        }),
        close: async () => undefined,
      }),
    });
    const plain = await attemptFixtures(plainEngine);
    expect('toHaveURL' in check(plain.fixtures.screen)).toBe(false);
    expect('toHaveTitle' in check(plain.fixtures.screen)).toBe(false);
    await check(plain.fixtures.screen.getByTestId('pill')).toHaveClass('pill ready');

    const { screen } = await screenFixture({
      locate: async () => [node('n1', { class: 'inside-frame' })],
    });
    const frame = screen.frame();
    expect('toHaveURL' in check(frame)).toBe(false);
    expect('toHaveTitle' in check(frame)).toBe(false);
    expect('toHaveClass' in check(frame)).toBe(false);
    await check(frame.getByTestId('badge')).toHaveClass('inside-frame');
  });

  it('fails a matching class read when the engine reports an error during the read', async () => {
    const fixture = await screenFixture({
      locate: async () => {
        fixture.emit({ type: 'error', error: new TestError('ACTION_FAILED', 'unhandled dialog') });
        return [node('n1', { class: 'active' })];
      },
    });
    await expect(check(fixture.screen.getByTestId('badge')).toHaveClass('active')).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: 'unhandled dialog',
    });
  });

  it('aborts waiting browser assertions immediately when a background engine error event arrives', async () => {
    const { screen, emit } = await screenFixture({
      url: async () => `${DEFAULT_BASE}waiting`,
    });
    setTimeout(() => {
      emit({ type: 'error', error: new TestError('ACTION_FAILED', 'unhandled dialog') });
    }, 30);

    const started = Date.now();
    await expect(check(screen).toHaveURL(`${DEFAULT_BASE}never`, { timeout: 5_000 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: 'unhandled dialog',
    });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('supports expect.soft on browser matchers', async () => {
    const { screen } = await screenFixture({
      url: async () => `${DEFAULT_BASE}home`,
      title: async () => 'Home',
    });
    const controller = new AbortController();
    const soft = new SoftFailures();
    publishAttempt({
      attemptId: 'soft-page',
      testKind: 'test',
      assertionTimeout: 50,
      toPass: { timeout: 1_000, intervals: [50] },
      recordSecondaryError: () => undefined,
      budget: new AttemptBudget(controller.signal, new Deadline(5_000)),
      soft,
    }, controller.signal);
    try {
      await check.soft(screen).toHaveTitle('Other', { timeout: 50 });
      await check.soft(screen).not.toHaveURL(`${DEFAULT_BASE}home`, { timeout: 50 });
      const combined = soft.close((text) => text);
      expect(combined).toMatchObject({
        code: 'ASSERTION_FAILED',
        message: expect.stringContaining('2 soft assertions failed'),
      });
    } finally {
      controller.abort();
    }
  });

  it('omits browser matchers on scoped frames, keeps toHaveClass off screen, and validates screens shape', async () => {
    const { screen } = await screenFixture();
    expect('toHaveClass' in check(screen)).toBe(false);
    const frame = screen.frame();
    expect('toHaveURL' in check(frame)).toBe(false);
    expect('toHaveTitle' in check(frame)).toBe(false);
    expect('toHaveClass' in check(frame)).toBe(false);

    const plainEngine = defineEngine({
      name: 'plain',
      version: '1.0.0',
      platform: 'mobile',
      prepare: async () => ({
        launch: async () => ({ observe: async () => snapshot([]), close: async () => undefined }),
        close: async () => undefined,
      }),
    });
    const plain = await attemptFixtures(plainEngine);
    expect('toHaveURL' in check(plain.fixtures.screen)).toBe(false);
    expect('toHaveTitle' in check(plain.fixtures.screen)).toBe(false);

    const screens = { list: async () => ({ screens: [] }), focus: async () => undefined, close: async () => undefined };
    for (const key of ['url', 'title']) {
      expect(handleShapeProblem({ screens: { ...screens, [key]: 'bad' }, close: async () => undefined })).toContain(`screens.${key}`);
    }
  });
});
