import net from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { engineApp } from '@e2e-dev/core/lib/config/app';
import { assignPorts, type PortAssignments } from '@e2e-dev/core/lib/config/resolve';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { stubEngine } from '../helpers/fake-engine.ts';
import type { TargetApp } from '@e2e-dev/core/lib/types';
import { allocateAppPorts, allocateTargetPorts } from '../../src/run/app-ports.ts';

const ROOT = '/tmp/e2e-app-ports';

/** Tries to bind a port and closes the listener if it succeeds. */
async function bind(port: number): Promise<void> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/** Resolves one web target per declaration, named after its key, then assigns `ports`. */
function configOf(apps: Readonly<Record<string, TargetApp>>, ports: PortAssignments = {}) {
  const config = resolveConfig(
    {
      targets: Object.entries(apps).map(([name, app]) => ({
        name,
        engine: stubEngine('web', 'fake'),
        app,
      })),
    },
    { projectRoot: ROOT, env: {} as NodeJS.ProcessEnv },
  );
  return assignPorts(config, ports);
}

/** One target named web, with its free port assigned `port`. */
function webOf(app: TargetApp, port?: number) {
  return configOf({ web: app }, port === undefined ? {} : { web: port });
}

describe('an app URL on a free port', () => {
  it('keeps the declared :0 URL and asks for a port until one is assigned', () => {
    const config = webOf({ url: 'http://127.0.0.1:0', command: { executable: 'pnpm', args: ['dev'] } });
    const app = config.targets[0]!.app;
    expect(app.base?.href).toBe('http://127.0.0.1:0/');
    expect(app.portRequest).toEqual({ host: '127.0.0.1', port: undefined });
    expect(app.site).toBe('127.0.0.1');
    expect(app.readyUrl).toBe('http://127.0.0.1:0/');
    expect(app.identity).toBe('http://127.0.0.1:0/');
    expect(webOf({ url: 'http://localhost:3000' }).targets[0]!.app.portRequest).toBeUndefined();
    expect(webOf({}).targets[0]!.app.portRequest).toBeUndefined();
  });

  it('substitutes the assigned port in the base URL and the default readyUrl, keeping the identity', () => {
    const declaration: TargetApp = { url: 'http://127.0.0.1:0/shop/', command: { executable: 'pnpm', args: ['dev'] } };
    const pending = webOf(declaration);
    const assigned = assignPorts(pending, { web: 4321 });
    const app = assigned.targets[0]!.app;
    expect(app.base).toEqual({ href: 'http://127.0.0.1:4321/shop/', origin: 'http://127.0.0.1:4321', basePath: '/shop/' });
    expect(app.portRequest).toEqual({ host: '127.0.0.1', port: 4321 });
    expect(app.readyUrl).toBe('http://127.0.0.1:4321/shop/');
    // Engines scope injected credentials to the origin on the assigned port, never the declared :0.
    expect(engineApp(app).origin).toBe('http://127.0.0.1:4321');
    expect(engineApp(app).base?.href).toBe('http://127.0.0.1:4321/shop/');
    expect(engineApp(pending.targets[0]!.app).origin).toBeUndefined();
    // Unassigned, the :0 URL resolves nothing: a relative URL needs the port the run gives it.
    expect(engineApp(pending.targets[0]!.app).base).toBeUndefined();
    expect(app.identity).toBe(pending.targets[0]!.app.identity);
    expect(app.identity).toBe('http://127.0.0.1:0/shop/');
    expect(assigned.configDigest).toBe(pending.configDigest);
    expect(assigned.ports).toEqual({ web: 4321 });
    // A target that named its port ignores an assignment.
    expect(webOf({ url: 'http://localhost:3000' }, 4321).targets[0]!.app.base?.origin).toBe('http://localhost:3000');
  });

  it('expands {port} in the command and its readiness URL to the app port', () => {
    const app = webOf(
      {
        url: 'http://127.0.0.1:0',
        readyUrl: 'http://127.0.0.1:{port}/health',
        command: {
          executable: 'pnpm',
          args: ['dev', '--port', '{port}'],
          env: { PORT: '{port}', ORIGIN: 'http://127.0.0.1:{port}', NODE_ENV: 'test' },
        },
      },
      4321,
    ).targets[0]!.app;
    expect(app.command).toEqual({
      executable: 'pnpm',
      args: ['dev', '--port', '4321'],
      env: { PORT: '4321', ORIGIN: 'http://127.0.0.1:4321', NODE_ENV: 'test' },
    });
    expect(app.readyUrl).toBe('http://127.0.0.1:4321/health');
  });

  it('expands {port} to the fixed or default port of app.url, and refuses it without one', () => {
    expect(webOf({ url: 'http://localhost:3000', command: { executable: 'pnpm', env: { PORT: '{port}' } } }).targets[0]!.app.command?.env).toEqual({ PORT: '3000' });
    expect(webOf({ url: 'https://app.test', command: { executable: 'pnpm', args: ['{port}'] } }).targets[0]!.app.command?.args).toEqual(['443']);
    expect(() => webOf({ command: { executable: 'npx', args: ['expo', 'start', '--port', '{port}'] }, readyUrl: 'http://127.0.0.1:8081/status' })).toThrow(
      'target "web" app.command.args uses {port}, but the target declares no url to take the port from',
    );
    expect(() => webOf({ command: { executable: 'node' }, readyUrl: 'http://127.0.0.1:{port}/' })).toThrow(
      'target "web" app.readyUrl uses {port}, but the target declares no url to take the port from',
    );
  });

  it('refuses a free port nothing starts on, and reuseExisting on one', () => {
    expect(() => webOf({ url: 'http://127.0.0.1:0' })).toThrow(
      'target "web" app.url asks for a free port (port 0), but nothing starts on it: add app.command to start the app there on {port}',
    );
    expect(() => webOf({ url: 'http://127.0.0.1:0', command: { executable: 'pnpm', reuseExisting: true } })).toThrow(
      'target "web" app.command.reuseExisting cannot find an app already running on a free port: port 0 is a new port every run; give the app a fixed port, or drop reuseExisting',
    );
  });
});

