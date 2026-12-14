/** Runner-owned page assertions (`toHaveURL`, `toHaveTitle`, `toHaveClass`) over `EngineSessionHandle.page`. */

import { describe, expect, it } from 'vitest';
import {
  defineEngine,
  EngineError,
  FIRST_SCREEN,
  scopeScreen,
  TestError,
  type EngineCall,
  type EngineEvent,
  type EnginePage,
  type EngineScreen,
  type EngineSessionHandle,
  type LocatorExpression,
  type PageScreen,
  type SemanticNode,
} from '@e2e-dev/core/lib/engine/index';
import { handleShapeProblem } from '@e2e-dev/core/lib/engine/results';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { publishAttempt } from '../../src/expect/attempt.ts';
import { expect as check } from '../../src/expect/index.ts';
import { SoftFailures } from '../../src/expect/soft.ts';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { snapshot } from '../helpers/snapshot.ts';

interface FakePageOptions {
  readonly url?: (call: EngineCall) => Promise<string>;
  readonly title?: (call: EngineCall) => Promise<string>;
  readonly resolveUrl?: EnginePage['resolveUrl'];
  readonly locate?: (expression: LocatorExpression, call: EngineCall) => Promise<readonly SemanticNode[]>;
  readonly screens?: readonly EngineScreen[];
  readonly onEvent?: (emit: (event: EngineEvent) => void) => void;
  readonly actionTimeout?: number;
  readonly assertionTimeout?: number;
}

const DEFAULT_BASE = 'http://127.0.0.1:4321/';

