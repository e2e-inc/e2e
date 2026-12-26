import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer, request, type IncomingHttpHeaders, type RequestListener } from 'node:http';
import { connect, createServer as createTcpServer, type Socket } from 'node:net';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { existsSync, openAsBlob } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import {
  defineEngine,
  EngineError,
  TestError,
  isTimeoutReason,
  type Engine,
  type EngineEvent,
  type EngineLaunchOptions,
  type EngineSessionHandle,
  type EngineStartOptions,
} from '@e2e-dev/core/engine';
import { afterEach, expect, it, vi } from 'vitest';
import { remote, serveEngine, type EngineHost } from '../../src/index.ts';
import type { SessionChannel, SessionFiles } from '../../src/channel.ts';

let hostFiles: SessionFiles;
let runnerFiles: SessionFiles;
let hostChannel: SessionChannel;
let runnerChannel: SessionChannel;
vi.mock('../../src/extension/index.ts', async (original) => ({
  ...(await original<typeof import('../../src/extension/index.ts')>()),
  exportExtension: async ({ channel, files }: { channel: SessionChannel; files: SessionFiles }) => {
    hostFiles = files;
    hostChannel = channel;
  },
  importExtension: async ({ channel, files }: { channel: SessionChannel; files: SessionFiles }) => {
    runnerFiles = files;
    runnerChannel = channel;
  },
}));

const token = 'loopback-test-credential';
const signal = new AbortController().signal;
const input = { projectRoot: '.', headed: false, signal, onEvent: () => {} };
const call = { signal, origin: 'agent', screenId: 'popup', timeoutMs: 1234 } as const;
const provision = { ...input, runId: 'suite', targetName: 'test', demand: 1 };
const hosts: EngineHost[] = [];
const hostOptions: unknown[] = [];
const hostAppPath = () => (hostOptions.at(-1) as { app?: { appPath?: string } } | undefined)?.app?.appPath;
async function stranger<T>(act: () => Promise<T>, named?: string): Promise<T> {
  const own = process.env['E2E_REMOTE_RUN'];
  if (named === undefined) delete process.env['E2E_REMOTE_RUN'];
  else process.env['E2E_REMOTE_RUN'] = named;
  try {
    return await act();
  } finally {
    if (own === undefined) delete process.env['E2E_REMOTE_RUN'];
    else process.env['E2E_REMOTE_RUN'] = own;
  }
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.close()));
  hostOptions.length = 0;
});

async function setup(
  launch: (options: EngineLaunchOptions) => EngineSessionHandle = () => ({ dispose: async () => {} }),
  extra: Partial<Engine> = {},
  allowUploads = false,
  leaseMs?: number,
  factory?: (options: unknown) => Engine,
) {
  const engine: Engine = defineEngine({
    name: 'scripted',
    version: '1.2.3',
    platform: 'test',
    appIdentity: () => 'scripted',
    async start() {
      return {
        async launch(options) {
          return launch(options);
        },
        dispose: async () => {},
      };
    },
    ...extra,
  });
  const hosted = (options: unknown) => {
    hostOptions.push(options);
    return factory ? factory(options) : engine;
  };
  const host = await serveEngine({ engine: hosted, token, allowUploads, ...(leaseMs && { leaseMs }) });
  hosts.push(host);
  const options = { engine: () => engine, token, endpoint: host.endpoint, uploadApp: allowUploads };
  const client = remote(options);
  return {
    host,
    options,
    client,
    async start(settings: EngineStartOptions<unknown> = input) {
      return client.start!(settings);
    },
  };
}

it('reports the engine a factory names before any runner arrives', async () => {
  const factory = Object.assign(() => defineEngine({ name: 'scripted', version: '1.2.3', platform: 'test', appIdentity: () => 'scripted' }), {
    identity: { name: 'scripted', version: '1.2.3' },
  });
  const engineOf = async (engine: Parameters<typeof serveEngine>[0]['engine']) => {
    const host = await serveEngine({ engine, token });
    hosts.push(host);
    return ((await (await fetch(host.endpoint + '/health')).json()) as { engine?: unknown }).engine;
  };
  expect(await engineOf(factory)).toEqual({ name: 'scripted', version: '1.2.3' });
  expect(await engineOf(() => factory())).toBeUndefined();
});

it('authenticates before negotiation and refuses doctor and other runs during a lease', async () => {
  const { options, client, start } = await setup(undefined, {
    async doctor() {
      return [{ id: 'toolchain', status: 'fail', message: 'Missing SDK' }];
    },
  });
  for (const path of [
    '/channel',
    '/abort',
    '/upload',
    '/files/key',
    '/session',
    '/session/key/e2e/info',
    '/binary/key',
  ]) {
    const response = await fetch(options.endpoint + path, { method: path.startsWith('/binary') ? 'GET' : 'POST' });
    expect(response.status).toBe(401);
  }
  await expect(remote({ ...options, token: 'incorrect' }).start!(input)).rejects.toThrow('authentication failed');
  const response = await fetch(options.endpoint + '/run', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token },
    body: JSON.stringify({ protocol: 99, name: 'scripted', version: '1.2.3', platform: 'test' }),
  });
  expect(response.status).toBe(400);
  expect(await response.text()).toContain('host 9, runner 99');
  await expect(remote({ ...options, engine: () => ({ ...options.engine(), platform: 'other' }) }).start!(input)).rejects.toThrow(
    'Remote platform mismatch (host test, runner other). Set the platform',
  );
  await expect(remote({ ...options, engine: () => ({ ...options.engine(), version: '2.0.0' }) }).start!(input)).rejects.toThrow(
    'host 1.2.3, runner 2.0.0',
  );
  expect(await client.doctor!(input)).toMatchObject([
    { status: 'pass' },
    { id: 'toolchain', status: 'fail', message: 'Missing SDK' },
  ]);
  const health = (host?: string) =>
    new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const req = request(options.endpoint + '/health', { ...(host && { headers: { host } }) }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode!, body: res.statusCode === 200 ? JSON.parse(body) : body }));
      });
      req.on('error', reject).end();
    });
  const versions = { remoteVersion: expect.any(String), coreVersion: expect.any(String), engine: { name: 'scripted', version: '1.2.3' } };
  expect(await health()).toEqual({ status: 200, body: { busy: false, protocol: 9, ...versions } });
  expect((await health('rebound.example:4310')).status).toBe(403);
  const runtime = await start();
  expect(await health('localhost:4310')).toEqual({ status: 200, body: { busy: true, protocol: 9, ...versions } });
  expect(await client.doctor!(input)).toMatchObject([{ id: 'remote', status: 'fail', message: expect.stringContaining('busy') }]);
  await expect(stranger(async () => remote(options).start!(input))).rejects.toThrow('busy');
  await (await remote(options).start!(input)).dispose({ signal });
  await runtime.dispose({ signal });
  await (await start()).dispose({ signal });
  const unnamed = await stranger(async () => remote(options).start!(input), '');
  await expect(stranger(async () => remote(options).start!(input), '')).rejects.toThrow('busy');
  await unnamed.dispose({ signal });
});

