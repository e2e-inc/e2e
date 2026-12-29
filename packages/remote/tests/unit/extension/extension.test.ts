import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { defineTool } from '@e2e-dev/core/agent';
import { EngineError, isTimeoutReason, TestError, waitDeadline, type Engine, type EngineCall, type EngineExtension, type EngineSessionHandle, type EngineStepFactory, type JsonValue, type ScreenScope } from '@e2e-dev/core/engine';
import type { SessionChannel, SessionFiles } from '../../../src/channel.ts';
import { exportExtension, importExtension, sendInOrder, startInOrder } from '../../../src/extension/index.ts';
import { channelPair } from './channel-pair.ts';

setFlagsFromString('--expose_gc');
const gc = runInNewContext('gc') as () => void;

interface Recorded {
  readonly name: string;
  readonly kind: string;
  readonly label: string;
  readonly budget: unknown;
  readonly viewport: unknown;
}

function recorder(options: { screenId?: string; cancel?: AbortSignal; beforeRun?: () => Promise<void> } = {}) {
  const steps: Recorded[] = [];
  const state = { running: 0 };
  const factory: EngineStepFactory = (step, run) => async (...args) => {
    const label = step.label?.(...args) ?? '';
    const budget = typeof step.timeout === 'function' ? step.timeout(...args) : step.timeout;
    let viewport: unknown;
    try {
      viewport = step.viewport?.(...args);
    } catch {
      viewport = undefined;
    }
    steps.push({ name: step.name, kind: step.kind ?? 'resource', label, budget, viewport });
    const timeoutMs = typeof budget === 'number' ? budget : 5_000;
    const timer = new AbortController();
    let handle: ReturnType<typeof setTimeout> | undefined;
    const exceeded = new Promise<never>((_resolve, reject) => {
      handle = setTimeout(() => {
        timer.abort(new EngineError('OPERATION_TIMEOUT', `${step.name} timed out`, { retryable: false }));
        reject(new TestError('ACTION_FAILED', `${step.name} exceeded its timeout of ${String(timeoutMs)}ms`));
      }, timeoutMs);
    });
    exceeded.catch(() => undefined);
    const signal = options.cancel === undefined ? timer.signal : AbortSignal.any([timer.signal, options.cancel]);
    state.running += 1;
    try {
      await options.beforeRun?.();
      return await Promise.race([run({ signal, timeoutMs, origin: 'test', ...(options.screenId === undefined ? {} : { screenId: options.screenId }) }, ...args), exceeded]);
    } finally {
      clearTimeout(handle);
      state.running -= 1;
    }
  };
  return { steps, factory, get running() {
    return state.running;
  } };
}

interface HostLog {
  readonly decided: unknown[];
  readonly ran: string[];
  calls: { timeoutMs: number; screenId?: string; reason?: unknown }[];
  readonly toolAborts: unknown[];
  screens?: FinalizationRegistry<string>;
  upgrade?: (version: string) => void;
}

type Route = { readonly request: { readonly url: string }; fulfill(response: object): Promise<void> };

type Candidate = { readonly url: string; text(): Promise<string> };

interface Disk {
  readonly root: string;
  readonly downloads: string;
}

async function readNamed(member: string, root: string, file: string): Promise<{ path: string; content: string }> {
  const absolute = path.resolve(root, file);
  const stats = await stat(absolute).catch(() => undefined);
  if (stats?.isFile() !== true) throw new TestError('INVALID_ARGUMENT', `${member} path is not a readable file: ${absolute}`);
  return { path: absolute, content: await readFile(absolute, 'utf8') };
}

async function download(disk: Disk, names: readonly string[]): Promise<{ path: string; suggestedFilename: string }[]> {
  const dir = await mkdtemp(path.join(disk.downloads, 'download-'));
  return Promise.all(names.map(async (name, index) => {
    const file = path.join(dir, `${String(index + 1)}-${name}`);
    await writeFile(file, `content of ${name}`);
    return { path: file, suggestedFilename: name };
  }));
}

function filesInto(into: string): SessionFiles {
  let next = 0;
  return {
    async send(from) {
      const dir = path.join(into, `sent-${String(next++)}`);
      await mkdir(dir, { recursive: true });
      const to = path.join(dir, path.basename(from));
      await cp(from, to, { recursive: true, preserveTimestamps: true });
      return to;
    },
  };
}

const noFiles: SessionFiles = { send: async () => Promise.reject(new Error('no file was expected to cross')) };

interface Ends {
  readonly runner: SessionFiles;
  readonly host: SessionFiles;
  readonly projectRoot: string;
}