async function pageFixture(options: FakePageOptions = {}) {
  const calls: { readonly kind: 'url' | 'title' | 'locate'; readonly call: EngineCall }[] = [];
  let emit: (event: EngineEvent) => void = () => undefined;
  const baseScreens: readonly EngineScreen[] = options.screens ?? [
    { id: 'tab-1', title: 'First', location: `${DEFAULT_BASE}home`, focused: true, first: true },
    { id: 'tab-2', title: 'Second', location: `${DEFAULT_BASE}other`, focused: false, first: false },
  ];
  const engine = defineEngine({
    name: 'fake-page',
    version: '1.0.0',
    platform: 'web',
    start: async () => ({
      open: async ({ onEvent }) => {
        emit = onEvent ?? (() => undefined);
        options.onEvent?.(emit);
        const handle: EngineSessionHandle = {
          observe: async () => snapshot([]),
          locate: async (expression, call) => {
            calls.push({ kind: 'locate', call });
            return options.locate ? await options.locate(expression, call) : [];
          },
          screens: {
            list: async () => baseScreens,
            focus: async () => undefined,
            close: async () => undefined,
          },
          page: {
            url: async (call) => {
              calls.push({ kind: 'url', call });
              return options.url ? await options.url(call) : `${DEFAULT_BASE}home`;
            },
            title: async (call) => {
              calls.push({ kind: 'title', call });
              return options.title ? await options.title(call) : 'Home';
            },
            ...(options.resolveUrl === undefined ? {} : { resolveUrl: options.resolveUrl }),
          },
          extend: () => ({
            screen: (screen) => ({
              frame: () => scopeScreen(screen, (expression) => ({ kind: 'custom', type: 'frame', value: 'iframe', source: expression })),
            }),
          }),
          dispose: async () => undefined,
        };
        return handle;
      },
      dispose: async () => undefined,
    }),
  });
  const result = await attemptFixtures(engine, {
    config: {
      actionTimeout: options.actionTimeout ?? 30_000,
      assertionTimeout: options.assertionTimeout ?? 500,
    },
  });
  return {
    ...result,
    screen: result.fixtures.screen as unknown as PageScreen & { frame(): typeof result.fixtures.screen },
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

describe('page screen assertions (toHaveURL, toHaveTitle, toHaveClass)', () => {
  it('resolves relative URLs, supports ignoreCase and RegExp, and records one assertion step with no nested steps', async () => {
    let currentUrl = `${DEFAULT_BASE}start`;
    let reads = 0;
    const { screen, steps, calls } = await pageFixture({
      url: async () => {
        reads += 1;
        if (reads >= 2) currentUrl = `${DEFAULT_BASE}Dashboard?tab=1`;
        return currentUrl;
      },
      resolveUrl: (expected) => new URL(expected, DEFAULT_BASE).href,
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
    const { screen } = await pageFixture({
      url: async () => 'file:///app/index.html',
      resolveUrl: (expected, api) => {
        if (!URL.canParse(expected)) {
          throw new TestError('INVALID_ARGUMENT', `${api} takes an absolute URL or a RegExp, not ${JSON.stringify(expected)}: no base URL`);
        }
        return new URL(expected).href;
      },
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
    const { screen } = await pageFixture({
      title: async () => {
        attempts += 1;
        if (attempts < 3) throw new EngineError('NODE_STALE', 'the window was loading or closing', { retryable: true });
        return '  Loaded   Title  ';
      },
    });

    await check(screen).toHaveTitle('Loaded Title');
    expect(attempts).toBe(3);

    const closed = await pageFixture({
      title: async () => {
        throw new EngineError('INVALID_STATE', 'the app is not running', { retryable: false });
      },
    });
    await expect(check(closed.screen).toHaveTitle('Anything', { timeout: 1_000 })).rejects.toMatchObject({
      code: 'APP_NOT_OPEN',
    });

    const alwaysLoading = await pageFixture({
      title: async () => {
        throw new EngineError('NODE_STALE', 'the window was loading or closing', { retryable: true });
      },
    });
    await expect(check(alwaysLoading.screen).not.toHaveTitle('Anything', { timeout: 80 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringContaining('observed: nothing: the window was loading or closing'),
    });
  });

  it('bounds hung page reads by the single assertion deadline instead of actionTimeout', async () => {
    const { screen, calls } = await pageFixture({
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
    await expect(check(screen).not.toHaveClass(screen.getByRole('button'), 'active', { timeout: 120 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(Date.now() - startedClass).toBeLessThan(1_000);
    expect(calls.find((entry) => entry.kind === 'locate')?.call.timeoutMs).toBeLessThanOrEqual(120);
  });

  it('enforces missing-node semantics under negation, empty vs absent class, ambiguity, secure fields, and screen ownership for toHaveClass', async () => {
    let nodes: readonly SemanticNode[] = [];
    const { screen, fixtures, steps } = await pageFixture({
      locate: async () => nodes,
    });
    const badge = screen.getByTestId('badge');

    // Missing node keeps polling under negation and fails as ASSERTION_FAILED observing no node.
    await expect(check(screen).not.toHaveClass(badge, 'active', { timeout: 80 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringContaining('observed: no node'),
    });

    // Absent class attribute is distinct from an empty class attribute.
    nodes = [node('n1', {})];
    await expect(check(screen).toHaveClass(badge, '', { timeout: 80 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringContaining('observed: no class attribute'),
    });
    await check(screen).not.toHaveClass(badge, '');

    // Empty class attribute matches '' and whitespace is normalized.
    nodes = [node('n1', { class: '' })];
    await check(screen).toHaveClass(badge, '');

    nodes = [node('n1', { class: '  card   active  ' })];
    await check(screen).toHaveClass(badge, 'card active');
    await check(screen).toHaveClass(badge, /active/);
    await check(screen).not.toHaveClass(badge, /idle/);

    // Ambiguous locator fails immediately with custom message.
    nodes = [node('n1', { class: 'dup' }), node('n2', { class: 'dup' })];
    await expect(check(screen, 'row').toHaveClass(badge, 'dup', { timeout: 1_000 })).rejects.toMatchObject({
      code: 'LOCATOR_AMBIGUOUS',
      message: expect.stringMatching(/^row: /),
    });

    // Secure field is denied.
    nodes = [node('n1', { class: 'secret' }, true)];
    await expect(check(screen).toHaveClass(badge, 'secret')).rejects.toMatchObject({
      code: 'POLICY_DENIED',
    });

    // Locator from another screen is rejected with INVALID_LOCATOR.
    const [, second] = await (fixtures.context as unknown as { screens(): Promise<readonly PageScreen[]> }).screens();
    await expect(check(second!).toHaveClass(badge, 'card')).rejects.toMatchObject({
      code: 'INVALID_LOCATOR',
      message: expect.stringContaining('expect(screen).toHaveClass'),
    });

    // No nested locator steps were recorded: only the assertion steps themselves.
    expect(steps.all().every((step) => step.kind === 'assertion' && step.api.startsWith('expect.'))).toBe(true);
  });

  it('aborts waiting page assertions immediately when a background engine error event arrives', async () => {
    const { screen, emit } = await pageFixture({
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

  it('supports expect.soft on page matchers', async () => {
    const { screen } = await pageFixture({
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

  it('does not expose page matchers on scoped frames or engines without handle.page, and validates handle.page shape', async () => {
    const { screen } = await pageFixture();
    const frame = screen.frame();
    expect('toHaveURL' in check(frame)).toBe(false);
    expect('toHaveTitle' in check(frame)).toBe(false);
    expect('toHaveClass' in check(frame)).toBe(false);

    const plainEngine = defineEngine({
      name: 'plain',
      version: '1.0.0',
      platform: 'mobile',
      start: async () => ({
        open: async () => ({ observe: async () => snapshot([]), dispose: async () => undefined }),
        dispose: async () => undefined,
      }),
    });
    const plain = await attemptFixtures(plainEngine);
    expect('toHaveURL' in check(plain.fixtures.screen)).toBe(false);

    expect(handleShapeProblem({ page: {} as EnginePage, dispose: async () => undefined })).toContain('page.url()');
    expect(handleShapeProblem({ page: { url: async () => '' } as never, dispose: async () => undefined })).toContain('page.title()');
    expect(
      handleShapeProblem({ page: { url: async () => '', title: async () => '', resolveUrl: 'bad' as unknown as () => string }, dispose: async () => undefined }),
    ).toContain('page.resolveUrl');
  });
});