it('preserves partial capabilities, ordered binary events, timing and retryable failures', async () => {
  const events: EngineEvent[] = [];
  const timings: string[] = [];
  let flushes = 0;
  const { start } = await setup(({ onEvent, onTiming }) => ({
    actions: { kinds: ['tap'], modifiers: true },
    logs: true,
    errors: false,
    keyboard: { async type() {}, async press() {} },
    screens: {
      async list() {
        return { screens: [] };
      },
      async focus() {},
      async close() {},
      async title() {
        return 'popup';
      },
    },
    async perform() {
      throw new EngineError('NODE_STALE', 'gone', { retryable: true });
    },
    async flush() {
      if (flushes++) return;
      onEvent?.({ type: 'console', level: 'info', text: 'first' });
      onEvent?.({ type: 'download', data: new Blob([Uint8Array.of(0, 255, 1)], { type: 'image/png' }) });
      onTiming?.('capture', 42);
      onEvent?.({ type: 'navigation', line: 'last' });
    },
    async dispose() {},
  }));
  const handle = await (
    await start()
  ).launch({ signal, onEvent: (event) => events.push(event), onTiming: (phase, ms) => timings.push(phase + ms) });
  expect(Object.keys(handle).toSorted()).toEqual([
    'actions',
    'dispose',
    'errors',
    'flush',
    'keyboard',
    'logs',
    'perform',
    'screens',
  ]);
  expect(handle.actions).toEqual({ kinds: ['tap'], modifiers: true });
  expect(handle.errors).toBe(false);
  expect(Object.keys(handle.screens!).toSorted()).toEqual(['close', 'focus', 'list', 'title']);
  expect(handle.keyboard).not.toHaveProperty('dismiss');
  await handle.flush!(call);
  expect(events.map((event) => event.type)).toEqual(['console', 'download', 'navigation']);
  const download = events[1] as Extract<EngineEvent, { type: 'download' }>;
  expect(new Uint8Array(await download.data.arrayBuffer())).toEqual(Uint8Array.of(0, 255, 1));
  expect(timings).toEqual(['capture42']);
  await expect(handle.perform!({ id: 'i', revision: 'r' }, { kind: 'tap' }, call)).rejects.toMatchObject({
    code: 'NODE_STALE',
    message: 'gone',
    retryable: true,
  });
});

it('answers a read of the facts from what the host read ahead, unless anything else ran on the session', async () => {
  const made = { info: 0, flush: 0 };
  let screen = 'first';
  let moved = () => {};
  const { start } = await setup(() => ({
    async info() {
      made.info += 1;
      return { screen };
    },
    async flush() {
      made.flush += 1;
    },
    async perform() {
      await new Promise<void>((resolve) => (moved = resolve));
      screen = 'second';
    },
    async dispose() {},
  }));
  const handle = await (await start()).launch({ signal });
  expect(await handle.info!(call)).toEqual({ screen: 'first' });
  expect(made).toEqual({ info: 1, flush: 0 });
  await handle.info!(call);
  expect(made).toEqual({ info: 2, flush: 0 });
  await handle.flush!(call);
  expect(made).toEqual({ info: 3, flush: 1 });
  await handle.info!(call);
  await handle.flush!(call);
  expect(made).toEqual({ info: 4, flush: 2 });
  const acting = handle.perform!({ id: 'i', revision: 'r' }, { kind: 'tap' }, call);
  await handle.flush!(call);
  moved();
  await acting;
  expect(await handle.info!(call)).toEqual({ screen: 'second' });
});

it.each(['OPERATION_TIMEOUT', 'CANCELLED'] as const)('propagates %s to a live engine call', async (code) => {
  const controller = new AbortController();
  let received: boolean | undefined;
  let opened = false;
  const { start } = await setup(() => ({
    async info(options) {
      if (!opened) throw new Error('not open yet');
      controller.abort(new EngineError(code, 'stop', { retryable: false }));
      await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
      received = isTimeoutReason(options.signal.reason);
      return {};
    },
    async dispose() {},
  }));
  const handle = await (await start()).launch({ signal });
  opened = true;
  await expect(handle.info!({ ...call, signal: controller.signal })).rejects.toMatchObject({ code });
  await vi.waitFor(() => expect(received).toBe(code === 'OPERATION_TIMEOUT'));
});

async function listen(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  hosts.push({
    endpoint,
    async close() {
      server.close();
      server.closeAllConnections();
    },
  });
  return endpoint;
}

it('delivers a traced worker snapshot inside the initiating step before it resolves', async () => {
  const step = new AsyncLocalStorage<string>();
  const screens: string[] = [];
  const { client } = await setup(({ traced, onEvent }) => ({
    async navigate() {
      if (traced)
        onEvent?.({
          type: 'snapshot',
          snapshot: {
            root: { ref: { id: 'root', revision: 'r' }, name: 'Logged' },
            viewport: { width: 800, height: 600 },
          },
        });
    },
    async dispose() {},
  }));
  const lease = await client.provision!(provision);
  const runtime = await client.start!({ ...input, resource: lease.resources![0] });
  const handle = await runtime.launch({
    signal,
    traced: true,
    onEvent(event) {
      if (event.type === 'snapshot') screens.push(step.getStore() + '/' + event.snapshot.root.name);
    },
  });
  await step.run('login', () => handle.navigate!({ url: 'https://example.org' }, call));
  expect(screens).toEqual(['login/Logged']);
});