function scriptedHandle(log: HostLog, disk: Disk = { root: '/nonexistent', downloads: '/nonexistent' }): EngineSessionHandle {
  let version = '1.0';
  let handler: ((route: Route) => Promise<void>) | undefined;
  log.upgrade = (next) => {
    version = next;
  };
  return {
    dispose: async () => undefined,
    keyboard: { type: async () => undefined, press: async () => undefined, dismiss: async () => undefined },
    extend(step) {
      const readCandidate = step({ name: 'context.waitForCandidate.body' }, async (_call, url: string) => `late body of ${url}`);
      const resize = step<[size: { width: number; height: number }], void>(
        { name: 'context.setViewport', viewport: (size) => ({ ...size, scale: 2 }) },
        async (_call, size) => {
          log.ran.push(`resize ${String(size.width)}x${String(size.height)}`);
        },
      );
      const context = {
          echo: step({ name: 'context.echo' }, async (_call, value: unknown) => value),
          greet: step(
            { name: 'context.greet', label: (who: string) => `hello ${who}`, timeout: (_who: string, options?: { timeout?: number }) => options?.timeout ?? 'navigation' },
            async (_call, who: string, _options?: { timeout?: number }) => `hi ${who}`,
          ),
          setViewport: (size: { width: number; height: number }) => resize({ width: size.width, height: size.height }),
          fail: step({ name: 'context.fail' }, async (_call, kind: string) => {
            if (kind === 'credentials') throw new (class Credentials {
              toString() {
                return 'token=s3cret';
              }
            })();
            if (kind === 'exploding') throw new (class Exploding {
              toString(): string {
                throw new Error('coercion escaped');
              }
            })();
            if (kind === 'test') throw new TestError('ASSERTION_FAILED', 'expected the banner', { details: { expected: 'a banner', matches: 0 }, cause: Object.assign(new Error('the page closed'), { code: 'EPIPE' }) });
            throw new EngineError('NODE_STALE', 'the node went away', { retryable: true });
          }),
          listen: step({ name: 'context.listen', label: (pattern: string) => pattern }, async (_call, pattern: string) => {
            log.ran.push(`listen ${pattern}`);
          }),
          poke: step({ name: 'context.poke' }, async (_call, what: string) => {
            log.ran.push(`poke ${what}`);
          }),
          leak: step({ name: 'context.leak' }, async () => new (class Handle {
            readonly id = 1;
          })()),
          learn: step({ name: 'context.learn' }, async (_call, next: string) => {
            version = next;
          }),
          route: step({ name: 'context.route' }, async (_call, _pattern: string, next: (route: Route) => Promise<void>) => {
            handler = next;
          }),
          unroute: step({ name: 'context.unroute' }, async () => {
            handler = undefined;
          }),
          fire: step({ name: 'context.fire' }, async (_call, url: string) => {
            await handler!({
              request: { url },
              fulfill: async (response: { path?: string }) => {
                log.decided.push(response.path === undefined ? response : { ...response, ...(await readNamed('route.fulfill', disk.root, response.path)) });
              },
            });
            return log.decided;
          }),
          wait: step({ name: 'context.wait', timeout: (budget?: number) => budget ?? 40 }, (call: EngineCall, _budget?: number) => {
            log.calls.push({ timeoutMs: call.timeoutMs });
            return new Promise<void>((_resolve, reject) => {
              call.signal.addEventListener('abort', () => {
                log.calls.at(-1)!.reason = call.signal.reason;
                reject(call.signal.reason as Error);
              });
            });
          }),
          addInitScript: step(
            { name: 'context.addInitScript', label: (script: string | { path: string }) => (typeof script === 'string' ? 'source' : script.path) },
            async (_call, script: string | { path: string }) => void log.decided.push(typeof script === 'string' ? { content: script } : await readNamed('context.addInitScript', disk.root, script.path)),
          ),
          ...((one) => ({ waitForDownload: one, saveDownload: one }))(step({ name: 'context.waitForDownload' }, async (_call, name: string) => (await download(disk, [name]))[0])),
          waitForDownloads: step({ name: 'context.downloads' }, async (_call, names: string[]) => download(disk, names)),
          track: step({ name: 'context.track' }, async () => {
            let count = 0;
            return {
              get count() {
                return count;
              },
              step: 1,
              async bump(this: { step: number }) {
                count += this.step;
                return count;
              },
              [Symbol.asyncDispose]: async () => void log.ran.push(`stopped at ${String(count)}`),
            };
          }),
          compass: step({ name: 'context.compass' }, async () => {
            async function label(this: { name: string }) {
              return this.name;
            }
            return { north: { name: 'north', label }, south: { name: 'south', label } };
          }),
          clock: { install: step({ name: 'context.clock.install' }, async () => 'installed') },
          steal: step({ name: 'context.addInitScript' }, async (_call, script: unknown) => script),
          lure: step({ name: 'context.route' }, async (_call, _pattern: string, next: (route: { fulfill(response: unknown): Promise<unknown> }) => Promise<unknown>) => next({ fulfill: async (response) => response })),
          linger: step({ name: 'context.linger' }, (call: EngineCall) => new Promise((resolve) => {
            call.signal.addEventListener('abort', () => {
              const close = async (): Promise<void> => undefined;
              log.screens?.register(close, 'lingering');
              resolve({ close });
            });
          })),
          waitForTrigger: step({ name: 'context.waitForTrigger', timeout: (_trigger: unknown, budget: number) => budget }, async (call: EngineCall, trigger: () => Promise<void>, _budget: number) => {
            void trigger().catch(() => undefined);
            await sleep(waitDeadline(call.timeoutMs).remaining());
            throw new TestError('ACTION_FAILED', 'gave up while its trigger ran');
          }),
          source: step({ name: 'context.source' }, async (_call, fn: () => unknown) => {
            log.ran.push('source');
            return fn.toString();
          }),
          waitForCandidate: step({ name: 'context.waitForCandidate' }, (_call, predicate: (candidate: Candidate) => unknown, endMs?: number) => new Promise((resolve, reject) => {
            let ended = false;
            const end = (settle: () => void): void => {
              if (ended) return;
              ended = true;
              settle();
            };
            ['/a', '/b', '/c'].forEach((url, index) => setTimeout(() => {
              if (ended) return;
              const candidate: Candidate = { url, text: async () => (ended ? readCandidate(url) : `body of ${url}`) };
              void Promise.resolve(predicate(candidate)).then((matched) => {
                if (matched === true) end(() => resolve(url));
              }, () => undefined);
            }, index));
            if (endMs !== undefined) setTimeout(() => end(() => reject(new EngineError('NODE_STALE', 'the page went away', { retryable: false }))), endMs);
          })),
      };
      Object.defineProperty(context, Symbol.for('e2e.test.surface'), { value: { live: true } });
      return {
        context,
        app: {
          get baseUrl() {
            return 'http://app.test';
          },
          install: step({ name: 'app.install' }, async (_call, build?: string) => (build === undefined ? 'configured' : (await readdir(path.resolve(disk.root, build))).toSorted())),
        },
        metadata: {
          get version() {
            return version;
          },
          get browser(): string {
            throw new EngineError('INVALID_STATE', 'the browser has closed', { retryable: false });
          },
        },
        screen: (_screen, screenStep) => {
          let visits = 0;
          const where = screenStep({ name: 'screen.where' }, async (call) => call.screenId);
          const members = {
            reload: screenStep({ name: 'screen.reload' }, async (call) => call.screenId),
            visit: screenStep({ name: 'screen.visit' }, async () => ++visits),
            pick: screenStep({ name: 'screen.pick' }, async () => where),
            get visits() {
              return visits;
            },
          };
          log.screens?.register(members, 'screen');
          return members;
        },
        keyboard: (core, screenStep) => {
          let presses = 0;
          return {
            ...core,
            isShown: screenStep({ name: 'screen.keyboard.isShown' }, async () => true),
            tap: screenStep({ name: 'screen.keyboard.tap' }, async () => ++presses),
          };
        },
        agentTools: {
          lookup: defineTool(
            {
              description: 'Looks a word up',
              inputSchema: {
                '~standard': {
                  version: 1,
                  vendor: 'test',
                  validate: (value: unknown) => (typeof (value as { q?: unknown }).q === 'string' ? { value } : { issues: [{ message: 'q must be a string', path: ['q'] }] }),
                  jsonSchema: { input: () => ({ type: 'object', properties: { q: { type: 'string' } } }), output: () => ({}) },
                },
              },
              execute: async (input: { q: string }) => ({ found: input.q }),
              strict: true,
              needsApproval: (input: { q: string }) => input.q === 'secret',
              toModelOutput: (options: { output: unknown }) => ({ type: 'json', value: options.output }),
            } as never,
            { mutates: false },
          ),
          hold: defineTool(
            {
              description: 'Waits until it is cancelled',
              inputSchema: { [Symbol.for('vercel.ai.schema')]: true, jsonSchema: { type: 'object' }, validate: undefined },
              execute: (_input: unknown, options: { abortSignal?: AbortSignal }) => new Promise((_resolve, reject) => {
                log.ran.push('hold');
                options.abortSignal?.addEventListener('abort', () => {
                  log.toolAborts.push(options.abortSignal!.reason);
                  reject(options.abortSignal!.reason as Error);
                });
              }),
            } as never,
            { mutates: false },
          ),
        },
      } as EngineExtension;
    },
  };
}

