import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

interface RawNodeFixture {
  readonly index: number;
  readonly depth: number;
  readonly role: string;
  readonly label?: string;
  readonly value?: string;
  readonly identifier?: string;
  readonly bundleId?: string;
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly enabled: boolean;
  readonly selected: boolean;
  readonly focused: boolean;
  readonly secure: boolean;
  readonly hintShowing: boolean;
  readonly heading: boolean;
  readonly scrollable: boolean;
  readonly hiddenAbove: boolean;
  readonly hiddenBelow: boolean;
  readonly hittable: boolean;
  readonly invisible: boolean;
  readonly onKeyboard: boolean;
  readonly viewId: number;
}

interface RawSnapshotFixture {
  readonly appBundleId: string;
  readonly appName: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly scale: number;
  readonly unit: 'pt';
  readonly orientation: 'portrait';
  readonly truncated: boolean;
  readonly keyboard: { readonly state: 'hidden' };
  readonly nodes: readonly RawNodeFixture[];
}

interface TrialMetrics {
  readonly wallMs: number;
  readonly cpuMs: number;
  readonly userMs: number;
  readonly sysMs: number;
  readonly peakRssMb: number;
  readonly childProcesses: number;
  readonly check: number;
}

interface SummaryStat {
  readonly median: number;
  readonly min: number;
  readonly max: number;
}

interface SuiteSummary {
  readonly wallMs: SummaryStat;
  readonly cpuMs: SummaryStat;
  readonly peakRssMb: SummaryStat;
  readonly childProcesses: number;
  readonly check: number;
}

interface CompareSuiteSummary {
  readonly wallMs: ComparisonStat;
  readonly cpuMs: ComparisonStat;
  readonly peakRssMb: ComparisonStat;
  readonly check: number;
}

interface ComparisonStat {
  readonly before: SummaryStat;
  readonly after: SummaryStat;
  readonly deltaPct: number;
}

type SuiteName = 'observe-alert' | 'observe-normal' | 'readScreen' | 'screenshot' | 'state-codec' | 'state-validate-ios';

const ALL_SUITES: readonly SuiteName[] = [
  'observe-alert',
  'observe-normal',
  'readScreen',
  'screenshot',
  'state-codec',
  'state-validate-ios',
];

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function childProcessCount(): number {
  const result = spawnSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' });
  return (result.stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '').length;
}