async function relay(target: string) {
  const sockets = new Set<Socket>();
  let down = false;
  const server = createTcpServer((client) => {
    if (down) {
      client.resetAndDestroy();
      return;
    }
    const upstream = connect(Number(new URL(target).port), '127.0.0.1');
    for (const [from, to] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      sockets.add(from);
      from.on('data', (chunk) => to.write(chunk));
      from.on('error', () => {});
      from.on('close', () => {
        sockets.delete(from);
        to.destroy();
      });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const cut = () => {
    for (const socket of sockets) socket.resetAndDestroy();
  };
  const endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  hosts.push({
    endpoint,
    async close() {
      server.close();
      cut();
    },
  });
  return {
    endpoint,
    async outage(ms: number) {
      down = true;
      cut();
      // oxlint-disable-next-line e2e/no-test-sleep -- this fake models a network that is down for a set time
      await new Promise((resolve) => setTimeout(resolve, ms));
      down = false;
    },
  };
}

it('runs a mutation once and keeps its answer, events and callbacks across cut connections', async () => {
  let typed = '';
  let link: Awaited<ReturnType<typeof relay>>;
  const { options } = await setup(({ onEvent }) => ({
    keyboard: {
      async type({ text }) {
        typed += text;
        onEvent?.({ type: 'console', level: 'info', text });
        await link.outage(300);
      },
      async press() {},
    },
    async dispose() {},
  }));
  link = await relay(options.endpoint);
  const events: string[] = [];
  const runtime = await remote({ ...options, endpoint: link.endpoint }).start!(input);
  const handle = await runtime.launch({
    signal,
    onEvent: (event) => events.push(event.type === 'console' ? event.text : event.type),
  });
  await handle.keyboard!.type({ text: 'a' }, { ...call, timeoutMs: 5000 });
  await handle.keyboard!.type({ text: 'b' }, { ...call, timeoutMs: 5000 });
  expect(typed).toBe('ab');
  expect(events).toEqual(['a', 'b']);
  runnerChannel.handle('callback', async (value) => value);
  hostChannel.handle('nested', async (value) => {
    await link.outage(100);
    return hostChannel.request('callback', value);
  });
  expect(await runnerChannel.request('nested', 'ok')).toBe('ok');
  await handle.dispose({ signal });
  await runtime.dispose({ signal });
});

it('expires queued calls through a mounted proxy and bounds disposal', async () => {
  let typed = '';
  const { options } = await setup(() => ({
    keyboard: {
      async type({ text }) {
        typed += text;
      },
      async press() {},
    },
    async dispose() {},
  }));
  const held: Array<() => Promise<void>> = [];
  const endpoint = await listen((req, res) => {
    if (!req.url?.startsWith('/prefix/')) {
      res.writeHead(404).end();
      return;
    }
    const path = req.url.slice('/prefix'.length);
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const forward = () =>
        new Promise<void>((resolve) => {
          const upstream = request(
            options.endpoint + path,
            { headers: req.headers, method: req.method },
            (response) => {
              response.on('end', resolve);
              if (res.destroyed) response.resume();
              else response.pipe(res);
            },
          );
          upstream.on('error', () => resolve());
          upstream.end(Buffer.concat(chunks));
        });
      if (req.url?.endsWith('keyboard.type') || req.method === 'DELETE') held.push(forward);
      else void forward();
    });
  });
  const runtime = await remote({ ...options, endpoint: endpoint + '/prefix/' }).start!(input);
  const handle = await runtime.launch({ signal });
  await expect(handle.keyboard!.type({ text: 'late' }, { ...call, timeoutMs: 100 })).rejects.toMatchObject({
    code: 'OPERATION_TIMEOUT',
  });
  await held.shift()!();
  await expect(
    handle.keyboard!.type({ text: 'cancelled' }, { ...call, signal: AbortSignal.timeout(100) }),
  ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  await held.shift()!();
  expect(typed).toBe('');
  await expect(runtime.dispose({ signal: AbortSignal.timeout(100) })).rejects.toMatchObject({
    code: 'OPERATION_TIMEOUT',
  });
}, 2500);

it('does not retry or report success after an in-flight mutation is cancelled', async () => {
  const controller = new AbortController();
  const { start } = await setup(() => ({
    async navigate() {
      controller.abort();
    },
    async dispose() {},
  }));
  const handle = await (await start()).launch({ signal });
  await expect(
    handle.navigate!({ url: 'https://example.org' }, { ...call, signal: controller.signal }),
  ).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false });
});