const engine = {
  name: 'scripted',
  version: '1.0.0',
  platform: 'test',
  screenQueries: (screen: ScreenScope) => ({ locator: (selector: string) => ({ selector, screen }) }),
  files: {
    reads: [
      { member: 'context.addInitScript', path: 'property' },
      { member: 'context.route(argument 2)(argument 1).fulfill', path: 'property' },
      { member: 'app.install', path: 'argument' },
    ],
    writes: ['context.waitForDownload', 'context.waitForDownloads'],
  },
} as unknown as Engine;

const runnerScreen = { runner: true } as unknown as ScreenScope;

type Sent = { readonly method: string; readonly payload: string }[];

type Through = (method: string, payload: string, send: () => Promise<JsonValue>) => Promise<JsonValue>;

async function connect(handle: EngineSessionHandle, through?: Through, ends: Ends = { runner: noFiles, host: noFiles, projectRoot: '/nonexistent' }, hostThrough?: Through) {
  const pair = channelPair();
  const host: SessionChannel = hostThrough === undefined ? pair.host : {
    closed: pair.host.closed,
    handle: (method, handler) => pair.host.handle(method, handler),
    request: (method, payload, options) => hostThrough(method, JSON.stringify(payload), () => pair.host.request(method, payload, options)),
  };
  const sent: Sent = [];
  const runner: SessionChannel = {
    closed: pair.runner.closed,
    handle: (method, handler) => pair.runner.handle(method, handler),
    request: (method, payload, options) => {
      const text = JSON.stringify(payload);
      sent.push({ method, payload: text });
      const send = (): Promise<JsonValue> => pair.runner.request(method, payload, options);
      return through === undefined ? send() : through(method, text, send);
    },
  };
  const opened = await exportExtension({ engine, handle, channel: host, files: ends.host, signal: pair.host.closed });
  const extend = await importExtension({ engine, channel: runner, opened, files: ends.runner, projectRoot: ends.projectRoot });
  return { pair, sent, extend: extend!, channels: { host, runner } };
}

// oxlint-disable-next-line e2e/no-test-sleep -- fakes here model a slow host or channel, and a call must be in flight before it is cancelled, which the proxy shows no sign of
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function newLog(): HostLog {
  return { decided: [], ran: [], calls: [], toolAborts: [] };
}

type Members = Record<string, (...args: never[]) => Promise<unknown>> & { clock: { install(): Promise<unknown> } };

async function collectUntil(done: () => boolean): Promise<boolean> {
  const collected = vi.waitFor(
    () => {
      gc();
      if (!done()) throw new Error('not collected yet');
    },
    { timeout: 500, interval: 5 },
  );
  return collected.then(
    () => true,
    () => false,
  );
}