describe('allocateAppPorts', () => {
  it('reserves a distinct free port per target and leaves the rest alone', async () => {
    const declared: Record<string, TargetApp> = {
      a: { url: 'http://127.0.0.1:0', command: { executable: 'pnpm', env: { PORT: '{port}' } } },
      // Only IPv4 loopback is bound here: a CI host without ::1 must not fail this.
      b: { url: 'http://127.0.0.1:0', command: { executable: 'pnpm', args: ['b'] } },
      fixed: { url: 'http://127.0.0.1:3000' },
      none: {},
    };
    const config = configOf(declared);
    using allocation = await allocateAppPorts(config);
    const allocated = allocation.config;
    const [a, b, fixed, none] = allocated.targets.map((target) => target.app);
    const portA = allocated.ports['a']!;
    const portB = allocated.ports['b']!;
    expect(portA).toBeGreaterThan(0);
    expect(portB).toBeGreaterThan(0);
    expect(portA).not.toBe(portB);
    expect(Object.keys(allocated.ports).toSorted()).toEqual(['a', 'b']);
    expect(a!.base?.origin).toBe(`http://127.0.0.1:${portA}`);
    expect(a!.command?.env).toEqual({ PORT: String(portA) });
    expect(b!.base?.origin).toBe(`http://127.0.0.1:${portB}`);
    expect(fixed!.base?.origin).toBe('http://127.0.0.1:3000');
    expect(none!.base).toBeUndefined();
    expect(allocated.configDigest).toBe(config.configDigest);
    // Nothing left to assign: the config passes through untouched.
    using again = await allocateAppPorts(allocated);
    expect(again.config).toBe(allocated);
    expect(again.reservations.size).toBe(0);
    // A worker handed the same ports resolves the same URLs.
    expect(configOf(declared, allocated.ports).targets.map((target) => target.app)).toEqual(allocated.targets.map((target) => target.app));
    await expect(bind(portA)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    await expect(bind(portB)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    allocation.reservations.get('a')!.release();
    await bind(portA);
    await expect(bind(portB)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    allocation.release();
    await bind(portB);
  });

  it('skips the fixed app and readiness ports before their command binds', async () => {
    const app = {
      url: 'http://127.0.0.1:3000',
      readyUrl: 'http://localhost:3001/health',
      command: { executable: 'pnpm' },
    };
    const config = configOf({ fixed: app, dynamic: { url: 'http://127.0.0.1:0', command: app.command } });
    const candidates = [3000, 3001, 3002].map((port) => {
      const server = net.createServer();
      vi.spyOn(server, 'listen').mockImplementationOnce((...args: unknown[]) => {
        const listening = args.at(-1);
        if (typeof listening === 'function') queueMicrotask(() => listening());
        return server;
      });
      vi.spyOn(server, 'address').mockReturnValue({ address: '127.0.0.1', family: 'IPv4', port });
      vi.spyOn(server, 'listening', 'get').mockReturnValue(true);
      const close = vi.spyOn(server, 'close').mockReturnValue(server);
      return { server, close };
    });
    const createServer = vi.spyOn(net, 'createServer');
    for (const { server } of candidates) createServer.mockReturnValueOnce(server);
    try {
      using allocated = await allocateAppPorts(config);
      expect(allocated.config.ports['dynamic']).toBe(3002);
      expect(candidates[0]!.close).toHaveBeenCalledTimes(1);
      expect(candidates[1]!.close).toHaveBeenCalledTimes(1);
      expect(candidates[2]!.close).not.toHaveBeenCalled();
    } finally {
      createServer.mockRestore();
    }
  });

  it('allocates one target alone when a session opens it', async () => {
    const start = { executable: 'pnpm', args: ['dev'] };
    const config = configOf({ a: { url: 'http://127.0.0.1:0', command: start }, b: { url: 'http://127.0.0.1:0', command: start } });
    const controller = new AbortController();
    using allocated = await allocateTargetPorts(config, config.targets[1]!, controller.signal);
    expect(Object.keys(allocated.config.ports)).toEqual(['b']);
    expect(allocated.config.targets[0]!.app.portRequest?.port).toBeUndefined();
    expect(allocated.target.app.base?.origin).toBe(`http://127.0.0.1:${allocated.config.ports['b']}`);
    expect(allocated.config.targets[1]).toBe(allocated.target);
    const port = allocated.config.ports['b']!;
    await expect(bind(port)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    controller.abort();
    await bind(port);
  });

  it('releases reservations and stops allocating when a bind is cancelled', async () => {
    const app = { url: 'http://127.0.0.1:0', command: { executable: 'pnpm' } };
    const config = configOf({ first: app, second: app, third: app });
    const controller = new AbortController();
    const first = net.createServer();
    const second = net.createServer();
    const firstClose = vi.spyOn(first, 'close');
    const secondClose = vi.spyOn(second, 'close');
    vi.spyOn(second, 'listen').mockImplementationOnce(() => {
      queueMicrotask(() => {
        controller.abort();
        second.emit('error', new Error('bind failed after cancellation'));
      });
      return second;
    });
    const createServer = vi.spyOn(net, 'createServer').mockReturnValueOnce(first).mockReturnValueOnce(second);
    try {
      using allocation = await allocateAppPorts(config, controller.signal);
      expect(allocation.config).toBe(config);
      expect(allocation.reservations.size).toBe(0);
      expect(createServer).toHaveBeenCalledTimes(2);
      expect(firstClose).toHaveBeenCalledTimes(1);
      expect(secondClose).toHaveBeenCalledTimes(1);
    } finally {
      createServer.mockRestore();
    }
  });

  it('releases earlier reservations when a later bind fails', async () => {
    const app = { url: 'http://127.0.0.1:0', command: { executable: 'pnpm' } };
    const first = net.createServer();
    const second = net.createServer();
    vi.spyOn(first, 'listen').mockImplementationOnce((...args: unknown[]) => {
      const listening = args.at(-1);
      if (typeof listening === 'function') queueMicrotask(() => listening());
      return first;
    });
    vi.spyOn(first, 'address').mockReturnValue({ address: '127.0.0.1', family: 'IPv4', port: 4321 });
    vi.spyOn(first, 'listening', 'get').mockReturnValue(true);
    const close = vi.spyOn(first, 'close').mockImplementation((callback) => {
      callback?.();
      return first;
    });
    vi.spyOn(second, 'listen').mockImplementationOnce(() => {
      queueMicrotask(() => second.emit('error', new Error('bind failed')));
      return second;
    });
    const createServer = vi.spyOn(net, 'createServer').mockReturnValueOnce(first).mockReturnValueOnce(second);
    try {
      await expect(allocateAppPorts(configOf({ a: app, b: app }))).rejects.toMatchObject({
        code: 'INVALID_APP_URL', message: expect.stringContaining('target "b"'),
      });
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      createServer.mockRestore();
    }
  });
});