it('ends only the session when its launch is aborted or its disposal times out', async () => {
  const leaving = new AbortController();
  const disposed: number[] = [];
  let release = () => {};
  let launches = 0;
  const { start } = await setup(() => {
    const launch = ++launches;
    if (launch === 1) leaving.abort();
    return {
      async info() {
        return { launch: String(launch) };
      },
      async dispose() {
        disposed.push(launch);
        if (launch === 2) await new Promise<void>((resolve) => (release = resolve));
      },
    };
  });
  const runtime = await start();
  await expect(runtime.launch({ signal: leaving.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
  await vi.waitFor(() => expect(disposed).toEqual([1]));
  const slow = await runtime.launch({ signal });
  await expect(slow.dispose({ signal: AbortSignal.timeout(100) })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  const next = await runtime.launch({ signal });
  expect(await next.info!(call)).toEqual({ launch: '3' });
  release();
  await runtime.dispose({ signal });
});

async function proxied(
  target: string,
  fault: (path: string, size: number, headers: IncomingHttpHeaders) => number | undefined,
  lose: (path: string) => boolean = () => false,
) {
  return listen((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const status = fault(req.url ?? '', Buffer.concat(chunks).length, req.headers);
      if (status === 0) return;
      if (status !== undefined) {
        res.writeHead(status, { 'content-type': 'text/html' }).end('<html>proxy</html>');
        return;
      }
      const lost = lose(req.url ?? '');
      const upstream = request(target + req.url, { headers: req.headers, method: req.method }, (response) => {
        if (lost) {
          response.resume().on('end', () => res.writeHead(502, { 'content-type': 'text/html' }).end('<html>proxy</html>'));
          return;
        }
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(res);
      });
      upstream.on('error', () => res.destroy());
      upstream.end(Buffer.concat(chunks));
    });
  });
}

it('sends a request again after a proxy error and names the size a proxy refused', async () => {
  let typed = '';
  const { options } = await setup(() => ({
    keyboard: {
      async type({ text }) {
        typed += text;
      },
      async press() {},
    },
    async dispose() {},
  }));
  const faults = [500, 429, undefined, 413];
  const endpoint = await proxied(options.endpoint, (path) => (path.endsWith('keyboard.type') ? faults.shift() : undefined));
  const handle = await (await remote({ ...options, endpoint }).start!(input)).launch({ signal });
  await handle.keyboard!.type({ text: 'a' }, call);
  expect(typed).toBe('a');
  const refused = handle.keyboard!.type({ text: 'b' }, call);
  await expect(refused).rejects.toThrow(/a request of [\d.]+ MiB as too large \(HTTP 413\)/);
  await expect(refused).rejects.toThrow('body limit of the proxy');
  await handle.keyboard!.type({ text: 'c' }, call);
  expect(typed).toBe('ac');
});

it('opens and sends a small build through lost answers, and gives up on one request that keeps failing', async () => {
  let examined = 0;
  const doctor = async () => {
    examined += 1;
    return [{ id: 'device', status: examined === 1 ? ('fail' as const) : ('pass' as const) }];
  };
  const { options } = await setup(undefined, { doctor }, true, 1000);
  const lost = new Set<string>();
  const paths: string[] = [];
  let failing: string | undefined = '/poll';
  let stalls: number | undefined;
  const endpoint = await proxied(
    options.endpoint,
    (path) => {
      paths.push(path);
      if (stalls !== undefined && path === '/provision') return stalls++ === 0 ? 502 : 0;
      if (path !== failing) return undefined;
      if (path === '/poll') failing = undefined;
      return 502;
    },
    (path) => (path === '/doctor' || path === '/run' || path === '/upload') && !lost.has(path) && !!lost.add(path),
  );
  const root = await mkdtemp(join(tmpdir(), 'runner-'));
  try {
    await writeFile(join(root, 'app.bin'), 'build');
    const client = remote({ ...options, endpoint, options: { app: { appPath: 'app.bin' } } });
    expect(await client.doctor!({ ...input, projectRoot: root })).toContainEqual({ id: 'device', status: 'fail' });
    expect(examined).toBe(1);
    const runtime = await client.start!({ ...input, projectRoot: root });
    expect(await readFile(String(hostAppPath()), 'utf8')).toBe('build');
    expect([...lost]).toEqual(['/doctor', '/run', '/upload']);
    await vi.waitFor(() => expect(paths).toContain('/poll?now'));
    await runtime.dispose({ signal });
    failing = '/provision';
    await expect(client.provision!({ ...provision, projectRoot: root })).rejects.toThrow('kept failing /provision');
    failing = undefined;
    stalls = 0;
    await expect(client.provision!({ ...provision, projectRoot: root })).rejects.toThrow('kept failing /provision');
    expect(stalls).toBeGreaterThan(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('sends what a proxy would refuse in parts, and applies a part or a request it sends twice once', async () => {
  let typed = '';
  let build: Buffer | undefined;
  const { options } = await setup(
    undefined,
    {
      async start() {
        build = await readFile(join(String(hostAppPath()), 'main'));
        const keyboard = {
          async type({ text }: { text: string }) {
            typed += text;
          },
          async press() {},
        };
        return { launch: async () => ({ keyboard, dispose: async () => {} }), dispose: async () => {} };
      },
    },
    true,
  );
  const losing = [/^\/part\/[^/]+\/1$/, /^\/upload$/, /^\/files\//, /keyboard\.type$/];
  const lost: string[] = [];
  const endpoint = await proxied(
    options.endpoint,
    (_, size) => (size > 1_000_000 ? 413 : undefined),
    (path) => {
      const index = losing.findIndex((each) => each.test(path));
      if (index < 0) return false;
      lost.push(String(losing.splice(index, 1)[0]));
      return true;
    },
  );
  const root = await mkdtemp(join(tmpdir(), 'runner-'));
  try {
    const main = randomBytes(2 * 1024 * 1024 + 7);
    await mkdir(join(root, 'build/Test.app'), { recursive: true });
    await writeFile(join(root, 'build/Test.app/main'), main);
    const app = { appPath: 'build/Test.app' };
    const runtime = await remote({ ...options, endpoint, options: { app } }).start!({ ...input, projectRoot: root });
    expect(build?.equals(main)).toBe(true);
    const handle = await runtime.launch({ signal });
    const text = 'x'.repeat(2 * 1024 * 1024);
    await handle.keyboard!.type({ text }, { ...call, timeoutMs: 10_000 });
    expect(typed.length).toBe(text.length);
    const file = join(root, 'large.bin');
    const content = randomBytes(3 * 1024 * 1024 + 11);
    await writeFile(file, content);
    const staged = await runnerFiles.send(file);
    expect((await readFile(staged)).equals(content)).toBe(true);
    expect(lost).toHaveLength(4);
    expect(await readdir(dirname(dirname(staged)))).toHaveLength(2);
    await handle.dispose({ signal });
    await runtime.dispose({ signal });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  ['stops answering', 'did not answer'],
  ['closes', 'no longer holds this run'],
] as const)('fails every later operation of a run at once when its host %s', async (how, reason) => {
  const { host, options } = await setup(() => ({ async flush() {}, async dispose() {} }), {}, false, 1000);
  const link = await relay(options.endpoint);
  const client = remote({ ...options, endpoint: link.endpoint });
  const lease = await client.provision!(provision);
  const worker = { ...input, resource: lease.resources![0] };
  const runtime = await client.start!(worker);
  const handle = await runtime.launch({ signal });
  if (how === 'closes') await host.close();
  else await hosts.find((each) => each.endpoint === link.endpoint)!.close();
  await expect(handle.flush!({ ...call, timeoutMs: 5000 })).rejects.toThrow(reason);
  await expect(runtime.launch({ signal })).rejects.toThrow(reason);
  await expect(client.start!(worker)).rejects.toThrow(reason);
  await runtime.dispose({ signal });
});

it('bounds a handshake before headers', async () => {
  const { options } = await setup();
  const endpoint = await listen(() => {});
  await expect(
    remote({ ...options, endpoint }).start!({ ...input, signal: AbortSignal.timeout(100) }),
  ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
}, 2000);

it('closes unfinished request headers', async () => {
  const { host } = await setup();
  const socket = connect(Number(new URL(host.endpoint).port), '127.0.0.1');
  socket.resume();
  socket.write('POST /run HTTP/1.1\r\nHost: localhost\r\n');
  await once(socket, 'close');
}, 9000);

it.each([
  [404, 'HTTP 404'],
  [200, 'HTML'],
] as const)('diagnoses an HTTP %i from a non-host without echoing its body', async (status, cause) => {
  const { options } = await setup();
  const endpoint = await listen((_, res) => {
    res.writeHead(status, { 'content-type': 'text/html' }).end('<html>' + token + '</html>');
  });
  const checks = await remote({ ...options, endpoint }).doctor!(input);
  expect(checks[0]?.message).toContain(endpoint);
  expect(checks[0]?.message).toContain(cause);
  expect(checks[0]?.message).not.toContain(token);
});

it('checks a host without the build the runner sends later, and says so when the engine cannot be made without it', async () => {
  let strict = false;
  const hosted = defineEngine({
    name: 'scripted',
    version: '1.2.3',
    platform: 'test',
    appIdentity: () => 'scripted',
    doctor: async () => [{ id: 'toolchain', status: 'pass' }],
  });
  const { options } = await setup(undefined, {}, true, undefined, (given) => {
    if (strict && (given as { app: { appPath?: string } }).app.appPath === undefined) throw new Error('needs a build');
    return hosted;
  });
  const notices: string[] = [];
  const doctor = () =>
    remote({ ...options, options: { app: { appPath: 'missing.app', bundleId: 'sample' } } }).doctor!({
      ...input,
      onEvent: (event) => notices.push(event.message),
    });
  const here = { id: 'remote-app', status: 'fail', message: expect.stringContaining('missing.app') };
  expect(await doctor()).toEqual([{ id: 'remote', status: 'pass' }, here, { id: 'toolchain', status: 'pass' }]);
  expect(hostOptions.at(-1)).toEqual({ app: { bundleId: 'sample' } });
  expect(notices).toEqual([]);
  strict = true;
  expect(await doctor()).toEqual([{ id: 'remote', status: 'pass' }, here]);
  expect(notices).toEqual([expect.stringContaining('skipped')]);
});

it('reports a refused endpoint to doctor and quietly releases a lost host', async () => {
  const { host, client, start } = await setup();
  const runtime = await start();
  const handle = await runtime.launch({ signal });
  await host.close();
  const checks = await client.doctor!(input);
  expect(checks[0]?.message).toContain(host.endpoint);
  expect(checks[0]?.message).toMatch(/ECONNREFUSED/);
  await handle.dispose({ signal });
  await runtime.dispose({ signal });
});

it('does not retry a keyboard mutation after losing its response', async () => {
  let typed = '';
  const { host, start } = await setup(() => ({
    keyboard: {
      async type({ text }) {
        typed += text;
        void host.close();
      },
      async press() {},
    },
    async dispose() {},
  }));
  const handle = await (await start()).launch({ signal });
  await expect(handle.keyboard!.type({ text: 'a' }, call)).rejects.toMatchObject({
    code: 'ACTION_MAY_HAVE_COMMITTED',
    retryable: false,
  });
  expect(typed).toBe('a');
});

it('streams session files both ways and keeps same-name inputs separate until the host closes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runner-'));
  let hostRoot = '';
  let received: readonly string[] = [];
  const { start, host } = await setup(undefined, {
    async start() {
      return {
        async launch() {
          return {
            async perform(_, action) {
              if (action.kind === 'setInputFiles') received = action.paths;
            },
            async dispose() {},
          };
        },
        async dispose() {},
      };
    },
  });
  try {
    const runtime = await start({ ...input, projectRoot: root });
    const handle = await runtime.launch({ signal });
    const folder = join(root, 'bundle');
    const file = join(folder, 'same.txt');
    await mkdir(folder);
    await writeFile(file, 'inside');
    await writeFile(join(root, 'same.txt'), 'outside');
    const time = new Date('2020-03-04T05:06:07Z');
    for (const path of [file, folder]) await utimes(path, time, time);
    const ref = { id: 'i', revision: 'r' };
    await handle.perform!(ref, { kind: 'setInputFiles', paths: [file, 'same.txt'] }, call);
    expect(received).toHaveLength(2);
    hostRoot = dirname(dirname(received[0]!));
    expect(dirname(dirname(hostRoot))).toBe(join(tmpdir()));
    for (const path of received) expect(path.startsWith(hostRoot + sep)).toBe(true);
    expect(await Promise.all(received.map((path) => readFile(path, 'utf8')))).toEqual(['inside', 'outside']);
    const missing = join(root, 'missing.txt');
    await expect(handle.perform!(ref, { kind: 'setInputFiles', paths: [missing] }, call)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining(missing),
    });
    await expect(hostFiles.send(join(hostRoot, 'absent'))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const staged = await runnerFiles.send(folder);
    const back = await hostFiles.send(staged);
    const copy = await hostFiles.send(received[0]!);
    expect(staged.startsWith(hostRoot + sep)).toBe(true);
    for (const path of [back, copy]) {
      expect(path.startsWith(hostRoot + sep)).toBe(false);
      expect(path.startsWith(root + sep)).toBe(false);
    }
    for (const path of [staged, back]) {
      expect(basename(path)).toBe('bundle');
      expect((await stat(path)).mtime).toEqual(time);
    }
    for (const path of [received[0]!, copy, join(staged, 'same.txt'), join(back, 'same.txt')]) {
      expect(basename(path)).toBe('same.txt');
      expect(await readFile(path, 'utf8')).toBe('inside');
      expect((await stat(path)).mtime).toEqual(time);
    }
    await mkdir(join(folder, 'sub'));
    await symlink('../same.txt', join(folder, 'sub/back'));
    expect(await readFile(join(await runnerFiles.send(folder), 'sub/back'), 'utf8')).toBe('inside');
    await symlink('.', join(folder, 'sub/here'));
    await symlink('sub/here/../../same.txt', join(folder, 'climb'));
    await expect(runnerFiles.send(folder)).rejects.toThrow('Unsafe upload');
    await rm(join(folder, 'climb'));
    await symlink('../same.txt', join(folder, 'escape'));
    await expect(runnerFiles.send(folder)).rejects.toThrow('Unsafe upload');
    await handle.dispose({ signal });
    expect(existsSync(back)).toBe(true);
    await runtime.dispose({ signal });
    expect(existsSync(dirname(dirname(back)))).toBe(false);
    expect(existsSync(received[0]!)).toBe(true);
    await host.close();
    expect(existsSync(hostRoot)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('stops an in-flight upload and removes its partial copy without closing the session', async () => {
  let hostRoot = '';
  const { start } = await setup(undefined, {
    async start() {
      return {
        async launch() {
          return { async dispose() {} };
        },
        async dispose() {},
      };
    },
  });
  const root = await mkdtemp(join(tmpdir(), 'runner-'));
  try {
    const runtime = await start();
    const handle = await runtime.launch({ signal });
    const file = join(root, 'large.bin');
    await writeFile(file, '');
    await truncate(file, 200 * 1024 * 1024);
    const small = join(root, 'small.txt');
    await writeFile(small, 'first');
    const first = await runnerFiles.send(small);
    hostRoot = dirname(dirname(first));
    const controller = new AbortController();
    const transfer = runnerFiles.send(file, { signal: controller.signal });
    const home = dirname(hostRoot);
    const spooled = async () =>
      (await Promise.all((await readdir(home)).filter((name) => name.startsWith('run-')).map((name) => readdir(join(home, name))))).flat();
    await vi.waitFor(async () => expect(await spooled()).toHaveLength(1), { interval: 5, timeout: 20_000 });
    controller.abort();
    await expect(transfer).rejects.toThrow();
    await vi.waitFor(async () => expect(await spooled()).toEqual([]), { timeout: 20_000 });
    expect(await readdir(hostRoot)).toEqual([basename(dirname(first))]);
    await writeFile(file, 'retry');
    expect(await readFile(await runnerFiles.send(file), 'utf8')).toBe('retry');
    await handle.dispose({ signal });
    await runtime.dispose({ signal });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps opaque reservations until provision disposal and an uploaded app bundle for later runs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'remote-test-'));
  const app = { appPath: 'build/Test.app' };
  const settings = { ...input, projectRoot: root };
  const resource = Symbol('host-only');
  let scratch = '';
  const notices: string[] = [];
  try {
    await mkdir(join(root, 'build/actual'), { recursive: true });
    await symlink('actual', join(root, 'build/Test.app'));
    await writeFile(join(root, 'build/Test.app/main'), 'original'.repeat(20000));
    let named: unknown;
    const closedHost = await setup(undefined, {
      async start() {
        named = hostAppPath();
        return { launch: async () => ({ dispose: async () => {} }), dispose: async () => {} };
      },
    });
    await expect(remote({ ...closedHost.options, uploadApp: true, options: { app } }).start!(settings)).rejects.toThrow('allowUploads');
    await (await remote({ ...closedHost.options, options: { app } }).start!(settings)).dispose({ signal });
    expect(named).toBe('build/Test.app');
    const { options: uploading, host } = await setup(
      undefined,
      {
        async provision(options) {
          scratch = String(hostAppPath());
          expect(isAbsolute(scratch)).toBe(true);
          expect(basename(scratch)).toBe('Test.app');
          expect(options.projectRoot).toBe(process.cwd());
          options.onEvent({ type: 'notice', message: 'reserved' });
          return { resources: [resource] };
        },
        async start(options) {
          expect(options.resource).toBe(resource);
          expect(await readFile(join(String(hostAppPath()), 'main'), 'utf8')).toBe(
            'original'.repeat(20000),
          );
          options.onEvent({ type: 'notice', message: 'started' });
          return {
            async launch() {
              return { async dispose() {} };
            },
            async dispose() {},
          };
        },
      },
      true,
    );
    const onEvent = (event: { message: string }) => {
      notices.push(event.message);
    };
    const client = remote({ ...uploading, options: { app } });
    const lease = await client.provision!({ ...provision, ...settings, onEvent });
    await rm(root, { recursive: true });
    const runtime = await client.start!({ ...settings, onEvent, resource: lease.resources![0] });
    await runtime.dispose({ signal });
    expect(notices).toEqual(['reserved', 'started']);
    expect(existsSync(scratch)).toBe(true);
    await lease.dispose!({ signal });
    expect(existsSync(scratch)).toBe(true);
    await host.close();
    expect(existsSync(scratch)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('sends a build or a file the host has received only once, and again when its content changes', async () => {
  const builds: string[] = [];
  const { options } = await setup(
    undefined,
    {
      async start() {
        builds.push(String(hostAppPath()));
        return { launch: async () => ({ dispose: async () => {} }), dispose: async () => {} };
      },
    },
    true,
  );
  const sent: string[] = [];
  const endpoint = await proxied(options.endpoint, (path, size) => {
    if (/^\/(upload|files\/|part\/)/.test(path) && size > 0) sent.push(path.split('/')[1]!);
    return undefined;
  });
  const root = await mkdtemp(join(tmpdir(), 'runner-'));
  const file = join(root, 'build/app.apk');
  const app = { appPath: 'build/app.apk' };
  const run = async () => {
    const runtime = await remote({ ...options, endpoint, options: { app } }).start!({ ...input, projectRoot: root });
    const handle = await runtime.launch({ signal });
    const installed = await runnerFiles.send(file);
    await handle.dispose({ signal });
    await runtime.dispose({ signal });
    return installed;
  };
  try {
    await mkdir(dirname(file));
    await writeFile(file, 'first build');
    expect(await run()).toBe(builds[0]);
    expect(basename(builds[0]!)).toBe('app.apk');
    expect(sent).toEqual(['upload']);
    expect(await run()).toBe(builds[0]);
    expect(sent).toEqual(['upload']);
    await writeFile(file, 'second build, of another size');
    expect(await readFile(await run(), 'utf8')).toBe('second build, of another size');
    expect(sent).toEqual(['upload', 'upload']);
    expect(await readFile(builds[0]!, 'utf8')).toBe('first build');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps one copy of a file two sessions send at once, and refuses a cached build where uploads are off', async () => {
  const { options } = await setup();
  const asked: IncomingHttpHeaders[] = [];
  let bodies = 0;
  const endpoint = await proxied(options.endpoint, (path, _, headers) => {
    if (path.startsWith('/have/files/')) asked.push(headers);
    if (path.startsWith('/files/')) bodies += 1;
    return undefined;
  });
  const root = await mkdtemp(join(tmpdir(), 'runner-'));
  try {
    const runtime = await remote({ ...options, endpoint }).start!(input);
    const sessions: SessionFiles[] = [];
    for (let index = 0; index < 2; index += 1) {
      await runtime.launch({ signal });
      sessions.push(runnerFiles);
    }
    const file = join(root, 'shared.bin');
    await writeFile(file, randomBytes(2 * 1024 * 1024));
    const [first, second] = await Promise.all(sessions.map((files) => files.send(file)));
    expect(bodies).toBe(2);
    expect(second).toBe(first);
    expect(await readdir(dirname(dirname(first!)))).toEqual([basename(dirname(first!))]);
    const refused = await fetch(options.endpoint + '/have/upload', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'x-run': String(asked[0]!['x-run']),
        'x-e2e-digest': String(asked[0]!['x-e2e-digest']),
        'x-e2e-build': 'shared.bin',
      },
      body: '{}',
    });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('Upload refused');
    await runtime.dispose({ signal });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('reclaims a vanished runner and rejects archive traversal', async () => {
  let root = '';
  let disposed = false;
  const { host, start } = await setup(
    undefined,
    {
      async start() {
        const build = hostAppPath();
        if (build !== undefined && isAbsolute(build)) root = dirname(build);
        return {
          async launch() {
            return { async dispose() {} };
          },
          async dispose() {
            disposed = true;
          },
        };
      },
    },
    true,
    1000,
  );
  const headers = { authorization: 'Bearer ' + token };
  const run = 'vanishing-runner-lease';
  await fetch(host.endpoint + '/run', {
    method: 'POST',
    headers,
    body: JSON.stringify({ protocol: 9, name: 'scripted', version: '1.2.3', platform: 'test', id: run, options: { o: { app: { o: { appPath: 'C:\\repo\\build' } } } } }),
  });
  const post = (path: string, body: unknown) =>
    fetch(host.endpoint + path, { method: 'POST', headers: { ...headers, 'x-run': run }, body: JSON.stringify(body) });
  expect((await post('/start', { id: 'r', options: { headed: false } })).status).toBe(200);
  const upload = (body: string, digest = createHash('sha256').update(body).digest('hex')) =>
    fetch(host.endpoint + '/upload', {
      method: 'POST',
      headers: { ...headers, 'x-run': run, 'x-e2e-digest': digest, 'x-e2e-build': 'build' },
      body,
    });
  const unsafe = await upload('{"name":"build"}\n{"name":"build/../../escape"}\n');
  expect(unsafe.status).toBe(400);
  expect(await unsafe.text()).toContain('Unsafe upload path');
  const escape = await upload('{"name":"build"}\n{"name":"build/out","link":"../private"}\n');
  expect(escape.status).toBe(400);
  expect(await escape.text()).toContain('Unsafe upload');
  const chained = await upload('{"name":"build"}\n{"name":"build/d"}\n{"name":"build/d/up","link":".."}\n{"name":"build/out","link":"d/up/../../gone/file"}\n');
  expect(chained.status).toBe(400);
  expect(await chained.text()).toContain('Unsafe upload link');
  const through = await upload('{"name":"build"}\n{"name":"build/d"}\n{"name":"build/d/up","link":".."}\n{"name":"build/d/up/in","link":"d"}\n');
  expect(through.status).toBe(400);
  expect(await through.text()).toContain('Unsafe upload link');
  expect((await upload('{"name":"build"}\n{"name":"build/file","mode":384,"size":4}\nabc')).status).toBe(400);
  const whole = '{"name":"build"}\n{"name":"build/file","mode":384,"size":4}\na\nbc';
  const claimed = 'a'.repeat(64);
  const forged = await upload(whole, claimed);
  expect(forged.status).toBe(400);
  expect(await forged.text()).toContain('does not match its digest');
  const asked = await fetch(host.endpoint + '/have/upload', {
    method: 'POST',
    headers: { ...headers, 'x-run': run, 'x-e2e-digest': claimed, 'x-e2e-build': 'build' },
    body: '{}',
  });
  expect(await asked.text()).toBe('{"path":{"$":"undefined"}}\n');
  expect((await upload(whole)).status).toBe(200);
  const allocation = await post('/provision', {
    id: 'lease',
    options: { headed: false, demand: 1, runId: 'upload', targetName: 'test' },
  });
  expect(JSON.parse((await allocation.text()).trimEnd().split('\n').at(-1)!)).toMatchObject({ kind: 'done', id: 'lease', result: {} });
  const survivor = await start({ ...input, resource: { owner: run, index: 0, route: run } });
  // oxlint-disable-next-line e2e/no-test-sleep -- timer contract: the vanished runner's 1000 ms lease must run out, and the host shows no sign of that to a worker it keeps
  await new Promise((resolve) => setTimeout(resolve, 1300));
  const live = await survivor.launch({ signal });
  expect(await readFile(join(root, 'build/file'), 'utf8')).toBe('a\nbc');
  await live.dispose({ signal });
  await survivor.dispose({ signal });
  await vi.waitFor(() => expect(disposed).toBe(true));
  await (await start()).dispose({ signal });
});

it('keeps the lease of a runner whose poll was cut for the whole term', async () => {
  let disposed = false;
  const { host } = await setup(
    undefined,
    {
      async start() {
        return {
          async launch() {
            return { async dispose() {} };
          },
          async dispose() {
            disposed = true;
          },
        };
      },
    },
    false,
    3000,
  );
  const run = 'killed-runner-lease';
  const headers = { authorization: 'Bearer ' + token, 'x-run': run };
  const post = (path: string, body: unknown, abort?: AbortSignal) =>
    fetch(host.endpoint + path, {
      method: 'POST',
      headers: { ...headers, 'x-e2e-after': '99' },
      body: JSON.stringify(body),
      ...(abort && { signal: abort }),
    });
  await post('/run', { protocol: 9, name: 'scripted', version: '1.2.3', platform: 'test', id: run });
  expect((await post('/start', { id: 'r', options: { headed: false } })).status).toBe(200);
  const cut = new AbortController();
  const poll = post('/poll', {}, cut.signal).catch(() => {});
  // oxlint-disable-next-line e2e/no-test-sleep -- the poll must be held by the host before it is cut, and the host shows no sign of holding one
  await new Promise((resolve) => setTimeout(resolve, 100));
  cut.abort();
  await poll;
  // oxlint-disable-next-line e2e/no-test-sleep -- deliberate negative wait: the engine must not be disposed while the lease has term left
  await new Promise((resolve) => setTimeout(resolve, 2000));
  expect(disposed).toBe(false);
  expect((await post('/poll?now', {})).status).toBe(200);
});

it('supports nested duplex calls, cancellation in both directions and session closure', async () => {
  const { start } = await setup();
  const handle = await (await start()).launch({ signal });
  runnerChannel.handle('callback', async (value) => ({ value }));
  hostChannel.handle('nested', async (value) => hostChannel.request('callback', value));
  expect(await runnerChannel.request('nested', 'ok')).toEqual({ value: 'ok' });
  runnerChannel.handle('oversized', async () => 'x'.repeat(16 * 1024 * 1024));
  await expect(hostChannel.request('oversized', null)).rejects.toThrow('exceeds 16 MiB');
  expect(await runnerChannel.request('nested', 'still live')).toEqual({ value: 'still live' });
  await expect(hostChannel.request('missing', null)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  for (const [sender, receiver] of [
    [hostChannel, runnerChannel],
    [runnerChannel, hostChannel],
  ] as const) {
    const controller = new AbortController();
    let aborted = false;
    receiver.handle('wait', async (_, ctx) => {
      controller.abort(new Error('stop'));
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }));
      aborted = true;
      return null;
    });
    await expect(sender.request('wait', null, { signal: controller.signal })).rejects.toThrow('stop');
    await vi.waitFor(() => expect(aborted).toBe(true));
  }
  await handle.dispose({ signal });
  expect(hostChannel.closed.aborted).toBe(true);
  await expect(runnerChannel.request('nested', null)).rejects.toMatchObject({ code: 'INVALID_STATE' });
});

it('routes tickets across processes and reclaims only the vanished worker', async () => {
  const disposed: string[] = [];
  const { client, options } = await setup(undefined, {
    async provision({ targetName }) {
      return {
        resources: [Symbol(targetName)],
        async dispose() {
          disposed.push(targetName);
        },
      };
    },
    async start({ resource }) {
      const name = (resource as symbol).description!;
      return {
        async launch() {
          return {
            async dispose() {
              disposed.push('session ' + name);
            },
          };
        },
        async dispose() {
          disposed.push('runtime ' + name);
        },
      };
    },
  }, false, 1500);
  const first = await client.provision!(provision);
  const second = await client.provision!({ ...provision, targetName: 'other' });
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {remote} from './dist/index.js';
    const engine = remote({...${JSON.stringify(options)}, engine: () => ({...${JSON.stringify(options.engine())}, appIdentity: () => 'scripted'})});
    const signal = new AbortController().signal;
    const runtime = await engine.start({projectRoot:'.',headed:false,signal,onEvent(){},resource:${JSON.stringify(first.resources![0])}});
    const dedicated = await engine.provision({projectRoot:'.',headed:false,signal,onEvent(){},runId:'launch',targetName:'dedicated',demand:1});
    await dedicated.dispose({signal});
    await runtime.launch({signal});
    console.log('launched');
  `,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'], env: Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'E2E_REMOTE_RUN')) },
  );
  try {
    await Promise.race([
      once(child.stdout, 'data'),
      once(child, 'exit').then(() => {
        throw new Error('Worker exited before launch');
      }),
    ]);
  } finally {
    child.kill('SIGKILL');
  }
  await vi.waitFor(() => expect(disposed).toEqual(['dedicated', 'session test', 'runtime test']), 4000);
  await first.dispose!({ signal });
  await expect(stranger(async () => remote(options).provision!(provision))).rejects.toThrow('busy');
  const runtime = await remote(options).start!({ ...input, resource: second.resources![0] });
  await runtime.dispose({ signal });
  await second.dispose!({ signal });
  expect(disposed.slice(3)).toEqual(['test', 'runtime other', 'other']);
});

it('ends the runtime a ticket still holds before a replacement worker starts on it', async () => {
  let live = 0;
  const found: number[] = [];
  const { client, options } = await setup(undefined, {
    async provision() {
      return { resources: ['device'] };
    },
    async start() {
      found.push(live);
      live += 1;
      return {
        launch: async () => ({ dispose: async () => {} }),
        async dispose() {
          live -= 1;
        },
      };
    },
  });
  const lease = await client.provision!(provision);
  const worker = { ...input, resource: lease.resources![0] };
  await remote(options).start!(worker);
  const replacement = await client.start!(worker);
  expect(found).toEqual([0, 0]);
  await replacement.dispose({ signal });
  await lease.dispose!({ signal });
});

it('starts no replacement on a ticket whose last runtime could not be released', async () => {
  let started = 0;
  const { client, options } = await setup(undefined, {
    async provision() {
      return { resources: ['device'] };
    },
    async start() {
      started += 1;
      return {
        launch: async () => ({ dispose: async () => {} }),
        async dispose() {
          throw new Error('device still in use');
        },
      };
    },
  });
  const lease = await client.provision!(provision);
  const worker = { ...input, resource: lease.resources![0] };
  await remote(options).start!(worker);
  await expect(client.start!(worker)).rejects.toThrow('could not release the resource');
  expect(started).toBe(1);
  await lease.dispose!({ signal });
});

it('starts no replacement on a ticket whose runtime failed its own disposal', async () => {
  const { client, options } = await setup(undefined, {
    async provision() {
      return { resources: ['device'] };
    },
    async start() {
      return {
        launch: async () => ({ dispose: async () => {} }),
        async dispose() {
          throw new Error('device still in use');
        },
      };
    },
  });
  const lease = await client.provision!(provision);
  const worker = { ...input, resource: lease.resources![0] };
  const first = await remote(options).start!(worker);
  await expect(first.dispose({ signal })).rejects.toThrow('device still in use');
  await expect(client.start!(worker)).rejects.toThrow('could not release the resource');
  await lease.dispose!({ signal });
});

it('keeps unreserved worker capacity and the hosted limit', async () => {
  const { client } = await setup(undefined, {
    async provision() {
      return { limit: 2 };
    },
  });
  const lease = await client.provision!({ ...provision, demand: 5 });
  expect(lease.limit).toBe(2);
  expect(lease.resources).toHaveLength(2);
  await lease.dispose!({ signal });
});

it.each(['perform', 'performAt', 'info'] as const)('classifies a disconnect during %s', async (method) => {
  let opened = false;
  const { host, start } = await setup(() => ({
    async perform() {
      void host.close();
    },
    async performAt() {
      void host.close();
    },
    async info() {
      if (!opened) throw new Error('not open yet');
      void host.close();
      return {};
    },
    async dispose() {},
  }));
  const handle = await (await start()).launch({ signal });
  opened = true;
  const result = {
    perform: () => handle.perform!({ id: 'i', revision: 'r' }, { kind: 'tap' }, call),
    performAt: () => handle.performAt!({ x: 1, y: 2 }, { kind: 'tap' }, call),
    info: () => handle.info!(call),
  }[method]();
  await expect(result).rejects.toMatchObject({
    code: method === 'info' ? 'ENGINE_FAILURE' : 'ACTION_MAY_HAVE_COMMITTED',
    retryable: false,
  });
});

it('preserves test errors and engine errors from another core copy', async () => {
  const { start } = await setup(() => ({
    async info() {
      throw new TestError('INVALID_ARGUMENT', 'bad input');
    },
    async flush() {
      throw Object.assign(new Error('stale'), { name: 'EngineError', code: 'NODE_STALE', retryable: true });
    },
    async dispose() {},
  }));
  const handle = await (await start()).launch({ signal });
  await expect(handle.info!(call)).rejects.toMatchObject({
    name: 'TestError',
    code: 'INVALID_ARGUMENT',
    retryable: false,
  });
  await expect(handle.flush!(call)).rejects.toMatchObject({ name: 'EngineError', code: 'NODE_STALE', retryable: true });
});

it('streams file-backed events above the JSON string limit and isolates missing files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'binary-test-'));
  const file = join(root, 'large');
  try {
    await writeFile(file, 'begin');
    await truncate(file, 400 * 1024 * 1024);
    const data = await openAsBlob(file, { type: 'video/webm' });
    const slow = { ...call, timeoutMs: 20_000 };
    const events: EngineEvent[] = [];
    let pending = true;
    const { start } = await setup(({ onEvent }) => ({
      artifacts: {
        async screenshot() {
          return new Blob(['png'], { type: 'image/png' });
        },
        async startVideo() {},
        async stopVideo() {
          return [{ data: data.slice(0, 5, 'video/webm'), startedAt: new Date().toISOString() }];
        },
      },
      async flush() {
        if (!pending) return;
        pending = false;
        onEvent?.({ type: 'download', data });
        onEvent?.({ type: 'navigation', line: 'after' });
      },
      async dispose() {},
    }));
    const runtime = await start();
    const handle = await runtime.launch({ signal, onEvent: (event) => events.push(event) });
    await handle.flush!(slow);
    expect(events.map((e) => e.type)).toEqual(['download', 'navigation']);
    const event = events[0] as Extract<EngineEvent, { type: 'download' }>;
    expect(event.data.size).toBe(419430400);
    expect(await event.data.slice(0, 5).text()).toBe('begin');
    const segment = (await handle.artifacts!.stopVideo!(slow))[0]!;
    expect('data' in segment && (await segment.data.text())).toBe('begin');
    await rm(file);
    pending = true;
    await handle.flush!(slow);
    await expect(handle.artifacts!.stopVideo!(slow)).rejects.toThrow('binary transfer failed');
    expect(events.slice(2)).toMatchObject([
      { type: 'notice', message: expect.stringContaining('binary') },
      { type: 'navigation' },
    ]);
    const shot = await handle.artifacts!.screenshot({}, call);
    expect(shot.type).toBe('image/png');
    expect(await shot.text()).toBe('png');
    await handle.dispose({ signal });
    await runtime.dispose({ signal });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it('creates the hosted engine from the options the runner config gave the factory', async () => {
  const created: unknown[] = [];
  let engines = 0;
  const scripted = (options: unknown): Engine => {
    engines += 1;
    return defineEngine({
      name: 'scripted',
      version: '1.2.3',
      platform: 'test',
      appIdentity: () => 'scripted',
      async start({ services }) {
        created.push(options, services);
        return {
          async launch(launch) {
            created.push(launch.overrides);
            return { dispose: async () => {} };
          },
          dispose: async () => {},
        };
      },
    });
  };
  const { options } = await setup(undefined, {}, false, undefined, scripted);
  const script = () => 'runs in the app';
  const services = { kiosk: { url: 'http://kiosk', since: new Date(5), key: new Uint8Array([1, 2]), down: new Error('offline'), stop() {} } };
  const runtime = await remote({ ...options, engine: scripted, options: { locale: 'pl-PL', sizes: [1, undefined], script, since: new Date(5), match: /a+/gi } }).start!({ ...input, services });
  await runtime.launch({ signal, overrides: { until: new Date(9) } });
  expect(created.pop()).toEqual({ until: new Date(9) });
  const served = created.pop() as typeof services;
  expect(served).toEqual({ kiosk: { url: 'http://kiosk', since: new Date(5), key: new Uint8Array([1, 2]), down: expect.any(Error), stop: expect.any(Function) } });
  expect((served.kiosk.down as Error).message).toBe('offline');
  expect(() => served.kiosk.stop()).toThrow('services.kiosk.stop');
  expect(created).toEqual([{ locale: 'pl-PL', sizes: [1, undefined], script: expect.any(Function), since: new Date(5), match: /a+/gi }]);
  const hosted = (created[0] as { script: () => string }).script;
  expect(String(hosted)).toBe(String(script));
  expect(hosted).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  expect(() => remote({ ...options, engine: scripted, options: { seen: new Map() } })).toThrow(
    expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('options.seen') }),
  );
  const open = (id: string) =>
    fetch(options.endpoint + '/run', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token },
      body: JSON.stringify({ protocol: 9, name: 'scripted', version: '1.2.3', platform: 'test', id, options: { o: { locale: { z: 1 } } } }),
    });
  const before = engines;
  expect((await open('second-runner-lease')).status).toBe(409);
  expect(engines).toBe(before);
  await runtime.dispose({ signal });
  expect(await (await open('second-runner-lease')).text()).toContain('Invalid remote engine options.locale');
});