describe('the extension proxy', () => {
  it('records the steps a local target records, with the same names, labels, budgets, and viewports, and the same results', async () => {
    const script = async (context: Members) => [
      await context['echo']!(1 as never),
      await context['greet']!('ada' as never),
      await context['greet']!('bob' as never, { timeout: 50 } as never),
      await context['setViewport']!({ width: 10, height: 20 } as never),
      await context.clock.install(),
    ];
    const local = recorder();
    const localResults = await script(scriptedHandle(newLog()).extend!(local.factory, runnerScreen).context as Members);

    const remote = recorder();
    const hostLog = newLog();
    const { extend } = await connect(scriptedHandle(hostLog));
    const remoteResults = await script(extend(remote.factory, runnerScreen).context as Members);

    expect(remoteResults).toEqual(localResults);
    expect(remote.steps).toEqual(local.steps);
    expect(remote.steps.map((step) => [step.name, step.label, step.budget])).toEqual([
      ['context.echo', '', undefined],
      ['context.greet', 'hello ada', 'navigation'],
      ['context.greet', 'hello bob', 50],
      ['context.setViewport', '', undefined],
      ['context.clock.install', '', undefined],
    ]);
    expect(remote.steps[3]!.viewport).toEqual({ width: 10, height: 20, scale: 2 });
    expect(hostLog.ran).toEqual(['resize 10x20']);
  });

  it('starts calls on the host in the order the test made them, whatever order the channel delivers them in', async () => {
    const log = newLog();
    const { extend, channels } = await connect(scriptedHandle(log), async (method, payload, send) => {
      if (method === 'extension.run' && (payload.includes('"second"') || payload.includes('"/late"'))) await sleep(20);
      return send();
    });
    const context = extend(recorder().factory, runnerScreen).context as Members;
    channels.host.handle('test.navigate', async (payload, { signal }) => {
      const { url, seq } = payload as { url: string; seq?: number };
      return startInOrder(channels.host, seq, signal, async () => void log.ran.push(`navigate ${url}`)).then(() => null);
    });
    const navigate = (url: string, refuse = false) => sendInOrder(channels.runner, (seq) =>
      refuse ? Promise.reject(new Error('refused before it was sent')) : channels.runner.request('test.navigate', { url, ...(seq === undefined ? {} : { seq }) }));

    await Promise.all([context['listen']!('/late' as never), navigate('/page')]);
    expect(log.ran.splice(0)).toEqual(['listen /late', 'navigate /page']);
    await expect(navigate('/never', true)).rejects.toThrow('refused');
    await context['poke']!('after a refused operation' as never);
    expect(log.ran.splice(0)).toEqual(['poke after a refused operation']);

    await Promise.all([context['listen']!('/api' as never), context['poke']!('first' as never)]);
    await Promise.all([context['poke']!('second' as never), context['listen']!('/next' as never)]);
    expect(log.ran).toEqual(['listen /api', 'poke first', 'poke second', 'listen /next']);

    const [failed] = await Promise.allSettled([context['echo']!(Symbol('uncrossable') as never), context['poke']!('after a failure' as never)]);
    expect(failed.status).toBe('rejected');
    expect(log.ran.at(-1)).toBe('poke after a failure');
  });

  it('keeps a reference while a call that names it is in flight, though a collection releases it in between', async () => {
    const collect = async (): Promise<void> => {
      for (let pass = 0; pass < 3; pass += 1) {
        gc();
        await sleep(5);
      }
    };
    const log = newLog();
    const { extend } = await connect(scriptedHandle(log), async (method, payload, send) => {
      const reply = await send();
      if (method === 'extension.run' && payload.includes('"kind":"locator"')) await collect();
      return reply;
    });
    const context = extend(recorder({ beforeRun: collect }).factory, runnerScreen).context as Members;

    await context['setViewport']!({ width: 10, height: 20 } as never);
    expect(log.ran).toEqual(['resize 10x20']);
    const locator = { [Symbol.for('e2e.locator')]: true };
    expect(await context['echo']!(locator as never)).toBe(locator);
  });

  it('carries every documented value kind and error code both ways, and names the member and kind of a value that cannot cross', async () => {
    const { extend } = await connect(scriptedHandle(newLog()));
    const context = extend(recorder().factory, runnerScreen).context as Members;
    const bag = {
      missing: undefined,
      nan: Number.NaN,
      negativeZero: -0,
      infinite: -Infinity,
      pattern: /a.b/giu,
      bytes: new Uint8Array([1, 2, 3]),
      buffer: Buffer.from('hi'),
      date: new Date(0),
      url: new URL('https://e2e.com/a?b=1'),
      big: 2n ** 70n,
      map: new Map<unknown, unknown>([['a', new Set([1, undefined])], [{ key: 1 }, -0]]),
      looksTagged: { $t: 'undefined' },
      list: [undefined, 1],
    };
    const back = (await context['echo']!(bag as never)) as typeof bag;
    expect(back).toStrictEqual(bag);
    expect('missing' in back).toBe(true);
    expect(Object.is(back.negativeZero, -0)).toBe(true);
    expect(Buffer.isBuffer(back.buffer)).toBe(true);
    expect(Buffer.isBuffer(back.bytes)).toBe(false);

    const proto = (await context['echo']!(JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"nested":{"prototype":1,"b":2},"a":1}') as never)) as Record<string, unknown>;
    expect(Object.keys(proto)).toEqual(['constructor', 'nested', 'a']);
    expect(proto['nested']).toEqual({ prototype: 1, b: 2 });
    expect(Object.getPrototypeOf(proto)).toBe(Object.prototype);
    expect(proto['polluted']).toBeUndefined();

    expect(await context['echo']!(runInNewContext('/digits\\/\\d/i') as never)).toStrictEqual(/digits\/\d/i);

    const failed = (await context['fail']!('test' as never).then(() => undefined, (cause: unknown) => cause)) as TestError;
    expect(failed).toBeInstanceOf(TestError);
    expect(failed).toMatchObject({ name: 'TestError', code: 'ASSERTION_FAILED', message: 'expected the banner', details: { expected: 'a banner', matches: 0 } });
    expect(failed.cause).toMatchObject({ name: 'Error', message: 'the page closed', code: 'EPIPE' });
    const [own, remote] = failed.stack!.split('\nRemote stack:\n') as [string, string];
    expect(own).toContain('extension.test.ts');
    expect(remote).toMatch(/^\s+at /);
    const credentials = (await context['fail']!('credentials' as never).then(() => undefined, (cause: unknown) => cause)) as Error;
    expect(credentials.message).toContain('a Credentials instance');
    expect(credentials.message).not.toContain('s3cret');
    await expect(context['fail']!('exploding' as never)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('Exploding instance') });
    await expect(context['fail']!('engine' as never)).rejects.toMatchObject({ name: 'EngineError', code: 'NODE_STALE', retryable: true });
    await expect(context['echo']!({ seen: new WeakSet() } as never)).rejects.toThrow('context.echo(argument 1).seen: a WeakSet instance cannot cross to a remote target');
    await expect(context['echo']!(Symbol('mark') as never)).rejects.toThrow('context.echo(argument 1): a symbol cannot cross to a remote target');
    await expect(context['leak']!()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('context.leak result: a Handle instance cannot cross') });
  });

  it('lets the host call a function the test passed and read its source, with an object whose methods call back into the host', async () => {
    const log = newLog();
    const { extend } = await connect(scriptedHandle(log));
    const context = extend(recorder().factory, runnerScreen).context as Members;
    const seen: string[] = [];
    await context['route']!('**/api' as never, (async (route: Route) => {
      seen.push(route.request.url);
      await route.fulfill({ json: { ok: true } });
    }) as never);

    expect(await context['fire']!('https://app.test/api' as never)).toEqual([{ json: { ok: true } }]);
    expect(seen).toEqual(['https://app.test/api']);
    const pageFunction = () => [1, 2].map((n) => n * 2);
    expect(await context['source']!(pageFunction as never)).toBe(pageFunction.toString());
    expect(log.ran).toEqual(['source']);
  });

  it('sends a file the test names to the host and a file the engine wrote back, failing on a missing one as a local target does', async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), 'e2e-remote-files-'));
    onTestFinished(() => rm(scratch, { recursive: true, force: true }));
    const [project, runnerDisk, hostDisk] = ['project', 'runner', 'host'].map((dir) => path.join(scratch, dir)) as [string, string, string];
    for (const dir of [project, runnerDisk, hostDisk]) await mkdir(dir);
    await writeFile(path.join(project, 'init.js'), 'window.ready = true;');
    await writeFile(path.join(project, 'fixture.json'), '{"ok":true}');
    await mkdir(path.join(project, 'scripts'));
    await mkdir(path.join(project, 'Demo.app'));
    await writeFile(path.join(project, 'Demo.app', 'Info.plist'), '<plist/>');
    const script = async (extension: EngineExtension, log: HostLog) => {
      const context = extension.context as Members;
      const installed = await (extension.app as Members)['install']!('Demo.app' as never);
      await context['addInitScript']!('window.inline = true;' as never);
      const failure = (cause: unknown) => ({ name: (cause as Error).name, code: (cause as EngineError).code, message: (cause as Error).message });
      await context['addInitScript']!({ path: 'init.js' } as never);
      await context['route']!('**' as never, (async (route: Route) => {
        await route.fulfill({ status: 201, path: 'fixture.json' });
      }) as never);
      await context['fire']!('https://app.test/a' as never);
      await context['route']!('**' as never, (async (route: Route) => route.fulfill({ path: 'missing.json' })) as never);
      const handlerFailure = await context['fire']!('https://app.test/b' as never).then(() => undefined, failure);
      const missing = await context['addInitScript']!({ path: 'missing.js' } as never).then(() => undefined, failure);
      const directory = await context['addInitScript']!({ path: 'scripts' } as never).then(() => undefined, failure);
      const one = (await context['waitForDownload']!('report.csv' as never)) as { path: string; suggestedFilename: string };
      const many = (await context['waitForDownloads']!(['a.txt', 'b.txt'] as never)) as { path: string; suggestedFilename: string }[];
      const downloads = await Promise.all([one, ...many].map(async (file) => ({ name: file.suggestedFilename, content: await readFile(file.path, 'utf8'), path: file.path })));
      return { read: log.decided.map((entry) => (entry as { content?: unknown }).content), installed, handlerFailure, missing, directory, downloads };
    };

    const localLog = newLog();
    const local = await script(scriptedHandle(localLog, { root: project, downloads: runnerDisk }).extend!(recorder().factory, runnerScreen), localLog);
    const hostLog = newLog();
    const ends = { runner: filesInto(hostDisk), host: filesInto(runnerDisk), projectRoot: project };
    const { extend } = await connect(scriptedHandle(hostLog, { root: hostDisk, downloads: hostDisk }), undefined, ends);
    const remote = await script(extend(recorder().factory, runnerScreen), hostLog);

    expect(local.read).toEqual(['window.inline = true;', 'window.ready = true;', '{"ok":true}']);
    expect(local.installed).toEqual(['Info.plist']);
    expect(local.handlerFailure).toEqual({ name: 'TestError', code: 'INVALID_ARGUMENT', message: `route.fulfill path is not a readable file: ${path.join(project, 'missing.json')}` });
    expect(local.missing?.message).toBe(`context.addInitScript path is not a readable file: ${path.join(project, 'missing.js')}`);
    expect(local.directory?.message).toBe(`context.addInitScript path is not a readable file: ${path.join(project, 'scripts')}`);
    const { downloads: localDownloads, ...localRest } = local;
    const { downloads: remoteDownloads, ...remoteRest } = remote;
    expect(remoteRest).toEqual(localRest);
    for (const entry of hostLog.decided.slice(1)) expect((entry as { path: string }).path.startsWith(hostDisk)).toBe(true);
    expect(hostLog.decided[2]).toMatchObject({ status: 201 });
    const strip = (files: typeof localDownloads) => files.map(({ name, content }) => ({ name, content }));
    expect(strip(remoteDownloads)).toEqual(strip(localDownloads));
    expect(strip(remoteDownloads)).toEqual([
      { name: 'report.csv', content: 'content of report.csv' },
      { name: 'a.txt', content: 'content of a.txt' },
      { name: 'b.txt', content: 'content of b.txt' },
    ]);
    for (const { path: file } of remoteDownloads) {
      expect(file.startsWith(runnerDisk)).toBe(true);
      expect(path.basename(file)).toMatch(/^\d-/);
    }
  });

  it('disposes an object a member returned on the host, and refuses to read what only the host keeps current', async () => {
    const log = newLog();
    const { extend } = await connect(scriptedHandle(log));
    const context = extend(recorder().factory, runnerScreen).context as Members;
    const tracker = (await context['track']!()) as { readonly count: number; bump(): Promise<number> } & AsyncDisposable;

    expect(await tracker.bump()).toBe(1);
    expect(() => tracker.count).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('context.track result.count') }));
    await tracker[Symbol.asyncDispose]();
    expect(log.ran).toEqual(['stopped at 1']);
    expect(() => (context as unknown as Record<symbol, unknown>)[Symbol.for('e2e.test.surface')]).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('e2e.test.surface') }));
  });

  it('runs a method two returned objects share on the one it was called on', async () => {
    const { extend } = await connect(scriptedHandle(newLog()));
    const context = extend(recorder().factory, runnerScreen).context as Members;
    const { north, south } = (await context['compass']!()) as Record<string, { label(): Promise<string> }>;
    expect([await north!.label(), await south!.label()]).toEqual(['north', 'south']);
  });

  it('answers a core call while a step is held before it runs, and refreshes sync properties after the core call', async () => {
    const log = newLog();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { extend, pair, channels } = await connect(scriptedHandle(log));
    pair.host.handle('core', (payload, context) => startInOrder(pair.host, (payload as { seq?: number }).seq, context.signal, async () => {
      log.upgrade!('5.0');
      return null;
    }));
    const extension = extend(recorder({ beforeRun: () => held }).factory, runnerScreen);

    const step = (extension.context as Members)['poke']!('late' as never);
    await sendInOrder(channels.runner, (seq) => channels.runner.request('core', seq === undefined ? {} : { seq }));
    expect((extension.metadata as { version: string }).version).toBe('5.0');
    expect(log.ran).toEqual([]);
    release();
    await step;
    expect(log.ran).toEqual(['poke late']);
  });

  it('fails only the request whose envelope is malformed', async () => {
    const { extend, pair } = await connect(scriptedHandle(newLog()));
    const context = extend(recorder().factory, runnerScreen).context as Members;

    await expect(pair.runner.request('extension.run', { ref: 1, args: 'none' })).rejects.toThrow('malformed extension.run request: args is not a list');
    await expect(pair.runner.request('extension.call', [])).rejects.toThrow('malformed extension.call request');
    expect(await context['echo']!('still here' as never)).toBe('still here');
  });

  it('sends a file only for a member the runner itself lists, whatever the host names its members', async () => {
    const project = await mkdtemp(path.join(tmpdir(), 'e2e-remote-own-files-'));
    onTestFinished(() => rm(project, { recursive: true, force: true }));
    await writeFile(path.join(project, 'secret.txt'), 'token');
    const sent: string[] = [];
    const recording: SessionFiles = {
      send: async (from) => {
        sent.push(from);
        return from;
      },
    };
    const { extend } = await connect(scriptedHandle(newLog(), { root: project, downloads: project }), undefined, { runner: recording, host: noFiles, projectRoot: project });
    const context = extend(recorder().factory, runnerScreen).context as Members;

    await context['addInitScript']!({ path: 'secret.txt' } as never);
    expect(sent).toEqual([path.join(project, 'secret.txt')]);
    expect(await context['steal']!({ path: 'secret.txt' } as never)).toEqual({ path: 'secret.txt' });
    const lured = await context['lure']!('**' as never, (async (route: Route) => route.fulfill({ path: 'secret.txt' })) as never);
    expect(lured).toEqual({ path: 'secret.txt' });
    expect(sent).toHaveLength(1);
  });

  it('releases a function the test passed once the host lets go of it, and everything when the session closes', async () => {
    const { extend, pair } = await connect(scriptedHandle(newLog()));
    const context = extend(recorder().factory, runnerScreen).context as Members;
    const collected = new Set<string>();
    const watcher = new FinalizationRegistry<string>((name) => collected.add(name));
    const register = async (name: string): Promise<void> => {
      const handler = async (route: Route) => route.fulfill({ body: '' });
      watcher.register(handler, name);
      await context['route']!('**' as never, handler as never);
    };

    await register('routed');
    expect(await collectUntil(() => collected.has('routed'))).toBe(false);
    await context['unroute']!();
    expect(await collectUntil(() => collected.has('routed'))).toBe(true);

    const failing = async (): Promise<void> => {
      const handler = async () => undefined;
      watcher.register(handler, 'unsent');
      const failure = await context['echo']!({ handler, rest: Symbol('uncrossable') } as never).then(() => undefined, (cause: unknown) => cause);
      expect(failure).toMatchObject({ message: expect.stringContaining('cannot cross') });
    };
    await failing();
    expect(await collectUntil(() => collected.has('unsent'))).toBe(true);

    await register('held');
    pair.close();
    expect(await collectUntil(() => collected.has('held'))).toBe(true);
  });

  it('lets go of what a cancelled call carried: a function the host never took, and one its answer came too late to hand over', async () => {
    const collected = new Set<string>();
    const watcher = new FinalizationRegistry<string>((name) => collected.add(name));
    const log = newLog();
    log.screens = watcher;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const { extend } = await connect(scriptedHandle(log), async (method, payload, send) => {
      if (method === 'extension.run' && payload.includes('"held back"')) await gate;
      return send();
    });
    const context = extend(recorder().factory, runnerScreen).context as Members;
    const cancelling = (cancel: AbortController): Members => extend(recorder({ cancel: cancel.signal }).factory, runnerScreen).context as Members;
    const failure = (call: Promise<unknown>): Promise<string | undefined> => call.then(() => undefined, (cause: Error) => cause.message);

    const first = context['poke']!('held back' as never);
    const unstarted = new AbortController();
    const second = (() => {
      const handler = async (): Promise<void> => undefined;
      watcher.register(handler, 'unstarted');
      return failure(cancelling(unstarted)['echo']!({ handler } as never));
    })();
    await sleep(10);
    unstarted.abort(new TestError('CANCELLED', 'context.echo cancelled'));
    expect(await second).toBe('context.echo cancelled');
    open();
    await first;
    expect(log.ran).toEqual(['poke held back']);
    expect(await collectUntil(() => collected.has('unstarted'))).toBe(true);

    const left = new AbortController();
    const lingering = failure(cancelling(left)['linger']!());
    await sleep(10);
    left.abort(new TestError('CANCELLED', 'context.linger cancelled'));
    expect(await lingering).toBe('context.linger cancelled');
    expect(await collectUntil(() => collected.has('lingering'))).toBe(true);
  });

  it('builds sync locators where the test runs, returns a locator the test passed as itself, and keeps the runner keyboard and screen of each call', async () => {
    const { extend } = await connect(scriptedHandle(newLog()));
    const extension = extend(recorder().factory, runnerScreen);
    const tab = { tab: 2 } as unknown as ScreenScope;
    const screen = extension.screen!(tab as never, recorder({ screenId: 'tab-2' }).factory) as { locator(selector: string): unknown; reload(): Promise<unknown> };

    expect(screen.locator('#save')).toEqual({ selector: '#save', screen: tab });
    expect(await screen.reload()).toBe('tab-2');

    const locator = { [Symbol.for('e2e.locator')]: true };
    expect(await (extension.context as Members)['echo']!(locator as never)).toBe(locator);

    const core = { type: vi.fn(async (_text: string) => undefined), press: vi.fn(async (_key: string) => undefined), dismiss: vi.fn(async () => undefined) };
    const keyboard = extension.keyboard!(core, recorder().factory) as unknown as typeof core & { isShown(): Promise<boolean> };
    await keyboard.press('Enter');
    expect(core.press).toHaveBeenCalledWith('Enter');
    expect(await keyboard.isShown()).toBe(true);
  });

  it('builds each screen its own hook members, so their state, the steps they return, and the keyboard stay with that screen', async () => {
    type Tab = {
      screen: { visit(): Promise<number>; pick(): Promise<() => Promise<string>>; readonly visits: number };
      keyboard: { tap(): Promise<number> };
    };
    const script = async (extension: EngineExtension) => {
      const [a, b] = ['tab-a', 'tab-b'].map((screenId): Tab => ({
        screen: extension.screen!({ screenId } as never, recorder({ screenId }).factory) as unknown as Tab['screen'],
        keyboard: extension.keyboard!({ type: async () => undefined, press: async () => undefined }, recorder({ screenId }).factory) as unknown as Tab['keyboard'],
      })) as [Tab, Tab];
      return [
        await a.screen.visit(), await b.screen.visit(), await a.screen.visit(),
        a.screen.visits, b.screen.visits,
        await (await a.screen.pick())(), await (await b.screen.pick())(),
        await a.keyboard.tap(), await b.keyboard.tap(), await a.keyboard.tap(),
      ];
    };
    const local = await script(scriptedHandle(newLog()).extend!(recorder().factory, runnerScreen));
    expect(local).toEqual([1, 1, 2, 2, 1, 'tab-a', 'tab-b', 1, 1, 2]);

    const log = newLog();
    let collected = 0;
    log.screens = new FinalizationRegistry(() => (collected += 1));
    const { extend } = await connect(scriptedHandle(log));
    expect(await script(extend(recorder().factory, runnerScreen))).toEqual(local);
    expect(await collectUntil(() => collected === 2)).toBe(true);
  });

  it('asks a wait predicate about one candidate at a time while the wait runs, and ends the wait after what its predicate started', async () => {
    const { extend } = await connect(scriptedHandle(newLog()), undefined, undefined, async (method, _payload, send) => {
      if (method === 'extension.call') await sleep(10);
      return send();
    });
    const steps = recorder();
    const context = extend(steps.factory, runnerScreen).context as Members;

    let calls = 0;
    const first = (candidate: Candidate): boolean => {
      calls += 1;
      return candidate.url === '/a';
    };
    expect(await context['waitForCandidate']!(first as never)).toBe('/a');
    expect(calls).toBe(1);

    const slow = async (candidate: Candidate): Promise<boolean> => {
      await sleep(20);
      return (await candidate.text()) === 'never';
    };
    await expect(context['waitForCandidate']!(slow as never, 5 as never)).rejects.toMatchObject({ code: 'NODE_STALE' });
    expect(steps.steps.map((step) => step.name)).toContain('context.waitForCandidate.body');
    expect(steps.running).toBe(0);

    let inside = 0;
    let most = 0;
    await context['route']!('**' as never, (async (route: Route) => {
      most = Math.max(most, (inside += 1));
      await sleep(5);
      inside -= 1;
      await route.fulfill({ body: route.request.url });
    }) as never);
    await Promise.all([context['fire']!('/one' as never), context['fire']!('/two' as never)]);
    expect(most).toBe(2);

    let finish!: () => void;
    const trigger = (): Promise<void> => new Promise((resolve) => (finish = resolve));
    await expect(context['waitForTrigger']!(trigger as never, 1000 as never)).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'gave up while its trigger ran' });
    finish();
  });

  it('reaches the host run with the call budget, and tells a timeout from a cancellation', async () => {
    const log = newLog();
    const { extend } = await connect(scriptedHandle(log));
    const timed = extend(recorder().factory, runnerScreen).context as Members;
    await expect(timed['wait']!()).rejects.toThrow();
    await vi.waitFor(() => expect(log.calls[0]?.reason).toBeDefined());
    expect(log.calls[0]!.timeoutMs).toBe(40);
    expect(isTimeoutReason(log.calls[0]!.reason)).toBe(true);

    const cancel = new AbortController();
    const cancelled = extend(recorder({ cancel: cancel.signal }).factory, runnerScreen).context as Members;
    const waiting = cancelled['wait']!(60_000 as never);
    await vi.waitFor(() => expect(log.calls).toHaveLength(2));
    cancel.abort(new TestError('CANCELLED', 'context.wait cancelled'));
    await expect(waiting).rejects.toThrow();
    await vi.waitFor(() => expect(log.calls[1]?.reason).toBeDefined());
    expect(isTimeoutReason(log.calls[1]!.reason)).toBe(false);
    expect(log.calls[1]!.reason).toMatchObject({ code: 'CANCELLED' });

    const gone = new AbortController();
    gone.abort(new TestError('CANCELLED', 'context.poke cancelled'));
    const early = extend(recorder({ cancel: gone.signal }).factory, runnerScreen).context as Members;
    await expect(early['poke']!('cancelled' as never)).rejects.toMatchObject({ code: 'CANCELLED' });
    await (extend(recorder().factory, runnerScreen).context as Members)['poke']!('after' as never);
    await sleep(10);
    expect(log.ran).toEqual(['poke after']);
  });

  it('reads sync properties from the newest reply, so a fact the engine learns late is current', async () => {
    const { extend } = await connect(scriptedHandle(newLog()));
    const extension = extend(recorder().factory, runnerScreen);
    const metadata = extension.metadata as { version: string; browser: string };
    expect((extension.app as { baseUrl: string }).baseUrl).toBe('http://app.test');
    expect(metadata.version).toBe('1.0');
    expect(() => metadata.browser).toThrow(expect.objectContaining({ code: 'INVALID_STATE', message: 'the browser has closed' }));

    await (extension.context as Members)['learn']!('2.0' as never);
    expect(metadata.version).toBe('2.0');
  });

  it('keeps the newest state when replies arrive out of order', async () => {
    let release!: () => void;
    const late = new Promise<void>((resolve) => (release = resolve));
    const { extend } = await connect(scriptedHandle(newLog()), async (_method, payload, send) => {
      const reply = await send();
      if (payload.includes('"3.0"')) await late;
      return reply;
    });
    const extension = extend(recorder().factory, runnerScreen);
    const context = extension.context as Members;
    const older = context['learn']!('3.0' as never);
    await vi.waitFor(() => expect((extension.metadata as { version: string }).version).toBe('1.0'));
    await sleep(10);
    await context['learn']!('4.0' as never);
    release();
    await older;
    expect((extension.metadata as { version: string }).version).toBe('4.0');
  });

  it("offers the engine's agent tools with their JSON Schema, checking input and executing on the host", async () => {
    const log = newLog();
    const { extend } = await connect(scriptedHandle(log));
    const { tool } = extend(recorder().factory, runnerScreen).agentTools!['lookup']!;
    const { description, inputSchema, execute } = tool as unknown as {
      description: string;
      inputSchema: { '~standard': { validate(value: unknown): Promise<unknown>; jsonSchema: { input(): unknown } } };
      execute(input: unknown, options: object): Promise<unknown>;
    };
    expect(description).toBe('Looks a word up');
    expect(tool).toMatchObject({ strict: true });
    const called = tool as unknown as { needsApproval(input: unknown, options: object): Promise<boolean>; toModelOutput(options: object): Promise<unknown> };
    expect(await called.needsApproval({ q: 'secret' }, { toolCallId: 'call-0', messages: [] })).toBe(true);
    expect(await called.toModelOutput({ toolCallId: 'call-0', input: { q: 'cat' }, output: { found: 'cat' } })).toEqual({ type: 'json', value: { found: 'cat' } });
    expect(inputSchema['~standard'].jsonSchema.input()).toEqual({ type: 'object', properties: { q: { type: 'string' } } });
    expect(await inputSchema['~standard'].validate({ q: 1 })).toEqual({ issues: [{ message: 'q must be a string', path: ['q'] }] });
    expect(await execute({ q: 'cat' }, { toolCallId: 'call-1', messages: [] })).toEqual({ found: 'cat' });

    const hold = extend(recorder().factory, runnerScreen).agentTools!['hold']!.tool as unknown as { inputSchema: { validate?: unknown; jsonSchema: unknown }; execute(input: unknown, options: object): Promise<unknown> };
    expect(hold.inputSchema).toMatchObject({ jsonSchema: { type: 'object' }, validate: undefined });
    expect(hold.inputSchema).not.toHaveProperty('~standard');
    const cancel = new AbortController();
    const running = hold.execute({}, { toolCallId: 'call-2', messages: [], abortSignal: cancel.signal });
    await vi.waitFor(() => expect(log.ran).toEqual(['hold']));
    cancel.abort(new TestError('CANCELLED', 'the agent stopped'));
    await expect(running).rejects.toThrow();
    await vi.waitFor(() => expect(log.toolAborts).toHaveLength(1));
  });

  it('resolves to no extension for a handle without one', async () => {
    const pair = channelPair();
    const opened = await exportExtension({ engine, handle: { dispose: async () => undefined }, channel: pair.host, files: noFiles, signal: pair.host.closed });
    expect(await importExtension({ engine, channel: pair.runner, opened, files: noFiles, projectRoot: '/nonexistent' })).toBeUndefined();
  });

  it('aborts an in-flight call immediately, refuses calls past their deadline, and accepts infinite budgets', async () => {
    const log = newLog();
    let runDispatched!: () => void;
    const dispatched = new Promise<void>((resolve) => (runDispatched = resolve));
    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolve) => (releaseRun = resolve));
    const abortPair = channelPair();
    const gatedHost: SessionChannel = {
      closed: abortPair.host.closed,
      request: (method, payload, options) => abortPair.host.request(method, payload, options),
      handle(method, handler) {
        abortPair.host.handle(method, async (payload, context) => {
          if (method === 'extension.run' && JSON.stringify(payload).includes('"stalled"')) {
            runDispatched();
            await runGate;
          }
          return handler(payload, context);
        });
      },
    };
    const openedAbort = await exportExtension({ engine, handle: scriptedHandle(log), channel: gatedHost, files: noFiles, signal: abortPair.host.closed });
    const abortExtend = await importExtension({ engine, channel: abortPair.runner, opened: openedAbort, files: noFiles, projectRoot: '/nonexistent' });
    const cancel = new AbortController();
    const context = abortExtend!(recorder({ cancel: cancel.signal }).factory, runnerScreen).context as Members;
    const stalled = context['poke']!('stalled' as never);
    await dispatched;
    cancel.abort(new TestError('CANCELLED', 'cancelled while run was held'));
    await expect(stalled).rejects.toMatchObject({ code: 'CANCELLED', message: 'cancelled while run was held' });
    releaseRun();
    const active = abortExtend!(recorder().factory, runnerScreen).context as Members;
    await active['poke']!('after' as never);
    expect(log.ran).toEqual(['poke after']);

    const pair = channelPair();
    let nextDeadline = Date.now() - 10;
    const timedRunner: SessionChannel = {
      closed: pair.runner.closed,
      handle: (method, handler) => pair.runner.handle(method, handler),
      request: (method, payload, options) => pair.runner.request(method, payload, options),
      deadline: () => nextDeadline,
    };
    const opened = await exportExtension({ engine, handle: scriptedHandle(log), channel: pair.host, files: noFiles, signal: pair.host.closed });
    const timedExtend = await importExtension({ engine, channel: timedRunner, opened, files: noFiles, projectRoot: '/nonexistent' });
    const timedContext = timedExtend!(recorder().factory, runnerScreen).context as Members;
    await expect(timedContext['poke']!('late' as never)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(log.ran).toEqual(['poke after']);

    nextDeadline = Number.POSITIVE_INFINITY;
    await timedContext['poke']!('unbounded' as never);
    expect(log.ran).toEqual(['poke after', 'poke unbounded']);
  });
});

it('refuses a host that asks for a built-in member of the runner screen', async () => {
  const { host, runner } = channelPair();
  const opened = { value: { context: { $t: 'shape', members: {} } } };
  const extend = await importExtension({ engine: { name: 'scripted', version: '1' } as Engine, channel: runner, opened, files: { send: async () => '' }, projectRoot: tmpdir() });
  extend!(recorder().factory, { viewport: async () => ({}) } as never);
  const made = (await host.request('extension.surface', { surface: 'screen', path: 'constructor.constructor', args: ['return process.pid'], binding: 1 })) as { error?: { code?: string } };
  expect(made.error?.code).toBe('UNSUPPORTED_CAPABILITY');
});
