import type { AgentContext } from '@e2e-dev/core/lib/agent/invocation';
import { projectTree, type SemanticAgentObservation, SETTLE_POLL_MS } from '@e2e-dev/core/lib/agent/observation';
import { HELD_STILL_MS, SETTLE_AFTER } from '@e2e-dev/core/lib/agent/settle-policy';
import { appNavigation } from '@e2e-dev/core/lib/cache/route';
import { TestError } from '@e2e-dev/core/lib/internal/errors';
import { validateTitle } from '@e2e-dev/core/lib/internal/ids';
import { locateQuery } from '../session-tools/catalog.ts';
import { fixturesIn, navigationLine, SessionTestLines, type TestLineOptions } from '../session-tools/test-lines.ts';
import type { FuzzSource } from './source.ts';
import type { FuzzCandidate, FuzzFailure } from './types.ts';

export async function actionLine(runtime: AgentContext, observation: SemanticAgentObservation, candidate: FuzzCandidate): Promise<string | undefined> {
  const { action, id } = candidate;
  const { engine, redact } = runtime;
  const appBase = engine.session.baseUrl;
  if (action.kind === 'navigate') return navigationLine(redact(action.url), appBase);
  if (action.kind === 'back') {
    const heading = [...observation.nodes.values()].find((node) =>
      node.role === 'heading' && node.name && !node.states?.hidden && !node.framePath?.length,
    );
    return [
      ...(heading ? [`await screen.getByRole('heading', ${JSON.stringify(heading.name)}, { visible: true }).first().waitFor();`] : []),
      'await screen.back();',
      "if ('url' in screen && typeof screen.url === 'function') {",
      '  const readUrl: () => Promise<string> = screen.url.bind(screen);',
      '  let previous: string | undefined;',
      '  await expect.poll(async () => {',
      '    const before = previous;',
      '    previous = await readUrl();',
      '    return previous === before;',
      `  }, { intervals: [${SETTLE_POLL_MS}], timeout: ${HELD_STILL_MS} }).toBe(true);`,
      '}',
    ].join('\n  ');
  }
  if (action.kind === 'scroll') return `await screen.swipe({ direction: ${JSON.stringify(action.direction)} });`;

  const lines = new SessionTestLines({
    query: locateQuery,
    resolve: (expression) => engine.readAllNow(expression),
    redact,
    appBase,
  });
  const result = await lines.lineFor(
    { ...observation, tree: projectTree(observation.tree, appBase?.origin) },
    action.kind === 'fill' ? 'type' : action.kind,
    { target: id, ...('value' in action ? { value: redact(action.value) } : {}) },
  );
  return result && 'line' in result ? result.line : undefined;
}

interface RegressionOptions {
  readonly title: string;
  readonly target: string;
  readonly seed: string;
  readonly url: string;
  readonly appBase?: TestLineOptions['appBase'];
  readonly lines: readonly string[];
  readonly failure: FuzzFailure;
  readonly setup: boolean;
  readonly source: FuzzSource | undefined;
}

function check({ failure, appBase }: RegressionOptions): readonly string[] {
  switch (failure.kind) {
    case 'noCrash':
    case 'noConsoleErrors': {
      const crash = failure.kind === 'noCrash';
      const windowMs = Math.max(SETTLE_AFTER.tap.changeWaitMs ?? 0, failure.observedAfterMs ?? 0) + HELD_STILL_MS;
      return [
        ...(crash ? ['await screen.tree();'] : []),
        'const error = await new Promise<string | undefined>((resolve) => {',
        `  const signal = AbortSignal.timeout(${windowMs});`,
        "  signal.addEventListener('abort', () => resolve(undefined), { once: true });",
        crash
          ? '  app.errors.subscribe(entry => resolve(entry.message), { signal });'
          : "  app.logs.subscribe(entry => { if (entry.level === 'error') resolve(entry.text); }, { signal });",
        '});',
        'expect(error).toBeUndefined();',
      ];
    }
    case 'noStuckLoading': {
      const timeout = `{ timeout: ${String(failure.timeoutMs)} }`;
      if (!failure.busyAttribute) return [`await expect(screen.getByRole('progressbar', { visible: true })).toHaveCount(0, ${timeout});`];
      return [
        "if (!('locator' in screen) || typeof screen.locator !== 'function') throw new Error('Expected a web screen');",
        `const busy: Locator = screen.locator('[aria-busy="true" i]');`,
        'await expect.poll(async () => {',
        '  for (const indicator of await busy.all()) {',
        '    if (await indicator.isVisible()) return true;',
        '  }',
        '  return false;',
        `}, ${timeout}).toBe(false);`,
      ];
    }
    case 'backGoesBack': {
      if (failure.expectedUrl === undefined) throw new TestError('ACTION_FAILED', 'Missing the URL to check after going back');
      const expected = appNavigation(failure.expectedUrl, appBase?.origin);
      return [
        'const page = expect(screen);',
        "if (!('toHaveURL' in page) || typeof page.toHaveURL !== 'function') throw new Error('Expected a web screen');",
        `await page.toHaveURL(${JSON.stringify(expected)});`,
      ];
    }
    case 'custom':
      return ['await hooks.custom({ app, screen });'];
  }
}

export function regressionTest(options: RegressionOptions): string {
  const { title, seed, target, url, appBase, lines, failure, source, setup } = options;
  const hooks = setup || failure.kind === 'custom';
  const body = [
    ...(hooks ? [`const hooks = await fuzzHooks(${JSON.stringify(source)});`] : []),
    setup ? 'await hooks.start({ app, screen });' : navigationLine(url, appBase),
    ...lines,
    ...check(options),
  ];
  const members = ['test'];
  if (body.some((line) => /\bexpect[.(]/.test(line))) members.push('expect');
  if (failure.busyAttribute) members.push('type Locator');
  const withSeed = `${title} (${failure.kind}, seed ${seed})`;
  const name = validateTitle(withSeed) === null ? withSeed : title;
  return [
    `import { ${members.join(', ')} } from 'e2e';`,
    ...(hooks ? ["import { fuzzHooks } from 'e2e/experimental/fuzz';"] : []),
    '',
    `test(${JSON.stringify(name)}, { platforms: ['web'], targets: [${JSON.stringify(target)}] }, async ({ ${fixturesIn(body).join(', ')} }) => {`,
    ...body.map((line) => `  ${line}`),
    '});',
    '',
  ].join('\n');
}
