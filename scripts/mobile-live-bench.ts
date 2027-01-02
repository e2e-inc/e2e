import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

type Platform = 'ios' | 'android';

type MetricName =
  | 'cold-session-start'
  | 'screen-read'
  | 'snapshot-raw'
  | 'locator-resolve'
  | 'keyboard-dismiss-noop'
  | 'tap'
  | 'fill-empty'
  | 'fill-long'
  | 'scroll-until-visible'
  | 'toggle-check'
  | 'scroll'
  | 'back'
  | 'teardown';

const METRICS: readonly MetricName[] = [
  'cold-session-start',
  'screen-read',
  'snapshot-raw',
  'locator-resolve',
  'keyboard-dismiss-noop',
  'tap',
  'fill-empty',
  'fill-long',
  'scroll-until-visible',
  'toggle-check',
  'scroll',
  'back',
  'teardown',
];

type MicroMetricName = 'locate-testId-600' | 'locate-selector-600' | 'locate-filter-hasText-600';

const MICRO_METRICS: readonly MicroMetricName[] = [
  'locate-testId-600',
  'locate-selector-600',
  'locate-filter-hasText-600',
];

interface TrialResult {
  readonly samples: Record<MetricName, readonly number[]>;
  readonly cpuMs: number;
  readonly peakRssMb: number;
  readonly wallMs: number;
}

interface MicroTrialResult {
  readonly samples: Record<MicroMetricName, readonly number[]>;
  readonly cpuMs: number;
  readonly peakRssMb: number;
}

interface StatSummary {
  readonly n: number;
  readonly p50: number;
  readonly p95: number;
  readonly min: number;
  readonly max: number;
}

interface BenchmarkSummary {
  readonly metrics: Record<MetricName, StatSummary>;
  readonly cpuMs: StatSummary;
  readonly peakRssMb: StatSummary;
  readonly wallMs: StatSummary;
}

interface MicroSummary {
  readonly metrics: Record<MicroMetricName, StatSummary>;
  readonly cpuMs: StatSummary;
  readonly peakRssMb: StatSummary;
}

interface EngineCallLike {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly origin: 'test' | 'agent';
}