function buildRawSnapshot(rowCount: number, withAlert: boolean): RawSnapshotFixture {
  const nodes: RawNodeFixture[] = [];
  const push = (node: {
    readonly depth: number;
    readonly role: string;
    readonly label?: string;
    readonly value?: string;
    readonly identifier?: string;
    readonly bundleId?: string;
    readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
    readonly hittable?: boolean;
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
      ...(node.bundleId === undefined ? {} : { bundleId: node.bundleId }),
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
      hittable: node.hittable ?? !withAlert,
      invisible: false,
      onKeyboard: false,
      viewId: index + 1,
    });
  };
  push({ depth: 0, role: 'Application', label: 'Benchmark', rect: { x: 0, y: 0, width: 393, height: 852 }, hittable: true });
  push({ depth: 1, role: 'ScrollView', rect: { x: 0, y: 90, width: 393, height: 700 }, scrollable: true, hittable: true });
  for (let i = 0; i < rowCount; i += 1) {
    const y = 100 + (i % 20) * 34;
    push({ depth: 2, role: 'Cell', identifier: `row-${i}`, rect: { x: 0, y, width: 393, height: 32 } });
    push({ depth: 3, role: 'StaticText', label: `Item Row ${i}`, rect: { x: 16, y: y + 4, width: 160, height: 22 } });
    push({ depth: 3, role: 'Button', label: `Action ${i}`, identifier: `btn-${i}`, rect: { x: 200, y: y + 2, width: 80, height: 28 } });
    push({ depth: 3, role: 'Switch', label: `Toggle ${i}`, value: i % 2 === 0 ? '1' : '0', rect: { x: 290, y: y + 2, width: 51, height: 28 } });
    push({ depth: 3, role: 'CheckBox', label: `Check ${i}`, rect: { x: 350, y: y + 2, width: 28, height: 28 } });
  }
  if (withAlert) {
    push({ depth: 1, role: 'Alert', bundleId: 'com.apple.springboard', label: 'Allow Notifications?', rect: { x: 40, y: 300, width: 313, height: 180 }, hittable: true });
    push({ depth: 2, role: 'StaticText', bundleId: 'com.apple.springboard', label: 'Allow Notifications?', rect: { x: 56, y: 320, width: 280, height: 30 }, hittable: true });
    push({ depth: 2, role: 'Button', bundleId: 'com.apple.springboard', label: 'Allow', rect: { x: 196, y: 430, width: 140, height: 40 }, hittable: true });
    push({ depth: 2, role: 'Button', bundleId: 'com.apple.springboard', label: 'Dont Allow', rect: { x: 56, y: 430, width: 140, height: 40 }, hittable: true });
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

function makeFakeDriver(raw: RawSnapshotFixture): Record<string, unknown> {
  const ok = <T>(value: T): Promise<{ readonly ok: true; readonly value: T }> => Promise.resolve({ ok: true, value });
  const device = { id: 'SIM-BENCH-1', name: 'Bench Sim', platform: 'ios', kind: 'simulator', state: 'booted', backend: 'ios_sim', osVersion: '26.2' };
  const session = {
    session: { sessionId: 's1', device, unit: 'points', scale: 3 },
    close: () => ok(null),
    openApp: () => ok({ bundleId: 'dev.e2e.benchmark', name: 'Benchmark' }),
    closeApp: () => ok(null),
    foregroundApp: () => ok({ bundleId: 'dev.e2e.benchmark', name: 'Benchmark' }),
    snapshot: () => ok(raw),
    settle: () => ok({ settled: true }),
  };
  return {
    listDevices: () => ok({ devices: [device], warnings: [] }),
    bootDevice: () => ok(device),
    reserveDevice: () => ok(null),
    releaseDevice: () => ({ ok: true, value: null }),
    doctor: () => ok({ platform: 'ios', ok: true, checks: [] }),
    openSession: () => ok(session),
  };
}

function loadModule(root: string, rel: string): Promise<Record<string, unknown>> {
  return import(pathToFileURL(path.join(root, 'packages/mobile-experimental/dist', rel)).href) as Promise<Record<string, unknown>>;
}

function runGc(): void {
  const maybeGc = (globalThis as { gc?: () => void }).gc;
  maybeGc?.();
}

async function runWorkerSuite(root: string, suite: SuiteName): Promise<TrialMetrics> {
  const rawAlert = buildRawSnapshot(120, true);
  const rawNormal = buildRawSnapshot(120, false);

  if (suite === 'observe-alert' || suite === 'observe-normal') {
    const engineMod = await loadModule(root, 'engine.js');
    const mobileRuntime = engineMod['mobileRuntime'] as (opts: unknown, driver: unknown) => { pool: { sessionFor: (a: string, b: number, c: string) => unknown } };
    const buildEngine = engineMod['buildEngine'] as (rt: unknown) => {
      start: (opts: unknown) => Promise<{
        launch: (opts: unknown) => Promise<{
          openApp: (opts: unknown, call: unknown) => Promise<void>;
          observe: (opts: unknown, call: unknown) => Promise<{ root: { children?: readonly unknown[] } }>;
          closeApp: (call: unknown) => Promise<void>;
        }>;
        dispose: (opts: unknown) => Promise<void>;
      }>;
    };
    const runtime = mobileRuntime(
      { platform: 'ios', device: 'SIM-BENCH-1', app: { bundleId: 'dev.e2e.benchmark' } },
      makeFakeDriver(suite === 'observe-alert' ? rawAlert : rawNormal),
    );
    const engine = buildEngine(runtime);
    const ac = new AbortController();
    const op = { signal: ac.signal, timeoutMs: 30_000, origin: 'agent' };
    const worker = await engine.start({
      getReservedResources: async () => [],
      projectRoot: os.tmpdir(),
      headed: false,
      signal: ac.signal,
      onEvent: () => undefined,
      resource: { binding: { deviceId: 'SIM-BENCH-1', device: 'SIM-BENCH-1' }, session: runtime.pool.sessionFor('bench-1', 0, 'ios') },
    });
    const handle = await worker.launch({ signal: ac.signal, onEvent: () => undefined });
    await handle.openApp({}, op);
    for (let i = 0; i < 5; i += 1) await handle.observe({}, op);
    runGc();
    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    let count = 0;
    for (let i = 0; i < 100; i += 1) {
      const snap = await handle.observe({}, op);
      count += snap.root.children?.length ?? 0;
    }
    const wallMs = performance.now() - t0;
    const cpu = process.cpuUsage(cpu0);
    const ru = process.resourceUsage();
    await handle.closeApp(op);
    await worker.dispose({ signal: ac.signal });
    return {
      wallMs,
      cpuMs: (cpu.user + cpu.system) / 1000,
      userMs: cpu.user / 1000,
      sysMs: cpu.system / 1000,
      peakRssMb: ru.maxRSS / 1024,
      childProcesses: childProcessCount(),
      check: count,
    };
  }

  if (suite === 'readScreen') {
    const screenMod = await loadModule(root, 'screen.js');
    const readScreen = screenMod['readScreen'] as (capture: unknown, mintId: () => string) => { index: readonly unknown[] };
    for (let i = 0; i < 10; i += 1) readScreen({ raw: rawNormal, startedAt: i, durationMs: 1, action: i }, () => `w-${i}`);
    runGc();
    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    let nodes = 0;
    let id = 0;
    for (let i = 0; i < 200; i += 1) {
      const screen = readScreen({ raw: rawNormal, startedAt: i, durationMs: 1, action: i }, () => `r-${(id += 1)}`);
      nodes += screen.index.length;
    }
    const wallMs = performance.now() - t0;
    const cpu = process.cpuUsage(cpu0);
    const ru = process.resourceUsage();
    return {
      wallMs,
      cpuMs: (cpu.user + cpu.system) / 1000,
      userMs: cpu.user / 1000,
      sysMs: cpu.system / 1000,
      peakRssMb: ru.maxRSS / 1024,
      childProcesses: childProcessCount(),
      check: nodes,
    };
  }

  if (suite === 'screenshot') {
    const shotsMod = await loadModule(root, 'surface-screenshots.js');
    type Pixels = (screen: unknown, comparable: boolean, op: unknown, budget: unknown) => Promise<{ data: Uint8Array }>;
    type Image = (op: unknown, budget: unknown) => Promise<Blob>;
    const screenshotPixels = shotsMod['screenshotPixels'] as ((link: unknown, platform: string, ...rest: Parameters<Pixels>) => ReturnType<Pixels>) | undefined;
    const screenshotImage = shotsMod['screenshotImage'] as ((link: unknown, ...rest: Parameters<Image>) => ReturnType<Image>) | undefined;
    const SurfaceScreenshots = shotsMod['SurfaceScreenshots'] as (new (opts: unknown, link: unknown) => { pixels: Pixels; image: Image }) | undefined;
    const payload = Buffer.alloc(3 * 1024 * 1024, 0x5a);
    const fakeLink = {
      where: 'ios',
      requireDriver: () => ({
        screenshot: () => Promise.resolve({ ok: true, value: { data: payload, width: 1206, height: 2622, scale: 3 } }),
      }),
    };
    const op = { signal: new AbortController().signal };
    const budget = { read: async (fn: (call: unknown) => Promise<{ value: unknown }>) => (await fn({ timeoutMs: 5000 })).value };
    const screen = { capture: { raw: { scale: 3 } } };
    let pixels: Pixels;
    let image: Image;
    if (screenshotPixels !== undefined && screenshotImage !== undefined) {
      pixels = (...rest) => screenshotPixels(fakeLink, 'ios', ...rest);
      image = (...rest) => screenshotImage(fakeLink, ...rest);
    } else if (SurfaceScreenshots !== undefined) {
      const shots = new SurfaceScreenshots({ platform: 'ios' }, fakeLink);
      pixels = (...rest) => shots.pixels(...rest);
      image = (...rest) => shots.image(...rest);
    } else {
      throw new Error(`surface-screenshots.js in ${root} exports neither screenshotPixels/screenshotImage nor SurfaceScreenshots`);
    }
    await pixels(screen, false, op, budget);
    runGc();
    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    let total = 0;
    for (let i = 0; i < 60; i += 1) {
      const px = await pixels(screen, false, op, budget);
      total += px.data.byteLength;
      const blob = await image(op, budget);
      total += blob.size;
    }
    const wallMs = performance.now() - t0;
    const cpu = process.cpuUsage(cpu0);
    const ru = process.resourceUsage();
    return {
      wallMs,
      cpuMs: (cpu.user + cpu.system) / 1000,
      userMs: cpu.user / 1000,
      sysMs: cpu.system / 1000,
      peakRssMb: ru.maxRSS / 1024,
      childProcesses: childProcessCount(),
      check: total,
    };
  }

  if (suite === 'state-codec') {
    const codecMod = await loadModule(root, 'state/codec.js');
    const packMobileStateBlob = codecMod['packMobileStateBlob'] as (meta: unknown, files: readonly { path: string; data: Buffer }[]) => Promise<unknown>;
    const unpackMobileStateBlob = codecMod['unpackMobileStateBlob'] as (blob: unknown) => Promise<{ files: Map<string, Buffer> }>;
    const bigBuf = Buffer.alloc(16 * 1024 * 1024);
    for (let i = 0; i < bigBuf.length; i += 4096) bigBuf.writeUInt32LE(i, i);
    const files = [
      { path: 'data/app.db', data: bigBuf },
      { path: 'prefs/settings.plist', data: Buffer.from('<plist><dict></dict></plist>') },
    ];
    runGc();
    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    let bytes = 0;
    for (let i = 0; i < 3; i += 1) {
      const packed = await packMobileStateBlob({ platform: 'ios', appId: 'dev.e2e.benchmark' }, files);
      const unpacked = await unpackMobileStateBlob(packed);
      for (const buf of unpacked.files.values()) bytes += buf.byteLength;
    }
    const wallMs = performance.now() - t0;
    const cpu = process.cpuUsage(cpu0);
    const ru = process.resourceUsage();
    return {
      wallMs,
      cpuMs: (cpu.user + cpu.system) / 1000,
      userMs: cpu.user / 1000,
      sysMs: cpu.system / 1000,
      peakRssMb: ru.maxRSS / 1024,
      childProcesses: childProcessCount(),
      check: bytes,
    };
  }

  const archiveMod = await loadModule(root, 'state/archive.js');
  const validateTarBuffer = archiveMod['validateTarBuffer'] as (buf: Buffer, opts: unknown) => Promise<Buffer>;
  const tarMod = (await import(pathToFileURL(path.join(root, 'packages/mobile-experimental/node_modules/tar/dist/esm/index.js')).href)) as {
    create: (opts: unknown, entries: readonly unknown[]) => ReadableStream<Uint8Array>;
    WriteEntry: new (header: unknown, body: Buffer) => unknown;
  };
  const entries = Array.from({ length: 8 }, (_, index) => new tarMod.WriteEntry({ path: `Documents/file-${index}.bin`, type: 'File', mode: 0o600 }, Buffer.alloc(4 * 1024 * 1024, index + 1)));
  const tarBuf = Buffer.from(await new Response(tarMod.create({ portable: true }, entries)).arrayBuffer());
  runGc();
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  let bytes = 0;
  for (let i = 0; i < 5; i += 1) {
    const out = await validateTarBuffer(tarBuf, { extractor: 'node-tar', caseInsensitive: true });
    bytes += out.byteLength;
  }
  const wallMs = performance.now() - t0;
  const cpu = process.cpuUsage(cpu0);
  const ru = process.resourceUsage();
  return {
    wallMs,
    cpuMs: (cpu.user + cpu.system) / 1000,
    userMs: cpu.user / 1000,
    sysMs: cpu.system / 1000,
    peakRssMb: ru.maxRSS / 1024,
    childProcesses: childProcessCount(),
    check: bytes,
  };
}

interface LivePhase {
  readonly name: string;
  readonly wallMs: number;
  readonly cpuMs: number;
  readonly peakRssMb: number;
  readonly children: number;
  readonly detail: Record<string, unknown>;
}

async function runLiveIos(root: string, udid: string): Promise<readonly LivePhase[]> {
  const addonMod = await loadModule(root, 'addon.js');
  const nativeDriver = addonMod['nativeDriver'] as () => {
    bootDevice: (platform: string, id: string, call: unknown) => Promise<{ ok: boolean; value?: unknown; error?: unknown }>;
    openSession: (cfg: unknown, call: unknown) => Promise<{
      ok: boolean;
      value?: {
        session: { sessionId: string; device: { name: string } };
        openApp: (params: unknown, call: unknown) => Promise<{ ok: boolean; value?: unknown; error?: unknown }>;
        settle: (params: unknown, call: unknown) => Promise<{ ok: boolean; value?: { settled: boolean }; error?: unknown }>;
        snapshot: (params: unknown, call: unknown) => Promise<{ ok: boolean; value?: { nodes: readonly unknown[] }; error?: unknown }>;
        screenshot: (params: unknown, call: unknown) => Promise<{ ok: boolean; value?: { data: Buffer; width: number; height: number }; error?: unknown }>;
        startVideo: (params: unknown, call: unknown) => Promise<{ ok: boolean; value?: unknown; error?: unknown }>;
        stopVideo: (call: unknown) => Promise<{ ok: boolean; value?: { durationMs: number }; error?: unknown }>;
        close: (call: unknown) => Promise<{ ok: boolean; value?: unknown; error?: unknown }>;
      };
      error?: unknown;
    }>;
  };
  const ac = new AbortController();
  const call = (timeoutMs = 30_000) => ({ timeoutMs, signal: ac.signal });
  const unwrap = <T>(env: { ok: boolean; value?: T; error?: unknown }, label: string): T => {
    if (!env.ok) throw new Error(`${label} failed: ${JSON.stringify(env.error)}`);
    return env.value as T;
  };
  const driver = nativeDriver();
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'e2e-live-ios-bench-'));
  const videoPath = path.join(tmpDir, 'session.mp4');
  let openSession: Awaited<ReturnType<typeof driver.openSession>>['value'];

  const phase = async (name: string, fn: () => Promise<Record<string, unknown>>): Promise<LivePhase> => {
    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    const detail = await fn();
    const wallMs = performance.now() - t0;
    const cpu = process.cpuUsage(cpu0);
    const ru = process.resourceUsage();
    return {
      name,
      wallMs: Number(wallMs.toFixed(2)),
      cpuMs: Number(((cpu.user + cpu.system) / 1000).toFixed(2)),
      peakRssMb: Number((ru.maxRSS / 1024).toFixed(2)),
      children: childProcessCount(),
      detail,
    };
  };

  try {
    const phases: LivePhase[] = [];
    phases.push(
      await phase('boot-and-open-session', async () => {
        unwrap(await driver.bootDevice('ios', udid, call(120_000)), 'bootDevice');
        openSession = unwrap(await driver.openSession({ platform: 'ios', deviceId: udid }, call(60_000)), 'openSession');
        unwrap(await openSession.openApp({ bundleId: 'com.apple.Preferences', relaunch: true, arguments: [], environment: {} }, call(30_000)), 'openApp');
        unwrap(await openSession.settle({ quietMs: 300, timeoutMs: 3000 }, call(10_000)), 'settle');
        return { device: openSession.session.device.name };
      }),
    );
    const session = openSession!;
    phases.push(
      await phase('idle-between-commands-3s', async () => {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        return { idleMs: 3000 };
      }),
    );
    for (let i = 0; i < 2; i += 1) unwrap(await session.snapshot({ interactiveOnly: false }, call()), 'warm-snapshot');
    phases.push(
      await phase('snapshot-normal-x20', async () => {
        let totalNodes = 0;
        for (let i = 0; i < 20; i += 1) totalNodes += unwrap(await session.snapshot({ interactiveOnly: false }, call()), 'snapshot').nodes.length;
        return { totalNodes };
      }),
    );
    for (let i = 0; i < 2; i += 1) unwrap(await session.screenshot({ normalizeStatusBar: false }, call()), 'warm-shot');
    phases.push(
      await phase('screenshot-portrait-x15', async () => {
        let totalBytes = 0;
        for (let i = 0; i < 15; i += 1) totalBytes += unwrap(await session.screenshot({ normalizeStatusBar: false }, call()), 'screenshot').data.byteLength;
        return { avgKb: Number((totalBytes / 15 / 1024).toFixed(1)) };
      }),
    );
    phases.push(
      await phase('video-record-idle-2s', async () => {
        unwrap(await session.startVideo({ path: videoPath, showTouches: true }, call()), 'startVideo');
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const stopped = unwrap(await session.stopVideo(call()), 'stopVideo');
        return { durationMs: Math.round(stopped.durationMs), sizeKb: Number((statSync(videoPath).size / 1024).toFixed(1)) };
      }),
    );
    phases.push(
      await phase('close-session', async () => {
        unwrap(await session.close(call()), 'closeSession');
        openSession = undefined;
        return { closed: true };
      }),
    );
    return phases;
  } finally {
    if (openSession !== undefined) await openSession.close(call(5000)).catch(() => undefined);
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function summarize(values: readonly number[]): SummaryStat {
  const sorted = [...values].toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return {
    median: Number(median.toFixed(2)),
    min: Number(sorted[0]!.toFixed(2)),
    max: Number(sorted[sorted.length - 1]!.toFixed(2)),
  };
}

function runSubprocessTrial(root: string, suite: SuiteName): TrialMetrics {
  const script = path.resolve(import.meta.filename);
  const out = execFileSync(process.execPath, ['--expose-gc', script, '--worker', '--root', root, '--suite', suite], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return JSON.parse(out.trim().split('\n').at(-1) ?? '{}') as TrialMetrics;
}

function compareMetric(before: SummaryStat, after: SummaryStat): ComparisonStat {
  const deltaPct = before.median === 0 ? 0 : ((after.median - before.median) / before.median) * 100;
  return { before, after, deltaPct: Number(deltaPct.toFixed(1)) };
}

const { values } = parseArgs({
  options: {
    worker: { type: 'boolean', default: false },
    root: { type: 'string', default: REPO_ROOT },
    compare: { type: 'string' },
    suite: { type: 'string', default: 'all' },
    trials: { type: 'string', default: '5' },
    'live-ios-udid': { type: 'string' },
  },
});

if (values.worker) {
  const suite = values.suite as SuiteName;
  const metrics = await runWorkerSuite(path.resolve(values.root), suite);
  process.stdout.write(`${JSON.stringify(metrics)}\n`);
  process.exit(0);
}

if (values['live-ios-udid'] !== undefined) {
  const phases = await runLiveIos(path.resolve(values.root), values['live-ios-udid']);
  process.stdout.write(
    `${JSON.stringify({ platform: `${process.platform}-${process.arch}`, node: process.version, udid: values['live-ios-udid'], loadAvg: os.loadavg().map((n) => Number(n.toFixed(2))), phases }, null, 2)}\n`,
  );
  process.exit(0);
}

const trials = Number(values.trials);
if (!Number.isInteger(trials) || trials < 1) {
  throw new Error(`--trials must be a positive integer, got ${values.trials}`);
}
const selected: readonly SuiteName[] =
  values.suite === 'all'
    ? ALL_SUITES
    : ALL_SUITES.filter((name) => name === values.suite);
if (selected.length === 0) {
  throw new Error(`--suite must be "all" or one of: ${ALL_SUITES.join(', ')}`);
}

const root = path.resolve(values.root);
const compareRoot = values.compare === undefined ? undefined : path.resolve(values.compare);

function assertConsistentCheck(suite: SuiteName, runs: readonly TrialMetrics[], expected?: number): number {
  const first = expected ?? runs[0]!.check;
  if (first <= 0) throw new Error(`${suite}: expected positive workload check count, got ${first}`);
  for (const run of runs) {
    if (run.check !== first) throw new Error(`${suite}: workload check mismatch (${run.check} !== ${first})`);
  }
  return first;
}

if (compareRoot === undefined) {
  const report: Record<string, SuiteSummary> = {};
  for (const suite of selected) {
    runSubprocessTrial(root, suite);
    const runs: TrialMetrics[] = [];
    for (let i = 0; i < trials; i += 1) runs.push(runSubprocessTrial(root, suite));
    const check = assertConsistentCheck(suite, runs);
    report[suite] = {
      wallMs: summarize(runs.map((r) => r.wallMs)),
      cpuMs: summarize(runs.map((r) => r.cpuMs)),
      peakRssMb: summarize(runs.map((r) => r.peakRssMb)),
      childProcesses: Math.max(...runs.map((r) => r.childProcesses)),
      check,
    };
  }
  process.stdout.write(
    `${JSON.stringify({ platform: `${process.platform}-${process.arch}`, node: process.version, trials, loadAvg: os.loadavg().map((n) => Number(n.toFixed(2))), report }, null, 2)}\n`,
  );
} else {
  const report: Record<string, CompareSuiteSummary> = {};
  for (const suite of selected) {
    runSubprocessTrial(compareRoot, suite);
    runSubprocessTrial(root, suite);
    const before: TrialMetrics[] = [];
    const after: TrialMetrics[] = [];
    for (let i = 0; i < trials; i += 1) {
      if (i % 2 === 0) {
        before.push(runSubprocessTrial(compareRoot, suite));
        after.push(runSubprocessTrial(root, suite));
      } else {
        after.push(runSubprocessTrial(root, suite));
        before.push(runSubprocessTrial(compareRoot, suite));
      }
    }
    const check = assertConsistentCheck(suite, before);
    assertConsistentCheck(suite, after, check);
    report[suite] = {
      wallMs: compareMetric(summarize(before.map((r) => r.wallMs)), summarize(after.map((r) => r.wallMs))),
      cpuMs: compareMetric(summarize(before.map((r) => r.cpuMs)), summarize(after.map((r) => r.cpuMs))),
      peakRssMb: compareMetric(summarize(before.map((r) => r.peakRssMb)), summarize(after.map((r) => r.peakRssMb))),
      check,
    };
  }
  process.stdout.write(
    `${JSON.stringify({ platform: `${process.platform}-${process.arch}`, node: process.version, trials, loadAvg: os.loadavg().map((n) => Number(n.toFixed(2))), report }, null, 2)}\n`,
  );
}