interface SemanticNodeLike {
  readonly ref: { readonly id: string };
  readonly rect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

interface MobileHandleLike {
  observe: (options: Record<string, unknown>, call: EngineCallLike) => Promise<{
    readonly root: {
      readonly ref: { readonly id: string };
      readonly rect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
    };
  }>;
  locate: (
    expression: Record<string, unknown>,
    call: EngineCallLike,
  ) => Promise<readonly SemanticNodeLike[]>;
  perform: (
    ref: { readonly id: string },
    action: Record<string, unknown>,
    call: EngineCallLike,
  ) => Promise<void>;
  back: (call: EngineCallLike) => Promise<void>;
  navigate: (params: { readonly url: string }, call: EngineCallLike) => Promise<void>;
  keyboard: {
    dismiss: (call: EngineCallLike) => Promise<void>;
  };
  openApp: (options: Record<string, unknown>, call: EngineCallLike) => Promise<void>;
  closeApp: (call: EngineCallLike) => Promise<void>;
  dispose: (options: { readonly signal: AbortSignal }) => Promise<void>;
}

interface WorkerLike {
  launch: (options: { readonly signal: AbortSignal; readonly onEvent: () => void }) => Promise<MobileHandleLike>;
  dispose: (options: { readonly signal: AbortSignal }) => Promise<void>;
}

interface EngineLike {
  start: (options: Record<string, unknown>) => Promise<WorkerLike>;
}

interface RawCallLike {
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

interface RawEnvelope<T = unknown> {
  readonly ok: boolean;
  readonly value?: T;
  readonly error?: unknown;
}

interface RawSnapshotLike {
  readonly appBundleId?: string;
  readonly nodes: readonly { readonly identifier?: string }[];
}

interface RawSessionLike {
  openApp: (
    params: {
      readonly bundleId: string;
      readonly relaunch: boolean;
      readonly arguments: readonly string[];
      readonly environment: Record<string, string>;
    },
    call: RawCallLike,
  ) => Promise<RawEnvelope>;
  closeApp: (bundleId: string, call: RawCallLike) => Promise<RawEnvelope>;
  snapshot: (params: { readonly interactiveOnly: boolean }, call: RawCallLike) => Promise<RawEnvelope<RawSnapshotLike>>;
  close: (call: RawCallLike) => Promise<RawEnvelope>;
}

interface NativeDriverLike {
  openSession: (
    cfg: { readonly platform: Platform; readonly deviceId: string },
    call: RawCallLike,
  ) => Promise<RawEnvelope<RawSessionLike>>;
}

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const LONG_INPUT = 'benchmark-long-input-payload-0123456789-abcdefghijklmnopqrst';

function loadModule(root: string, rel: string): Promise<Record<string, unknown>> {
  return import(pathToFileURL(path.join(root, 'packages/mobile-experimental/dist', rel)).href) as Promise<Record<string, unknown>>;
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const frac = rank - lo;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * frac;
}

function summarize(values: readonly number[]): StatSummary {
  const sorted = [...values].toSorted((a, b) => a - b);
  return {
    n: sorted.length,
    p50: round2(percentile(sorted, 50)),
    p95: round2(percentile(sorted, 95)),
    min: round2(sorted[0] ?? 0),
    max: round2(sorted[sorted.length - 1] ?? 0),
  };
}

function summarizeTrials(trials: readonly TrialResult[]): BenchmarkSummary {
  const metrics = Object.fromEntries(
    METRICS.map((name) => [name, summarize(trials.flatMap((trial) => trial.samples[name]))]),
  ) as Record<MetricName, StatSummary>;
  return {
    metrics,
    cpuMs: summarize(trials.map((trial) => trial.cpuMs)),
    peakRssMb: summarize(trials.map((trial) => trial.peakRssMb)),
    wallMs: summarize(trials.map((trial) => trial.wallMs)),
  };
}

function summarizeMicroTrials(trials: readonly MicroTrialResult[]): MicroSummary {
  const metrics = Object.fromEntries(
    MICRO_METRICS.map((name) => [name, summarize(trials.flatMap((trial) => trial.samples[name]))]),
  ) as Record<MicroMetricName, StatSummary>;
  return {
    metrics,
    cpuMs: summarize(trials.map((trial) => trial.cpuMs)),
    peakRssMb: summarize(trials.map((trial) => trial.peakRssMb)),
  };
}

function testIdQuery(value: string): Record<string, unknown> {
  return { kind: 'query', query: { kind: 'testId', value: { kind: 'string', value, exact: true } } };
}

function roleQuery(role: string, name?: string): Record<string, unknown> {
  return {
    kind: 'query',
    query: {
      kind: 'role',
      value: { kind: 'string', value: role, exact: true },
      ...(name === undefined ? {} : { name: { kind: 'string', value: name, exact: true } }),
    },
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function locateRequired(
  handle: MobileHandleLike,
  expression: Record<string, unknown>,
  label: string,
  call: EngineCallLike,
  deadlineMs = 15_000,
): Promise<SemanticNodeLike> {
  const until = performance.now() + deadlineMs;
  for (;;) {
    const result = await handle.locate(expression, call);
    const first = result[0];
    if (first !== undefined) return first;
    if (performance.now() >= until) {
      throw new Error(`locator "${label}" did not appear within ${deadlineMs} ms`);
    }
    await sleepMs(100);
  }
}

async function waitGone(
  handle: MobileHandleLike,
  testId: string,
  call: EngineCallLike,
  deadlineMs = 15_000,
): Promise<void> {
  const until = performance.now() + deadlineMs;
  for (;;) {
    const result = await handle.locate(testIdQuery(testId), call);
    if (result.length === 0) return;
    if (performance.now() >= until) {
      throw new Error(`locator testId="${testId}" did not disappear within ${deadlineMs} ms`);
    }
    await sleepMs(100);
  }
}

async function waitRawReady(
  session: RawSessionLike,
  bundleId: string,
  testId: string,
  signal: AbortSignal,
  deadlineMs = 20_000,
): Promise<void> {
  const until = performance.now() + deadlineMs;
  let last = 'no snapshot finished';
  for (;;) {
    const remaining = until - performance.now();
    if (remaining <= 0) {
      throw new Error(`raw snapshot did not show "${testId}" in ${bundleId} within ${deadlineMs} ms (${last})`);
    }
    const shot = await session.snapshot({ interactiveOnly: false }, { timeoutMs: remaining, signal });
    if (shot.ok && shot.value !== undefined) {
      const { appBundleId, nodes } = shot.value;
      if (appBundleId === bundleId && nodes.some((node) => node.identifier === testId)) return;
      last = `last saw ${nodes.length} nodes in ${appBundleId ?? 'an unknown app'}`;
    } else {
      last = `last snapshot failed: ${JSON.stringify(shot.error)}`;
    }
    await sleepMs(Math.min(100, Math.max(0, until - performance.now())));
  }
}

async function closeRaw(session: RawSessionLike, bundleId: string, signal: AbortSignal): Promise<readonly string[]> {
  const call = { timeoutMs: 10_000, signal };
  const failures: string[] = [];
  const steps = [
    ['closeApp', () => session.closeApp(bundleId, call)],
    ['close', () => session.close(call)],
  ] as const;
  for (const [name, run] of steps) {
    const result = await run().catch((error: unknown): RawEnvelope => ({ ok: false, error: String(error) }));
    if (!result.ok) failures.push(`raw ${name} failed: ${JSON.stringify(result.error)}`);
  }
  return failures;
}

async function actOn(
  handle: MobileHandleLike,
  expression: Record<string, unknown>,
  label: string,
  action: Record<string, unknown>,
  call: EngineCallLike,
  deadlineMs = 20_000,
): Promise<void> {
  const until = performance.now() + deadlineMs;
  for (;;) {
    const node = await locateRequired(handle, expression, label, call, Math.max(1_000, until - performance.now()));
    try {
      await handle.perform(node.ref, action, call);
      return;
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined;
      if (code === 'NODE_STALE' && performance.now() < until) continue;
      throw error;
    }
  }
}

function isInViewport(
  node: SemanticNodeLike,
  viewportHeight: number,
): boolean {
  const rect = node.rect;
  if (rect === undefined || rect.width <= 0 || rect.height <= 0) return false;
  const centerY = rect.y + rect.height / 2;
  return centerY >= 80 && centerY <= viewportHeight - 60;
}

async function scrollAndOpenCard(
  handle: MobileHandleLike,
  testId: string,
  call: EngineCallLike,
): Promise<void> {
  await handle.openApp({ restart: true }, { ...call, timeoutMs: 60_000 });
  await locateRequired(handle, testIdQuery('Login Form'), 'Login Form', call);
  const snap = await handle.observe({}, call);
  const rootRef = snap.root.ref;
  const viewportHeight = snap.root.rect?.height ?? 800;
  for (let step = 0; step < 15; step += 1) {
    const matches = await handle.locate(testIdQuery(testId), call);
    if (matches[0] !== undefined && isInViewport(matches[0], viewportHeight)) {
      await actOn(handle, testIdQuery(testId), testId, { kind: 'tap' }, call);
      return;
    }
    await handle.perform(
      rootRef,
      { kind: 'swipe', direction: 'down', distance: 0.65, durationMs: 300, continuation: step > 0 },
      call,
    );
  }
  throw new Error(`scenario card "${testId}" did not become visible within 15 swipes`);
}

async function runLiveTrial(
  root: string,
  platform: Platform,
  deviceId: string,
  bundleId: string,
): Promise<TrialResult> {
  const engineMod = await loadModule(root, 'engine.js');
  const addonMod = await loadModule(root, 'addon.js');
  const nativeDriver = addonMod['nativeDriver'] as () => NativeDriverLike;
  const mobileRuntime = engineMod['mobileRuntime'] as (
    opts: unknown,
    driver: unknown,
  ) => { readonly pool: { sessionFor: (runId: string, slot: number, target: string) => unknown } };
  const buildEngine = engineMod['buildEngine'] as (runtime: unknown) => EngineLike;

  const samples: Record<MetricName, number[]> = {
    'cold-session-start': [],
    'screen-read': [],
    'snapshot-raw': [],
    'locator-resolve': [],
    'keyboard-dismiss-noop': [],
    tap: [],
    'fill-empty': [],
    'fill-long': [],
    'scroll-until-visible': [],
    'toggle-check': [],
    scroll: [],
    back: [],
    teardown: [],
  };

  const ac = new AbortController();
  const makeCall = (timeoutMs = 30_000): EngineCallLike => ({
    signal: ac.signal,
    timeoutMs,
    origin: 'test',
  });

  const time = async <T>(metric: MetricName, fn: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    const out = await fn();
    samples[metric].push(round2(performance.now() - t0));
    return out;
  };

  const cpu0 = process.cpuUsage();
  const wall0 = performance.now();

  const driver = nativeDriver();
  const runtime = mobileRuntime(
    { platform, device: deviceId, app: { bundleId }, transition: 1_500 },
    driver,
  );
  const engine = buildEngine(runtime);

  let worker: WorkerLike | undefined;
  let handle: MobileHandleLike | undefined;

  try {
    await time('cold-session-start', async () => {
      worker = await engine.start({
        getReservedResources: async () => [],
        projectRoot: os.tmpdir(),
        headed: false,
        signal: ac.signal,
        onEvent: () => undefined,
        resource: {
          binding: { deviceId, device: deviceId },
          session: runtime.pool.sessionFor(`bench-${process.pid}`, 0, `${platform}-bench`),
        },
      });
      handle = await worker.launch({ signal: ac.signal, onEvent: () => undefined });
      await handle.openApp({ restart: true }, makeCall(60_000));
    });

    const active = handle!;
    await locateRequired(active, testIdQuery('Login Form'), 'Login Form', makeCall(20_000));

    let rootRef: { readonly id: string } | undefined;
    let viewportHeight = 800;
    for (let i = 0; i < 5; i += 1) {
      const snap = await time('screen-read', () => active.observe({}, makeCall(20_000)));
      rootRef = snap.root.ref;
      if (snap.root.rect !== undefined) viewportHeight = snap.root.rect.height;
    }

    for (let i = 0; i < 5; i += 1) {
      const found = await time('locator-resolve', () => active.locate(testIdQuery('Login Form'), makeCall(20_000)));
      if (found.length === 0) throw new Error('Login Form not matched during locator-resolve');
    }

    for (let i = 0; i < 3; i += 1) {
      await time('keyboard-dismiss-noop', () => active.keyboard.dismiss(makeCall(20_000)));
    }

    await time('tap', () => actOn(active, testIdQuery('Login Form'), 'Login Form', { kind: 'tap' }, makeCall(20_000)));
    await locateRequired(active, testIdQuery('email-input'), 'email-input', makeCall(20_000));

    await time('fill-empty', () =>
      actOn(active, testIdQuery('email-input'), 'email-input', { kind: 'fill', value: 'not-an-email' }, makeCall(20_000)),
    );
    await active.keyboard.dismiss(makeCall(20_000));

    await time('fill-long', () =>
      actOn(active, testIdQuery('email-input'), 'email-input', { kind: 'fill', value: LONG_INPUT }, makeCall(20_000)),
    );
    await active.keyboard.dismiss(makeCall(20_000));

    await time('fill-empty', () =>
      actOn(active, testIdQuery('password-input'), 'password-input', { kind: 'fill', value: 'benchmark123' }, makeCall(20_000)),
    );
    await active.keyboard.dismiss(makeCall(20_000));

    await time('tap', () => actOn(active, testIdQuery('login-button'), 'login-button', { kind: 'tap' }, makeCall(20_000)));
    await locateRequired(active, testIdQuery('error-message'), 'error-message', makeCall(20_000));

    await time('back', () => active.back(makeCall(20_000)));
    await waitGone(active, 'email-input', makeCall(20_000));

    await scrollAndOpenCard(active, 'Tap After Scroll', makeCall(20_000));
    await locateRequired(active, testIdQuery('row-1'), 'row-1', makeCall(20_000));
    const listSnap = await active.observe({}, makeCall(20_000));
    rootRef = listSnap.root.ref;
    if (listSnap.root.rect !== undefined) viewportHeight = listSnap.root.rect.height;

    await time('scroll-until-visible', async () => {
      for (let step = 0; step < 25; step += 1) {
        const matches = await active.locate(testIdQuery('row-30'), makeCall(20_000));
        if (matches[0] !== undefined && isInViewport(matches[0], viewportHeight)) return;
        await active.perform(
          rootRef!,
          { kind: 'swipe', direction: 'down', distance: 0.45, durationMs: 300, continuation: step > 0 },
          makeCall(20_000),
        );
      }
      throw new Error('row-30 did not become visible within 25 swipes');
    });

    await scrollAndOpenCard(active, 'Control Inventory', makeCall(20_000));
    await actOn(active, testIdQuery('tab-toggles'), 'tab-toggles', { kind: 'tap' }, makeCall(20_000));
    const newsletter = roleQuery('checkbox', 'Newsletter');
    await locateRequired(active, newsletter, 'checkbox Newsletter', makeCall(20_000));

    await time('toggle-check', () => actOn(active, newsletter, 'checkbox Newsletter', { kind: 'check' }, makeCall(20_000)));
    await time('toggle-check', () => actOn(active, newsletter, 'checkbox Newsletter', { kind: 'uncheck' }, makeCall(20_000)));

    await time('back', () => active.back(makeCall(20_000)));
    await waitGone(active, 'tab-toggles', makeCall(20_000));

    const homeSnap = await active.observe({}, makeCall(20_000));
    rootRef = homeSnap.root.ref;
    const scrollDirections: readonly ('down' | 'up')[] = ['down', 'up', 'down', 'up'];
    for (const direction of scrollDirections) {
      await time('scroll', () =>
        active.perform(rootRef!, { kind: 'swipe', direction, distance: 0.4, durationMs: 300 }, makeCall(20_000)),
      );
    }

    await time('teardown', async () => {
      await active.closeApp(makeCall(20_000));
      await active.dispose({ signal: ac.signal });
      handle = undefined;
      await worker!.dispose({ signal: ac.signal });
      worker = undefined;
    });

    const rawOpen = await driver.openSession({ platform, deviceId }, { timeoutMs: 30_000, signal: ac.signal });
    if (!rawOpen.ok || rawOpen.value === undefined) {
      throw new Error(`raw openSession failed: ${JSON.stringify(rawOpen.error)}`);
    }
    const rawSession = rawOpen.value;
    try {
      const opened = await rawSession.openApp(
        { bundleId, relaunch: true, arguments: [], environment: {} },
        { timeoutMs: 30_000, signal: ac.signal },
      );
      if (!opened.ok) {
        throw new Error(`raw openApp failed: ${JSON.stringify(opened.error)}`);
      }
      await waitRawReady(rawSession, bundleId, 'Login Form', ac.signal);
      for (let i = 0; i < 5; i += 1) {
        const shot = await time('snapshot-raw', () =>
          rawSession.snapshot({ interactiveOnly: false }, { timeoutMs: 20_000, signal: ac.signal }),
        );
        if (!shot.ok) throw new Error(`raw snapshot failed: ${JSON.stringify(shot.error)}`);
      }
    } catch (error) {
      for (const failure of await closeRaw(rawSession, bundleId, ac.signal)) process.stderr.write(`${failure}\n`);
      throw error;
    }
    const closeFailures = await closeRaw(rawSession, bundleId, ac.signal);
    if (closeFailures.length > 0) throw new Error(closeFailures.join('; '));
  } finally {
    if (handle !== undefined) await handle.dispose({ signal: ac.signal }).catch(() => undefined);
    if (worker !== undefined) await worker.dispose({ signal: ac.signal }).catch(() => undefined);
  }

  const wallMs = performance.now() - wall0;
  const cpu = process.cpuUsage(cpu0);
  const ru = process.resourceUsage();
  const peakRssMb = ru.maxRSS / 1024;

  return {
    samples,
    cpuMs: round2((cpu.user + cpu.system) / 1000),
    peakRssMb: round2(peakRssMb),
    wallMs: round2(wallMs),
  };
}

function buildLargeRawSnapshot(rowCount: number): Record<string, unknown> {
  const nodes: Record<string, unknown>[] = [];
  const push = (node: {
    readonly depth: number;
    readonly role: string;
    readonly label?: string;
    readonly value?: string;
    readonly identifier?: string;
    readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
    readonly scrollable?: boolean;
  }): void => {
    const index = nodes.length;
    nodes.push({
      index,
      depth: node.depth,
      role: node.role,
      ...(node.label === undefined ? {} : { label: node.label }),
      ...(node.value === undefined ? {} : { value: node.value }),
      ...(node.identifier === undefined ? {} : { identifier: node.identifier }),
      rect: node.rect,
      enabled: true,
      selected: false,
      focused: false,
      secure: false,
      hintShowing: false,
      heading: false,
      scrollable: node.scrollable ?? false,
      hiddenAbove: false,
      hiddenBelow: false,
      hittable: true,
      invisible: false,
      onKeyboard: false,
      viewId: index + 1,
    });
  };
  push({ depth: 0, role: 'Application', label: 'Benchmark', rect: { x: 0, y: 0, width: 393, height: 852 } });
  push({ depth: 1, role: 'ScrollView', rect: { x: 0, y: 90, width: 393, height: 700 }, scrollable: true });
  for (let i = 0; i < rowCount; i += 1) {
    const y = 100 + (i % 20) * 34;
    push({ depth: 2, role: 'Cell', identifier: `row-${i}`, rect: { x: 0, y, width: 393, height: 32 } });
    push({ depth: 3, role: 'StaticText', label: `Item Row ${i}`, rect: { x: 16, y: y + 4, width: 160, height: 22 } });
    push({ depth: 3, role: 'Button', label: `Action ${i}`, identifier: `btn-${i}`, rect: { x: 200, y: y + 2, width: 80, height: 28 } });
    push({ depth: 3, role: 'Switch', label: `Toggle ${i}`, value: i % 2 === 0 ? '1' : '0', rect: { x: 290, y: y + 2, width: 51, height: 28 } });
    push({ depth: 3, role: 'CheckBox', label: `Check ${i}`, rect: { x: 350, y: y + 2, width: 28, height: 28 } });
  }
  return {
    appBundleId: 'dev.e2e.benchmark',
    appName: 'Benchmark',
    viewport: { width: 393, height: 852 },
    scale: 3,
    unit: 'pt',
    orientation: 'portrait',
    truncated: false,
    keyboard: { state: 'hidden' },
    nodes,
  };
}

async function runMicroTrial(root: string): Promise<MicroTrialResult> {
  const screenMod = await loadModule(root, 'screen.js');
  const locateMod = await loadModule(root, 'locate.js');
  const readScreen = screenMod['readScreen'] as (capture: unknown, mintId: () => string) => { readonly index: readonly unknown[] };
  const resolveExpression = locateMod['resolveExpression'] as (expr: unknown, index: readonly unknown[], platform: Platform) => readonly unknown[];

  const raw = buildLargeRawSnapshot(120);
  let seq = 0;
  const screen = readScreen({ raw, startedAt: 1, durationMs: 1, action: 1 }, () => `n${(seq += 1)}`);

  const testIdExpr = testIdQuery('btn-99');
  const selectorExpr = { kind: 'custom', type: 'selector', value: 'role=button label="Action 99" enabled=true || role=button id="btn-99"' };
  const filterExpr = {
    kind: 'filter',
    source: { kind: 'query', query: { kind: 'testId', value: { kind: 'string', value: 'row-', exact: false } } },
    hasText: { kind: 'string', value: 'Item Row 99', exact: false },
  };

  for (let i = 0; i < 20; i += 1) {
    resolveExpression(testIdExpr, screen.index, 'android');
    resolveExpression(selectorExpr, screen.index, 'android');
    resolveExpression(filterExpr, screen.index, 'android');
  }

  const samples: Record<MicroMetricName, number[]> = {
    'locate-testId-600': [],
    'locate-selector-600': [],
    'locate-filter-hasText-600': [],
  };
  const cpu0 = process.cpuUsage();

  const measureBatch = (name: MicroMetricName, iterations: number, expr: unknown): void => {
    const t0 = performance.now();
    let hits = 0;
    for (let i = 0; i < iterations; i += 1) {
      hits += resolveExpression(expr, screen.index, 'android').length;
    }
    if (hits !== iterations) throw new Error(`${name}: expected ${iterations} hits, got ${hits}`);
    samples[name].push(round2(performance.now() - t0));
  };

  for (let rep = 0; rep < 5; rep += 1) {
    measureBatch('locate-testId-600', 500, testIdExpr);
    measureBatch('locate-selector-600', 500, selectorExpr);
    measureBatch('locate-filter-hasText-600', 200, filterExpr);
  }

  const cpu = process.cpuUsage(cpu0);
  const ru = process.resourceUsage();
  return {
    samples,
    cpuMs: round2((cpu.user + cpu.system) / 1000),
    peakRssMb: round2(ru.maxRSS / 1024),
  };
}

function runSubprocessTrial(
  root: string,
  platform: Platform,
  deviceId: string,
  bundleId: string,
): TrialResult {
  const script = path.resolve(import.meta.filename);
  const out = execFileSync(
    process.execPath,
    [script, '--worker', '--root', root, '--platform', platform, '--device', deviceId, '--app', bundleId],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const lines = out.trim().split('\n');
  return JSON.parse(lines.at(-1) ?? '{}') as TrialResult;
}

function runMicroSubprocess(root: string): MicroTrialResult {
  const script = path.resolve(import.meta.filename);
  const out = execFileSync(
    process.execPath,
    [script, '--worker', '--micro', '--root', root],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const lines = out.trim().split('\n');
  return JSON.parse(lines.at(-1) ?? '{}') as MicroTrialResult;
}

function formatDelta(before: number, after: number): string {
  if (before === 0) return '0.0%';
  const pct = ((after - before) / before) * 100;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

function formatCompareTable(platform: Platform, deviceId: string, before: BenchmarkSummary, after: BenchmarkSummary): string {
  const rows: string[] = [
    `### ${platform} (${deviceId})`,
    '',
    '| Operation | Before p50 (ms) | After p50 (ms) | Delta p50 | Before p95 (ms) | After p95 (ms) | Delta p95 | n |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const name of METRICS) {
    const b = before.metrics[name];
    const a = after.metrics[name];
    rows.push(
      `| ${name} | ${b.p50.toFixed(1)} | ${a.p50.toFixed(1)} | ${formatDelta(b.p50, a.p50)} | ${b.p95.toFixed(1)} | ${a.p95.toFixed(1)} | ${formatDelta(b.p95, a.p95)} | ${a.n} |`,
    );
  }
  rows.push(
    `| **Host CPU / round** | ${before.cpuMs.p50.toFixed(1)} | ${after.cpuMs.p50.toFixed(1)} | ${formatDelta(before.cpuMs.p50, after.cpuMs.p50)} | ${before.cpuMs.p95.toFixed(1)} | ${after.cpuMs.p95.toFixed(1)} | ${formatDelta(before.cpuMs.p95, after.cpuMs.p95)} | ${after.cpuMs.n} |`,
  );
  rows.push(
    `| **Peak RSS (MB)** | ${before.peakRssMb.p50.toFixed(1)} | ${after.peakRssMb.p50.toFixed(1)} | ${formatDelta(before.peakRssMb.p50, after.peakRssMb.p50)} | ${before.peakRssMb.p95.toFixed(1)} | ${after.peakRssMb.p95.toFixed(1)} | ${formatDelta(before.peakRssMb.p95, after.peakRssMb.p95)} | ${after.peakRssMb.n} |`,
  );
  rows.push(
    `| **Total round wall (ms)** | ${before.wallMs.p50.toFixed(1)} | ${after.wallMs.p50.toFixed(1)} | ${formatDelta(before.wallMs.p50, after.wallMs.p50)} | ${before.wallMs.p95.toFixed(1)} | ${after.wallMs.p95.toFixed(1)} | ${formatDelta(before.wallMs.p95, after.wallMs.p95)} | ${after.wallMs.n} |`,
  );
  return rows.join('\n');
}

function formatMicroCompareTable(before: MicroSummary, after: MicroSummary): string {
  const rows: string[] = [
    '### Host large-tree locator microbench (600 nodes)',
    '',
    '| Scenario | Before p50 (ms) | After p50 (ms) | Delta p50 | Before p95 (ms) | After p95 (ms) | Delta p95 | n |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const name of MICRO_METRICS) {
    const b = before.metrics[name];
    const a = after.metrics[name];
    rows.push(
      `| ${name} | ${b.p50.toFixed(1)} | ${a.p50.toFixed(1)} | ${formatDelta(b.p50, a.p50)} | ${b.p95.toFixed(1)} | ${a.p95.toFixed(1)} | ${formatDelta(b.p95, a.p95)} | ${a.n} |`,
    );
  }
  return rows.join('\n');
}

const { values } = parseArgs({
  options: {
    worker: { type: 'boolean', default: false },
    micro: { type: 'boolean', default: false },
    root: { type: 'string', default: REPO_ROOT },
    compare: { type: 'string' },
    platform: { type: 'string' },
    device: { type: 'string' },
    app: { type: 'string', default: 'dev.e2e.benchmark' },
    rounds: { type: 'string', default: '5' },
    'pause-ms': { type: 'string', default: '500' },
    json: { type: 'boolean', default: false },
  },
});

const root = path.resolve(values.root);
const compareRoot = values.compare === undefined ? undefined : path.resolve(values.compare);
const rounds = Number(values.rounds);
if (!Number.isInteger(rounds) || rounds < 1) {
  throw new Error(`--rounds must be a positive integer, got ${values.rounds}`);
}
const pauseMs = Number(values['pause-ms']);
if (!Number.isFinite(pauseMs) || pauseMs < 0) {
  throw new Error(`--pause-ms must be a non-negative number, got ${values['pause-ms']}`);
}

if (values.micro) {
  if (values.worker) {
    const result = await runMicroTrial(root);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(0);
  }
  if (compareRoot === undefined) {
    const trials: MicroTrialResult[] = [];
    for (let i = 0; i < rounds; i += 1) trials.push(runMicroSubprocess(root));
    process.stdout.write(`${JSON.stringify({ rounds, summary: summarizeMicroTrials(trials) }, null, 2)}\n`);
  } else {
    const beforeTrials: MicroTrialResult[] = [];
    const afterTrials: MicroTrialResult[] = [];
    for (let i = 0; i < rounds; i += 1) {
      if (i % 2 === 0) {
        beforeTrials.push(runMicroSubprocess(compareRoot));
        afterTrials.push(runMicroSubprocess(root));
      } else {
        afterTrials.push(runMicroSubprocess(root));
        beforeTrials.push(runMicroSubprocess(compareRoot));
      }
    }
    const before = summarizeMicroTrials(beforeTrials);
    const after = summarizeMicroTrials(afterTrials);
    if (values.json) {
      process.stdout.write(`${JSON.stringify({ rounds, before, after }, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatMicroCompareTable(before, after)}\n`);
    }
  }
  process.exit(0);
}

const platform = values.platform as Platform | undefined;
if (platform !== 'ios' && platform !== 'android') {
  throw new Error('--platform must be "ios" or "android"');
}
const deviceId = values.device;
if (deviceId === undefined || deviceId.trim() === '') {
  throw new Error('--device is required (simulator UDID or Android serial)');
}

if (values.worker) {
  const result = await runLiveTrial(root, platform, deviceId, values.app);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(0);
}

if (compareRoot === undefined) {
  const trials: TrialResult[] = [];
  for (let i = 0; i < rounds; i += 1) {
    if (i > 0 && pauseMs > 0) await sleepMs(pauseMs);
    trials.push(runSubprocessTrial(root, platform, deviceId, values.app));
  }
  const summary = summarizeTrials(trials);
  process.stdout.write(
    `${JSON.stringify({ platform, deviceId, app: values.app, rounds, node: process.version, loadAvg: os.loadavg().map(round2), summary }, null, 2)}\n`,
  );
} else {
  const beforeTrials: TrialResult[] = [];
  const afterTrials: TrialResult[] = [];
  for (let i = 0; i < rounds; i += 1) {
    if (i > 0 && pauseMs > 0) await sleepMs(pauseMs);
    if (i % 2 === 0) {
      beforeTrials.push(runSubprocessTrial(compareRoot, platform, deviceId, values.app));
      if (pauseMs > 0) await sleepMs(pauseMs);
      afterTrials.push(runSubprocessTrial(root, platform, deviceId, values.app));
    } else {
      afterTrials.push(runSubprocessTrial(root, platform, deviceId, values.app));
      if (pauseMs > 0) await sleepMs(pauseMs);
      beforeTrials.push(runSubprocessTrial(compareRoot, platform, deviceId, values.app));
    }
  }
  const before = summarizeTrials(beforeTrials);
  const after = summarizeTrials(afterTrials);
  if (values.json) {
    process.stdout.write(
      `${JSON.stringify({ platform, deviceId, app: values.app, rounds, node: process.version, loadAvg: os.loadavg().map(round2), before, after }, null, 2)}\n`,
    );
  } else {
    process.stdout.write(`${formatCompareTable(platform, deviceId, before, after)}\n`);
  }
}
