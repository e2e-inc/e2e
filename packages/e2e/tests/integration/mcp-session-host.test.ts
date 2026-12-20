/**
 * The session host in-process on the fake engine: the headed flag reaches the
 * engine, an idle session closes itself, the TTL ends a live session,
 * sessions open side by side up to the limit, hold their
 * engine and config until their attempt is gone, and share one app process,
 * a session opens on a named engine where the project has no config file,
 * a shutdown cancels sessions still opening and waits for them, a cancelled
 * open stops what it started, an `open_session` that fails
 * after the attempt opened tears the attempt down and leaves the host ready
 * for the next one, a session records video only when the agent asks, a
 * suite `run_code` starts runs its tests and hooks on their own attempts, and
 * every open reports one usage summary when it ends.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CallBudget, raceAbort } from '@e2e-dev/core/engine';
import { isAbandonedRejection } from '@e2e-dev/core/lib/internal/abandoned';
import { createFakeEngine, FAKE_APP, type FakeEngineBehavior, type FakeEngineHandle } from '../helpers/fake-engine.ts';
import { freePort } from '../helpers/free-port.ts';
import { gate } from '../helpers/gate.ts';
import { createProject } from '../helpers/run-project.ts';
import { startupLog, writeStartupScripts } from '../helpers/startup-scripts.ts';
import type { EngineSession } from '../../src/session/config.ts';
import type { HeldTestAttachment } from '../../src/run/step-attachment-wire.ts';
import type { McpSessionSummary } from '../../src/session/usage.ts';
import type { RecordingMode } from '../../src/types/project.ts';
import type { TargetApp } from '../../src/types/project.ts';

const sessionModule = new URL('../../dist/session/host.js', import.meta.url).href;
const { SessionHost } = (await import(sessionModule)) as typeof import('../../src/session/host.ts');
const mcpToolsModule = new URL('../../dist/mcp/tools.js', import.meta.url).href;
const { mcpToolSpecs } = (await import(mcpToolsModule)) as typeof import('../../src/mcp/tools.ts');
const resolveModule = new URL('../../dist/config/resolve-run.js', import.meta.url).href;
const { resolveConfig } = (await import(resolveModule)) as typeof import('../../src/config/resolve-run.ts');
const secretsModule = '@e2e-dev/core/lib/secrets';
const { credentials, secrets } = (await import(secretsModule)) as typeof import('@e2e-dev/core/lib/secrets');
const agentModule = '@e2e-dev/core/lib/agent/public';
const { defineTool } = (await import(agentModule)) as typeof import('@e2e-dev/core/lib/agent/public');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fake engines made one per loaded config, as a config file loaded afresh
 * makes them: the nth load gets the nth behavior, the last one repeating.
 */
function engines(...behaviors: FakeEngineBehavior[]): { readonly next: () => FakeEngineHandle; readonly made: FakeEngineHandle[] } {
  const made: FakeEngineHandle[] = [];
  const next = (): FakeEngineHandle => {
    const handle = createFakeEngine({ platform: 'kiosk', ...behaviors[Math.min(made.length, behaviors.length - 1)] });
    made.push(handle);
    return handle;
  };
  return { next, made };
}

describe('SessionHost', { timeout: 60_000 }, () => {
  let dir: string;
  let logs: string[];

  interface HostOptions {
    readonly headed?: boolean;
    readonly actionTimeout?: number;
    readonly cleanupTimeout?: number;
    readonly idleMs?: number;
    readonly ttlMs?: number;
    readonly maxSessions?: number;
    readonly maxSteps?: number;
    readonly video?: RecordingMode;
    /** The target's app; the fake's own URL by default. */
    readonly app?: TargetApp;
    /** Holds every config load until it settles. */
    readonly loaded?: Promise<void>;
    /** Runs while a config file evaluates, as its top-level code would. */
    readonly evaluate?: (configPath: string) => void;
    readonly onSessionEnd?: (summary: McpSessionSummary) => void;
    /** Project tools under `agents.default.tools`. */
    readonly tools?: Record<string, ReturnType<typeof defineTool>>;
    /** Secrets the config declares beside the admin credential. */
    readonly secrets?: Record<string, string>;
    /** The config's `services`. */
    readonly services?: Record<string, unknown>;
    /** Told what each `engine` session asked for. */
    readonly onEngineSession?: (session: EngineSession) => void;
    /** Connects `open_session {attach}` to a held test. */
    readonly connectAttachment?: (id: string, sessionId: string, signal: AbortSignal) => Promise<HeldTestAttachment>;
  }

  /**
   * A host whose configs take their engine from `engine`, called once per
   * load: `() => fake` shares one instance across sessions, as an engine a
   * package creates would; `engines().next` gives each session its own.
   */
  const host = (engine: () => FakeEngineHandle, options: HostOptions = {}) =>
    new SessionHost({
      locateConfig: (requested) => path.join(dir, requested ?? 'e2e.config.ts'),
      loadConfig: async (configPath) => {
        await options.loaded;
        options.evaluate?.(configPath);
        const config = resolveConfig(
          {
            targets: [{ name: 'kiosk', engine: engine().engine, app: options.app ?? FAKE_APP }],
            ...(options.actionTimeout === undefined ? {} : { actionTimeout: options.actionTimeout }),
            ...(options.cleanupTimeout === undefined ? {} : { cleanupTimeout: options.cleanupTimeout }),
            credentials: { admin: { username: 'admin', password: 'kiosk-pw' } },
            ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
            ...(options.services === undefined ? {} : { services: options.services }),
            ...(options.video === undefined ? {} : { video: options.video }),
            ...(options.tools === undefined ? {} : { agents: { default: { tools: options.tools, maxSteps: options.maxSteps } } }),
          } as never,
          { projectRoot: dir, env: {}, configPath },
        );
        return { ...config, configPath };
      },
      loadEngineConfig: async (session) => {
        options.onEngineSession?.(session);
        return resolveConfig({ targets: [{ engine: engine().engine, ...(session.app === undefined ? {} : { app: session.app }) }] } as never, { projectRoot: dir, env: {} });
      },
      env: {},
      headed: options.headed ?? false,
      log: (level, message) => logs.push(`${level}: ${message}`),
      idleMs: options.idleMs,
      ttlMs: options.ttlMs,
      maxSessions: options.maxSessions,
      onSessionEnd: options.onSessionEnd,
      ...(options.connectAttachment === undefined ? {} : { connectAttachment: options.connectAttachment }),
    });

  const sessionId = (opened: { readonly id: string }): string => opened.id;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-mcp-host-'));
    logs = [];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('boots the engine headed when asked and headless otherwise', async () => {
    const fake = createFakeEngine();
    const headed = host(() => fake, { headed: true });
    const { text } = await headed.open({});
    expect(text).toContain('), headed;');
    expect(fake.starts[0]?.headed).toBe(true);
    await headed.close('done');
    const headless = host(() => fake, { headed: false });
    await headless.open({});
    expect(fake.starts[1]?.headed).toBe(false);
    await headless.close('done');
    expect(fake.stats()).toMatchObject({ opens: 2, closes: 2, disposes: 2 });
  });

  it('opens an app.url through openApp when the handle cannot navigate', async () => {
    const fake = createFakeEngine({ device: true });
    const reader = host(() => fake, { app: { url: 'https://example.test/store/' } });
    try {
      expect((await reader.open({})).text).toContain('Screen: revision');
      expect(fake.operations.map(({ method }) => method).filter((name) => name === 'restart' || name === 'observe').slice(0, 2)).toEqual(['restart', 'observe']);
    } finally {
      await reader.close('done');
    }
  });

  it('drafts the configured URL on a handle with navigate and no openApp', async () => {
    const browser = host(engines({ navigateOnly: true }).next, { app: { url: 'https://example.test/store/' } });
    const id = sessionId(await browser.open({}));
    const { result: draft } = await browser.call(id, 'test_lines', {}, { signal: new AbortController().signal });
    expect(draft.content).toEqual([expect.objectContaining({ text: expect.stringContaining('await screen.navigate("/store/");') })]);
    await browser.close('done');
  });

  it('says how the engine opened the pinned app when it logged that, not that it launched it fresh', async () => {
    const fake = createFakeEngine({ device: true, restartLog: 'attached to the copy of Greeter the user already runs (process 42)' });
    const device = host(() => fake, { app: { bundleId: 'com.example.greeter' } });
    const { text } = await device.open({});
    expect(text).toContain('App: com.example.greeter; attached to the copy of Greeter the user already runs (process 42).\n');
    expect(text).not.toContain('launched fresh');
    await device.close('done');
  });

  it("launches a device target's pinned app before the first observation", async () => {
    const fake = createFakeEngine({ device: true, scene: () => [{ id: 'greet', role: 'button', name: 'Greet' }] });
    const device = host(() => fake, { app: { bundleId: 'com.example.greeter' } });
    const { text } = await device.open({});
    expect(text).toContain('App: com.example.greeter, launched fresh.');
    expect(text).toMatch(/\n\nScreen: revision \S+, path \/, \d+ nodes, not listed\..*$/);
    const methods = fake.operations.map((operation) => operation.method);
    expect(methods.indexOf('restart')).toBeGreaterThan(-1);
    expect(methods.indexOf('restart')).toBeLessThan(methods.indexOf('observe'));
    await device.close('done');
  });

  it("opens a path on a device target through its app.linkBase, after the pinned app launched", async () => {
    const fake = createFakeEngine({ device: true, links: true, scene: () => [{ id: 'greet', role: 'button', name: 'Greet' }] });
    const device = host(() => fake, { app: { bundleId: 'com.example.greeter', linkBase: 'greeter://' } });
    const { text } = await device.open({ path: '/orders/42' });
    expect(text).toContain('Session ');
    const methods = fake.operations.map((operation) => operation.method);
    expect(methods.indexOf('restart')).toBeLessThan(methods.indexOf('navigate'));
    expect(fake.callsOf(0, 'session').filter((call) => call.method === 'navigate').map((call) => call.url)).toEqual(['/orders/42']);
    await device.close('done');
  });

  it('refuses a path on a device target with neither app.url nor app.linkBase, and tears the attempt down', async () => {
    const fake = createFakeEngine({ device: true, links: true, scene: () => [{ id: 'greet', role: 'button', name: 'Greet' }] });
    const device = host(() => fake, { app: { bundleId: 'com.example.greeter' } });
    await expect(device.open({ path: '/orders/42' })).rejects.toMatchObject({ code: 'APP_URL_REQUIRED' });
    expect(fake.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 1 });
    // The host is ready for the next session.
    expect((await device.open({})).text).toContain('App: com.example.greeter, launched fresh.');
    await device.close('done');
  });

  it("lets open_session's headed override the server's default either way", async () => {
    const fake = createFakeEngine();
    const summaries: McpSessionSummary[] = [];
    const onSessionEnd = (summary: McpSessionSummary): void => void summaries.push(summary);
    const headless = host(() => fake, { headed: false, onSessionEnd });
    expect((await headless.open({ headed: true })).text).toContain('), headed;');
    await headless.close('done');
    const headed = host(() => fake, { headed: true, onSessionEnd });
    expect((await headed.open({ headed: false })).text).toContain('), headless;');
    await headed.close('done');
    expect(fake.starts.map((start) => start.headed)).toEqual([true, false]);
    expect(summaries.map((summary) => summary.headed)).toEqual([true, false]);
  });

  it('closes an idle session and disposes the engine', async () => {
    const fakes = engines();
    const idle = host(fakes.next, { idleMs: 100 });
    await idle.open({});
    expect(idle.isOpen).toBe(true);
    await expect.poll(() => idle.isOpen, { timeout: 5_000 }).toBe(false);
    expect(logs.some((line) => line.includes('idle for'))).toBe(true);
    expect(fakes.made[0]!.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 1 });
  });

  it('ends a session at its deadline', async () => {
    const fakes = engines();
    const short = host(fakes.next, { ttlMs: 500 });
    await short.open({});
    await expect.poll(() => short.isOpen, { timeout: 5_000 }).toBe(false);
    await expect.poll(() => logs.some((line) => line.includes('exceeded its 500 ms timeout')), { timeout: 5_000 }).toBe(true);
    expect(fakes.made[0]!.stats()).toMatchObject({ closes: 1, disposes: 1 });
  });

  it('keeps the credential registry of a session opened while the previous one closes', async () => {
    const fakes = engines();
    const first = host(fakes.next);
    await first.open({});
    const closing = first.close('done');
    const second = host(fakes.next);
    await second.open({});
    await closing;
    expect(credentials.user('admin').username).toBe('admin');
    await second.close('done');
    expect(() => credentials.user('admin')).toThrow(/only available while the e2e runner is active/);
  });

  it('fails close_session on a detach the run never acknowledged, and still lets the session go', async () => {
    const ended = new AbortController();
    const timedOut = Object.assign(new Error('the run did not acknowledge detach within 60 s, so the session closed without its reply'), { code: 'NO_SESSION' });
    const attachment: HeldTestAttachment = {
      opening: { target: 'kiosk', platform: 'kiosk', engine: { name: 'fake', version: '1.0.0' }, headed: false, projectTools: [], summary: '', catalog: [], tools: [], observation: '' },
      signal: ended.signal,
      detail: () => Promise.reject(new Error('unused')),
      call: () => Promise.reject(new Error('unused')),
      // As the real client does at its detach timeout: the detach fails and the attachment ends.
      detach: () => {
        ended.abort(timedOut);
        return Promise.reject(timedOut);
      },
    };
    const attached = host(engines().next, { connectAttachment: async () => attachment });
    const id = sessionId(await attached.open({ attach: 'held' }));
    await expect(attached.close('done', id)).rejects.toMatchObject({ code: 'NO_SESSION', message: expect.stringContaining('did not acknowledge detach') });
    expect((await attached.close('done')).text).toBe('No session is open.');
  });

  it('closes every session at shutdown when one close fails, and waits for the others', async () => {
    // The second session takes a while to close, so it is still closing when the first one fails.
    const fakes = engines({}, { onClose: async () => void (await sleep(300)) });
    let ends = 0;
    const failing = host(fakes.next, {
      maxSessions: 2,
      onSessionEnd: () => {
        ends += 1;
        if (ends === 1) throw new Error('session end hook failed');
      },
    });
    const first = sessionId(await failing.open({}));
    const second = sessionId(await failing.open({}));
    const summary = await failing.closeAll('server shutdown');
    expect(summary).toContain(`Session ${first} did not close cleanly (server shutdown): session end hook failed`);
    expect(summary).toContain(`Session ${second} closed (server shutdown)`);
    expect(ends).toBe(2);
    const each = expect.objectContaining({ closes: 1, disposes: 1 });
    expect(fakes.made.map((fake) => fake.stats())).toEqual([each, each]);
  });

  it('opens sessions side by side up to the limit, and a call names its session while several are open', async () => {
    const fakes = engines();
    const pair = host(fakes.next, { maxSessions: 2 });
    const opened = await Promise.all([pair.open({}), pair.open({})]);
    const [first, second] = opened.map(sessionId) as [string, string];
    expect(first).not.toBe(second);
    expect(opened[0].text).toContain(`Pass session "${first}" to tools, call, and close_session.`);
    await expect(pair.open({})).rejects.toMatchObject({
      code: 'SESSION_OPEN',
      message: `no session slot is free (e2e mcp --max-sessions 2): ${first} on "kiosk", ${second} on "kiosk"; close_session one first`,
    });
    expect(() => pair.catalog(undefined, undefined)).toThrow(`2 sessions are open; pass session to name one: ${first} on "kiosk", ${second} on "kiosk"`);
    expect((await pair.catalog(second, undefined)).text).toContain(`Session ${second} on target "kiosk"`);
    await expect(pair.close('done')).rejects.toMatchObject({ code: 'SESSION_REQUIRED' });

    expect((await pair.close('done', first)).text).toContain(`Session ${first} closed (done)`);
    expect(() => pair.catalog(first, undefined)).toThrow(`session "${first}" ended: done; call open_session for a new one`);
    expect((await pair.catalog(undefined, undefined)).text).toContain(`Session ${second} on target "kiosk"`);
    expect(await pair.closeAll('server shutdown')).toContain(`Session ${second} closed (server shutdown)`);
    expect(await pair.closeAll('server shutdown')).toBeUndefined();
    const each = expect.objectContaining({ opens: 1, closes: 1, disposes: 1 });
    expect(fakes.made.map((fake) => fake.stats())).toEqual([each, each]);
  });

  it('counts a session booting its first screen once against the limit', async () => {
    const navigating = gate();
    const held = gate();
    const pair = host(engines({ onNavigate: () => (navigating.open(), held.promise) }, {}).next, { maxSessions: 2 });
    const first = pair.open({});
    await navigating.promise;
    const second = sessionId(await pair.open({}));
    held.open();
    const firstId = sessionId(await first);
    expect(second).not.toBe(firstId);
    await pair.close('done', firstId);
    await pair.close('done', second);
  });

  it('refuses a second session on an engine instance another session drives', async () => {
    const fake = createFakeEngine();
    const shared = host(() => fake, { maxSessions: 2 });
    const first = sessionId(await shared.open({}));
    await expect(shared.open({})).rejects.toMatchObject({
      code: 'ENGINE_IN_USE',
      message: `target "kiosk" gets its engine instance from a package, so every session shares it, and session ${first} is driving it; create the engine in the config or a file it imports by path, or close_session ${first} first`,
    });
    await shared.close('done');
    expect((await shared.open({})).text).toContain('\n\nScreen: revision ');
    await shared.close('done');
  });

  it('holds the engine of a session that failed to open until its attempt is disposed', async () => {
    const disposing = gate();
    const released = gate();
    let observes = 0;
    let disposes = 0;
    const fake = createFakeEngine({
      observe: () => {
        if (observes++ === 0) throw new Error('screen unavailable');
      },
      onDispose: () => {
        if (disposes++ > 0) return undefined;
        disposing.open();
        return released.promise;
      },
    });
    const shared = host(() => fake, { maxSessions: 2 });
    const failing = shared.open({});
    await disposing.promise;
    await expect(shared.open({})).rejects.toMatchObject({ code: 'ENGINE_IN_USE' });
    released.open();
    await expect(failing).rejects.toThrow(/screen unavailable/);
    expect((await shared.open({})).text).toContain('\n\nScreen: revision ');
    await shared.close('done');
  });

  it('holds the slot, the engine, and the config of a closing session until its attempt is disposed', async () => {
    const disposing = gate();
    const released = gate();
    const fake = createFakeEngine({
      onDispose: () => {
        disposing.open();
        return released.promise;
      },
    });
    // The first two loads get the closing session's engine; the rest a fresh one each.
    const loads = [fake, fake];
    const single = host(() => loads.shift() ?? createFakeEngine(), { maxSessions: 2 });
    const id = sessionId(await single.open({}));
    const closing = single.close('done', id);
    await disposing.promise;
    const again = single.close('again', id);
    expect(() => single.catalog(id, undefined)).toThrow(`session "${id}" is closing (done)`);
    await expect(single.open({})).rejects.toMatchObject({ code: 'ENGINE_IN_USE' });
    await expect(single.open({ config: 'other.config.ts' })).rejects.toMatchObject({ code: 'CONFIG_IN_USE' });
    released.open();
    expect((await closing).text).toContain(`Session ${id} closed (done)`);
    expect((await again).text).toBe((await closing).text);
    expect((await single.open({})).text).toContain('\n\nScreen: revision ');
    await single.close('done');
  });

  it('refuses a session on another config while one is open', async () => {
    const mixed = host(engines().next, { maxSessions: 2 });
    const first = sessionId(await mixed.open({}));
    await expect(mixed.open({ config: 'other.config.ts' })).rejects.toMatchObject({
      code: 'CONFIG_IN_USE',
      message: `session ${first} is open on config ${path.join(dir, 'e2e.config.ts')}; sessions open at once share one config, because credentials and secrets resolve process-wide; open this one the same way, or close every session on it first`,
    });
    await mixed.close('done');
    expect((await mixed.open({ config: 'other.config.ts' })).text).toContain(`config ${path.join(dir, 'other.config.ts')}`);
    await mixed.close('done');
  });

  it('opens sessions on a named engine without a config file, apart from sessions on one', async () => {
    const asked: EngineSession[] = [];
    const bare = host(engines().next, { maxSessions: 3, onEngineSession: (session) => asked.push(session) });
    const { text } = await bare.open({ engine: { package: '@acme/kiosk', options: { lane: 2 } }, app: FAKE_APP });
    expect(text).toContain('), headless; no config file: one target on @acme/kiosk, every other setting at its default.');
    expect(text).toContain(`App: ${FAKE_APP.url}/`);
    expect(asked).toEqual([{ package: '@acme/kiosk', options: { lane: 2 }, app: FAKE_APP }]);
    // Engine sessions hold no secrets, so a second one opens beside the first; a config's session does not.
    const second = sessionId(await bare.open({ engine: '@acme/other' }));
    await expect(bare.open({})).rejects.toMatchObject({ code: 'CONFIG_IN_USE', message: expect.stringContaining('is open on engine defaults, with no config file;') });
    expect(asked[1]).toEqual({ package: '@acme/other' });
    await bare.close('done', second);
    await bare.close('done');
  });

  it.each([
    [{ engine: '@acme/kiosk', target: 'kiosk' }, 'target names part of a config file'],
    [{ engine: '@acme/kiosk', config: 'e2e.config.ts' }, 'config names part of a config file'],
    [{ engine: '@acme/kiosk', test: 'tests/a.e2e.ts' }, 'test names part of a config file'],
    [{ app: FAKE_APP }, 'app describes the session engine opens'],
  ])('refuses %j before anything loads', async (args, message) => {
    const fake = createFakeEngine();
    await expect(host(() => fake).open(args)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining(message) });
    expect(fake.events).toEqual([]);
  });

  it('refuses a session on another config before evaluating it, so its secrets never resolve against the open session\'s', async () => {
    const evaluated: string[] = [];
    const mixed = host(engines().next, {
      maxSessions: 2,
      evaluate: (configPath) => {
        evaluated.push(path.basename(configPath));
        // A config that hands an engine option secrets.get() of a secret only it declares.
        if (configPath.endsWith('other.config.ts')) secrets.get('OTHER_ONLY');
      },
    });
    const first = sessionId(await mixed.open({}));
    await expect(mixed.open({ config: 'other.config.ts' })).rejects.toMatchObject({
      code: 'CONFIG_IN_USE',
      message: expect.stringContaining(`session ${first} is open on config ${path.join(dir, 'e2e.config.ts')}`),
    });
    expect(evaluated).toEqual(['e2e.config.ts']);
    await mixed.close('done');
  });

  it('starts one app process for sessions on the same command and stops it after the last one closes', async () => {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    writeStartupScripts(dir);
    const shared = host(engines().next, { maxSessions: 3, app: { url, command: { executable: process.execPath, args: ['server.cjs', String(port)] } } });
    const [first, second] = (await Promise.all([shared.open({}), shared.open({})])).map(sessionId) as [string, string];
    expect(startupLog(dir)).toBe('app\n');
    await shared.close('done', first);
    expect(await (await fetch(url)).text()).toBe('ready');
    await shared.close('done', second);
    await expect(fetch(url)).rejects.toThrow();
  });

  it('names the app command it started and the port it assigned, without args or env values', async () => {
    writeStartupScripts(dir);
    const command = {
      executable: process.execPath,
      args: ['server.cjs', '{port}', '--token=arg-secret-5678'],
      env: { DATABASE_URL: 'postgres://app:db-pass-1234@127.0.0.1:55432/app' },
      inheritEnv: ['STRIPE_*'],
      log: 'app log.txt',
    };
    const started = host(engines().next, { app: { url: 'http://127.0.0.1:0', readyUrl: 'http://127.0.0.1:{port}/health?token=query-secret-42', command } });
    const { text } = await started.open({});
    const port = /App: http:\/\/127\.0\.0\.1:(\d+)\/ \(port \1, assigned for the declared port 0\)\./.exec(text)?.[1];
    expect(port, text).toBeDefined();
    expect(text).toContain(
      `Process: app.command ${JSON.stringify(process.execPath)} (ready at http://127.0.0.1:${port}/health; env DATABASE_URL; inherits STRIPE_*; log app log.txt). e2e starts no other app process for this session;`,
    );
    expect(text).not.toContain('db-pass-1234');
    expect(text).not.toContain('arg-secret-5678');
    expect(text).not.toContain('query-secret-42');
    await started.close('done');

    const external = host(engines().next);
    expect((await external.open({})).text).toContain('Process: none; the target declares no app.command, so the app runs outside e2e.');
    await external.close('done');
  });

  it('names an env function as one, without listing its variables', async () => {
    writeStartupScripts(dir);
    const command = { executable: process.execPath, args: ['server.cjs', '{port}'], env: () => ({ DATABASE_URL: 'postgres://app:db-pass-1234@127.0.0.1:55432/app' }) };
    const started = host(engines().next, { app: { url: 'http://127.0.0.1:0', command } });
    const { text } = await started.open({});
    expect(text).toMatch(/Process: app\.command \S+ \(ready at [^;)]+; env from a function\)/);
    expect(text).not.toContain('DATABASE_URL');
    await started.close('done');
  });

  it('cancels a session still opening when it shuts down, waits for it, and admits none meanwhile', async () => {
    const loading = gate();
    const fakes = engines();
    const shutting = host(fakes.next, { loaded: loading.promise });
    const opening = shutting.open({});
    let shutDown = false;
    const closed = shutting.closeAll('server shutdown').then((summary) => {
      shutDown = true;
      return summary;
    });
    await expect(shutting.open({})).rejects.toMatchObject({ code: 'SESSION_OPEN', message: 'the server is shutting down; no session can open' });
    await sleep(50);
    expect(shutDown).toBe(false);
    loading.open();
    await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(await closed).toBeUndefined();
    expect(shutting.isOpen).toBe(false);
    expect(fakes.made.map((fake) => fake.stats())).toEqual([expect.objectContaining({ opens: 0 })]);
  });

  it('stops the app command a hung start left running when the request is cancelled', async () => {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    writeStartupScripts(dir);
    // The server answers, but the readiness probe never does: the start hangs with the process up.
    const cancelling = host(engines().next, {
      app: { url, readyUrl: 'http://127.0.0.1:1/', command: { executable: process.execPath, args: ['server.cjs', String(port)], startupTimeout: 600_000 } },
    });
    const request = new AbortController();
    const opening = cancelling.open({}, request.signal);
    await expect.poll(() => fetch(url).then((response) => response.ok, () => false)).toBe(true);
    request.abort();
    await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(fetch(url)).rejects.toThrow();
    expect(cancelling.isOpen).toBe(false);
  });

  it('keeps the credential registry of an open session when another fails to open', async () => {
    const pair = host(engines({}, { observe: () => { throw new Error('screen unavailable'); } }).next, { maxSessions: 2 });
    await pair.open({});
    await expect(pair.open({})).rejects.toThrow(/screen unavailable/);
    expect(credentials.user('admin').username).toBe('admin');
    await pair.close('done');
    expect(() => credentials.user('admin')).toThrow(/only available while the e2e runner is active/);
  });

  it('keeps the credential registry while a session is still open after the newer one closes', async () => {
    const both = host(engines().next, { maxSessions: 2 });
    const older = sessionId(await both.open({}));
    const newer = sessionId(await both.open({}));
    await both.close('done', newer);
    expect(credentials.user('admin').username).toBe('admin');
    await both.close('done', older);
    expect(() => credentials.user('admin')).toThrow(/only available while the e2e runner is active/);
  });

  it('tears down an attempt whose first observation failed, then opens the next one', async () => {
    let broken = true;
    const fake = createFakeEngine({
      observe: () => {
        if (broken) throw new Error('screen unavailable');
      },
    });
    const flaky = host(() => fake);
    await expect(flaky.open({})).rejects.toThrow(/screen unavailable/);
    expect(flaky.isOpen).toBe(false);
    expect(fake.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 1 });
    broken = false;
    const { text } = await flaky.open({});
    expect(text).toContain('\n\nScreen: revision ');
    await flaky.close('done');
    expect(fake.stats()).toMatchObject({ opens: 2, closes: 2, disposes: 2 });
  });

  it('opens the next session on a shared engine whose last teardown failed', async () => {
    let disposes = 0;
    const fake = createFakeEngine({
      onDispose: () => {
        if (disposes++ === 0) throw new Error('dispose failed');
      },
    });
    const shared = host(() => fake);
    await shared.open({});
    expect((await shared.close('done')).text).toContain('dispose failed');
    expect((await shared.open({})).text).toContain('\n\nScreen: revision ');
    await shared.close('done');
    expect(fake.stats()).toMatchObject({ starts: 2, disposes: 2 });
  });

  it('opens a session on an engine instance a launch() host in the process drives, each on a worker scope of its own', async () => {
    const fake = createFakeEngine();
    const { launch } = await import('@e2e-dev/core');
    const owner = await launch(fake.engine, { app: FAKE_APP, cwd: dir });
    const shared = host(() => fake);
    try {
      expect((await shared.open({})).text).toContain('\n\nScreen: revision ');
      expect(fake.stats()).toMatchObject({ starts: 2 });
      await shared.close('done');
    } finally {
      await owner.dispose();
    }
    expect(fake.stats()).toMatchObject({ starts: 2, disposes: 2 });
  });

  it('redacts a secret an engine error carries from the cleanup line of close_session and the shutdown summary', async () => {
    const fake = createFakeEngine({
      onClose: () => {
        throw new Error('end failed for admin:kiosk-pw');
      },
    });
    const leaky = host(() => fake);
    const specs = Object.fromEntries(mcpToolSpecs(leaky).map((spec) => [spec.name, spec]));
    const signal = new AbortController().signal;
    await specs['open_session']!.call({}, { signal });
    const closed = await specs['close_session']!.call({}, { signal });
    const text = closed.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
    expect(text).toContain('Cleanup:');
    expect(text).toContain('admin:<secret:');
    expect(text).not.toContain('kiosk-pw');
    await leaky.open({});
    const summary = await leaky.closeAll('server shutdown');
    expect(summary).toContain('admin:<secret:');
    expect(summary).not.toContain('kiosk-pw');
  });

  it("redacts the config's secrets from an open_session failure and the log before any session exists", async () => {
    const fake = createFakeEngine({
      onStart: (options) => options.onEvent({ type: 'notice', message: 'booting with token open-fail-token-1' }),
      onOpen: () => {
        throw new Error('boot failed with token open-fail-token-1');
      },
    });
    const leaky = host(() => fake, { secrets: { bootToken: 'open-fail-token-1' } });
    const [open] = mcpToolSpecs(leaky);
    const result = await open!.call({}, { signal: new AbortController().signal });
    const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
    expect(result.isError).toBe(true);
    expect(text).toContain('<secret:bootToken>');
    expect(text).not.toContain('open-fail-token-1');
    expect(logs.join('\n')).toContain('booting with token <secret:bootToken>');
    expect(logs.join('\n')).not.toContain('open-fail-token-1');
  });

  it('records only between start_recording and stop_recording, and saves a recording still running at close', async () => {
    const fake = createFakeEngine({ video: true });
    // The config's video mode is for runs: the session must not record from launch.
    const recording = host(() => fake, { video: 'on' });
    const opened = await recording.open({});
    expect(opened.text).toMatch(/^- start_recording \{name\?\}: Start recording a video of the app, for a person to watch: .*\.$/m);
    expect(opened.text).toMatch(/^- stop_recording: Stop the running recording and save it: .*\.$/m);
    expect(fake.operations.map((operation) => operation.method)).not.toContain('artifacts.startVideo');
    const id = sessionId(opened);
    const recordings = path.join(dir, '.e2e', 'videos', id);
    const extra = { signal: new AbortController().signal };
    const text = (result: { content: { type: string; text?: string }[] }) => result.content.map((part) => part.text ?? '').join('\n');

    const started = (await recording.call(id, 'start_recording', { name: 'demo' }, extra)).result;
    expect(text(started)).toContain('Recording 1 "demo" started.');
    const stopped = (await recording.call(id, 'stop_recording', {}, extra)).result;
    expect(text(stopped)).toMatch(/^Recording 1 "demo" stopped after \d+\.\d s\.\n- (\S+)$/);
    expect(text(stopped).endsWith(`- ${path.join(recordings, '1-demo.webm')}`)).toBe(true);
    const nothing = (await recording.call(id, 'stop_recording', {}, extra)).result;
    expect(text(nothing)).toBe('Nothing is recording; start_recording starts a recording.');
    const badName = (await recording.call(id, 'start_recording', { name: '../escape' }, extra)).result;
    expect(badName.isError).toBe(true);
    expect(text(badName)).toMatch(/^INVALID_ARGUMENT: call start_recording: name: /);

    await recording.call(id, 'start_recording', {}, extra);
    const closed = (await recording.close('done')).text;
    expect(closed).toMatch(/^Session \S+ closed \(done\); \d+ tool calls ran\.\nRecording 2 stopped after \d+\.\d s\.\n- \S+$/);
    expect(closed.endsWith(`- ${path.join(recordings, '2.webm')}`)).toBe(true);
    expect(readdirSync(recordings).toSorted()).toEqual(['1-demo.webm', '2.webm']);
    // The session's recordings are its only copies: none is kept with the session's own results.
    const kept = readdirSync(path.join(dir, '.e2e'), { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.webm'));
    expect(kept.toSorted()).toEqual([path.join('videos', id, '1-demo.webm'), path.join('videos', id, '2.webm')]);
  });

  it('lists no recording tools when the engine records no video', async () => {
    const plain = host(engines().next);
    const opened = await plain.open({});
    expect(opened.text).not.toContain('start_recording');
    const closed = (await plain.close('done')).text;
    expect(closed).not.toContain('Recording');
  });

  it('keeps observations and commands available past the configured agent budget', async () => {
    const fakes = engines();
    const live = host(fakes.next, { maxSteps: 1, tools: {
      update: defineTool({ description: 'Update the app.', inputSchema: z.object({}), execute: async () => 'ok' }, { mutates: true }),
    } });
    const id = sessionId(await live.open({}));
    try {
      for (const name of ['update', 'update', 'observe']) {
        const { result } = await live.call(id, name, {}, { signal: new AbortController().signal });
        expect(result.isError).not.toBe(true);
      }
    } finally {
      await live.close('done');
    }
    expect(fakes.made[0]!.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 1 });
  });

  it.each(['close', 'timeout'])('refuses queued mutations on %s and bounds the active command by the deadline', async (end) => {
    const fakes = engines();
    const started = gate();
    const release = gate();
    let calls = 0;
    const live = host(fakes.next, { ttlMs: end === 'timeout' ? 500 : 5_000, tools: {
      hold: defineTool({ description: 'Hold until released.', inputSchema: z.object({}), execute: async () => {
        calls += 1;
        started.open();
        await release.promise;
        return 'released';
      } }, { mutates: true }),
    } });
    const id = sessionId(await live.open({}));
    try {
      const hold = () => live.call(id, 'hold', {}, { signal: new AbortController().signal });
      const first = hold();
      await started.promise;
      const waiting = hold();
      if (end === 'close') {
        const closed = live.close('done');
        release.open();
        expect((await first).result.isError).not.toBe(true);
        await closed;
      } else {
        await expect.poll(() => live.isOpen, { timeout: 5_000 }).toBe(false);
        expect((await first).result.isError).toBe(true);
      }
      expect((await waiting).result.isError).toBe(true);
      expect(calls).toBe(1);
      await expect.poll(() => fakes.made[0]!.stats()).toMatchObject({ closes: 1, disposes: 1 });
    } finally {
      release.open();
      await live.closeAll('done');
    }
  });

  it('counts a cancelled queued request as a received call with an error result', async () => {
    const started = gate();
    const released = gate();
    const summaries: McpSessionSummary[] = [];
    let mutated = false;
    const counted = host(engines().next, { onSessionEnd: (summary) => summaries.push(summary), tools: {
      hold: defineTool({ description: 'Hold the session queue.', inputSchema: z.object({}), execute: async () => { started.open(); await released.promise; return 'released'; } }, { mutates: false }),
      mutate: defineTool({ description: 'Mark a mutation.', inputSchema: z.object({}), execute: async () => { mutated = true; return 'mutated'; } }, { mutates: true }),
    } });
    const id = sessionId(await counted.open({}));
    const first = counted.call(id, 'hold', {}, { signal: new AbortController().signal });
    try {
      await started.promise;
      const cancelled = new AbortController();
      const second = counted.call(id, 'mutate', {}, { signal: cancelled.signal });
      cancelled.abort();
      released.open();
      await first;
      expect((await second).result.isError).toBe(true);
      expect(mutated).toBe(false);
    } finally {
      released.open();
      await first.catch(() => undefined);
      await counted.close('done', id);
    }
    expect(summaries[0]).toMatchObject({ projectToolCalls: 2, failedCalls: 1, errorCodes: new Map([['CANCELLED', 1]]) });
  });

  it.each([
    ['timeout', 'await context.newScreen();', 150, 'the trigger did not finish in time'],
    ['parallel failure', "await Promise.all([context.newScreen(), Promise.reject(new Error('parallel call failed'))]);", 5_000, 'parallel call failed'],
  ])('waits for the engine to release a tab opened after its run_code trigger was cancelled (%s)', async (_reason, trigger, timeout, failure) => {
    const events: string[] = [];
    const fake = createFakeEngine({
      screens: { open: true },
      observe: () => { events.push('observed'); },
    });
    const windows = fake.screens!;
    const hooksFor = windows.hooksFor;
    windows.hooksFor = (handle) => {
      const hooks = hooksFor(handle);
      return {
        ...hooks,
        async open(call) {
          const tab = await hooks.open!(call);
          // Also release on a broken implementation so the test can report its assertion.
          const cancelled = AbortSignal.any([call.signal, AbortSignal.timeout(2_000)]);
          if (!cancelled.aborted) await new Promise<void>((resolve) => cancelled.addEventListener('abort', () => resolve(), { once: true }));
          await sleep(0);
          events.push('opened');
          return tab;
        },
        async close(tab, call) {
          await sleep(0);
          call.signal.throwIfAborted();
          await hooks.close(tab, call);
          events.push('closed');
        },
      };
    };
    const coded = host(() => fake);
    const id = sessionId(await coded.open({}));
    events.length = 0;
    try {
      const code = `await context.waitForScreen(async () => { ${trigger} }, { timeout: ${timeout} });`;
      const { result } = await coded.call(id, 'run_code', { code }, { signal: new AbortController().signal });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining(failure) })]);
      // The command must release the tab before it observes the screen for its reply.
      expect(events.slice(0, 3)).toEqual(['opened', 'closed', 'observed']);
      expect(windows.list().map((window) => window.title)).toEqual(['Main']);
    } finally {
      await coded.close('done');
    }
  });

  it.each(['slow', 'refused'])('returns the fallback tab after a failed navigation and a %s close', async (close) => {
    let fallback: string | undefined;
    const fake = createFakeEngine({
      screens: { open: true },
      onNavigate(url, _handle, screenId) {
        if (url.endsWith('/broken')) throw new Error('navigation failed');
        if (url.endsWith('/fallback')) fallback = screenId;
      },
    });
    const windows = fake.screens!;
    const hooksFor = windows.hooksFor;
    const closes: string[] = [];
    windows.hooksFor = (handle) => {
      const hooks = hooksFor(handle);
      return {
        ...hooks,
        async close(tab, call) {
          closes.push(tab.id);
          if (close === 'refused') throw new Error('close refused');
          // The trigger is still running, so the close has its action budget.
          await sleep(150);
          call.signal.throwIfAborted();
          await hooks.close(tab, call);
        },
      };
    };
    const coded = host(() => fake, { actionTimeout: 5_000, cleanupTimeout: 100 });
    const id = sessionId(await coded.open({}));
    try {
      const code = `const found = await context.waitForScreen(async () => {
  try { await context.newScreen('/broken'); }
  catch (error) {
    if (!error.message.includes('navigation failed')) throw error;
    await context.newScreen('/fallback');
  }
});
await found.activate();
return (await context.screens()).length;`;
      const { result } = await coded.call(id, 'run_code', { code }, { signal: new AbortController().signal });
      expect(result.isError).not.toBe(true);
      expect(fallback).toBeDefined();
      expect(windows.list().find((tab) => tab.focused)?.id).toBe(fallback);
      expect(closes).toHaveLength(1);
      expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining(close === 'refused' ? 'Returned: 3' : 'Returned: 2') })]);
    } finally {
      await coded.close('done');
    }
  });

  it('skips a failed tab opened by the caller while a screen trigger is running', async () => {
    const fake = createFakeEngine({
      screens: { open: true },
      onNavigate(url) {
        if (url.endsWith('/broken')) throw new Error('navigation failed');
      },
    });
    const windows = fake.screens!;
    const hooksFor = windows.hooksFor;
    windows.hooksFor = (handle) => ({
      ...hooksFor(handle),
      async close() { throw new Error('close refused'); },
    });
    const coded = host(() => fake);
    const id = sessionId(await coded.open({}));
    try {
      const code = `const entered = Promise.withResolvers();
const release = Promise.withResolvers();
const pending = context.waitForScreen(async () => {
  entered.resolve();
  await release.promise;
});
await entered.promise;
try { await context.newScreen('/broken'); }
catch (error) { if (!error.message.includes('navigation failed')) throw error; }
const fallback = await context.newScreen('/fallback');
release.resolve();
return [(await pending) === fallback, (await context.screens()).length];`;
      const { result } = await coded.call(id, 'run_code', { code }, { signal: new AbortController().signal });
      expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining('Returned: [true,3]') })]);
    } finally {
      await coded.close('done');
    }
  });

  it.each(['navigation succeeds', 'navigation fails', 'listed before open returns'])('defers a concurrent tab (%s)', async (outcome) => {
    const lookup = gate();
    const visible = gate();
    const release = gate();
    let holdNext = false;
    const fake = createFakeEngine({
      screens: { open: true },
      async onNavigate(url) {
        if (!url.endsWith('/pending')) return;
        visible.open();
        await release.promise;
        if (outcome !== 'navigation succeeds') throw new Error('navigation failed');
      },
      extend: () => () => ({
        context: {
          holdLookup() { holdNext = true; },
          inLookup() { return lookup.promise; },
        },
      }),
    });
    const windows = fake.screens!;
    const hooksFor = windows.hooksFor;
    windows.hooksFor = (handle) => {
      const hooks = hooksFor(handle);
      return {
        ...hooks,
        async open(call) {
          const tab = await hooks.open!(call);
          if (outcome === 'listed before open returns') {
            visible.open();
            await release.promise;
          }
          return tab;
        },
        async list(call) {
          if (!holdNext) return hooks.list(call);
          holdNext = false;
          lookup.open();
          await visible.promise;
          const listing = await hooks.list(call);
          // Let the wait process the listing while navigation can still fail.
          setImmediate(release.open);
          return listing;
        },
      };
    };
    const coded = host(() => fake);
    const id = sessionId(await coded.open({}));
    try {
      const code = `let pending = true;
let early;
const first = context.waitForScreen(async () => { await context.holdLookup(); })
  .then(tab => { early = pending; return tab; });
await context.inLookup();
let expected;
try { expected = await context.newScreen('/pending'); }
catch (error) {
  if (!error.message.includes('navigation failed')) throw error;
  expected = await context.newScreen('/fallback');
}
pending = false;
const found = await first;
return [early, found === expected, await found.isClosed()];`;
      const { result } = await coded.call(id, 'run_code', { code }, { signal: new AbortController().signal });
      expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining('Returned: [false,true,false]') })]);
    } finally {
      release.open();
      await coded.close('done');
    }
  });

  it.each(['screens', 'matcher', 'initial listing', 'status', 'newScreen', 'overlapping opens'])('takes the first tab identified by %s while a concurrent open has no id', async (source) => {
    const declined = gate();
    const started = gate();
    const visible = gate();
    const release = gate();
    const fake = createFakeEngine({
      screens: { open: true },
      extend: () => () => ({ context: {
        popup(title: string) { fake.screens!.add(title); },
        started() { return started.promise; },
        decline() { declined.open(); },
        listed() { return visible.promise; },
        finishOpen() { release.open(); },
      } }),
    });
    const windows = fake.screens!;
    const hooksFor = windows.hooksFor;
    windows.hooksFor = (handle) => {
      const hooks = hooksFor(handle);
      let refuse = source === 'overlapping opens';
      let first = true;
      return {
        ...hooks,
        async open(call) {
          if (refuse) {
            refuse = false;
            started.open();
            await declined.promise;
            throw new Error('open refused');
          }
          const tab = await hooks.open!(call);
          if (first) {
            first = false;
            visible.open();
            await release.promise;
          }
          return tab;
        },
      };
    };
    const coded = host(() => fake);
    const id = sessionId(await coded.open({}));
    try {
      const code = `let slow, ready, refused;
const source = ${JSON.stringify(source)};
try {
  const found = await context.waitForScreen(async () => {
    if (source === 'overlapping opens') {
      refused = context.newScreen().catch(() => undefined);
      await context.started();
    }
    if (source !== 'newScreen') {
      await context.popup('First');
      await context.popup('Second');
      if (source === 'screens' || refused) await context.screens({ title: 'Second' });
      if (source === 'matcher') await context.waitForScreen({ title: 'Second' });
      if (source === 'initial listing') await context.waitForScreen(() => context.popup('Third'));
      if (source === 'status') await screen.isActive();
    }
    slow = context.newScreen();
    await context.listed();
    if (refused) {
      await context.decline();
      await refused;
    }
    const listed = await context.screens();
    const later = await context.newScreen();
    ready = source === 'newScreen' ? later : listed[1];
  }, { timeout: 1_000 });
  return found === ready;
} finally {
  await context.finishOpen();
  await slow;
}`;
      const { result } = await coded.call(id, 'run_code', { code }, { signal: new AbortController().signal });
      expect(result.content).toMatchObject([{ text: expect.stringContaining('Returned: true') }]);
    } finally {
      declined.open();
      release.open();
      await coded.close('done');
    }
  });

  it('skips a failed tab in overlapping waits even after the first trigger returns', async () => {
    const listing = gate();
    const resume = gate();
    let holdNext = false;
    const fake = createFakeEngine({
      screens: { open: true },
      onNavigate(url) {
        if (url.endsWith('/broken')) throw new Error('navigation failed');
      },
      extend: () => () => ({
        context: {
          holdLookup() { holdNext = true; },
          inLookup() { return listing.promise; },
          releaseLookup() { resume.open(); },
        },
      }),
    });
    const windows = fake.screens!;
    const hooksFor = windows.hooksFor;
    windows.hooksFor = (handle) => {
      const hooks = hooksFor(handle);
      return {
        ...hooks,
        async close() { throw new Error('close refused'); },
        async list(call) {
          if (holdNext) {
            holdNext = false;
            listing.open();
            await resume.promise;
          }
          return hooks.list(call);
        },
      };
    };
    const coded = host(() => fake);
    const id = sessionId(await coded.open({}));
    try {
      const code = `const first = context.waitForScreen(async () => { await context.holdLookup(); });
await context.inLookup();
let fallback;
const second = await context.waitForScreen(async () => {
  try { await context.newScreen('/broken'); }
  catch { fallback = await context.newScreen('/fallback'); }
});
await context.releaseLookup();
return [(await first) === fallback, second === fallback];`;
      const { result } = await coded.call(id, 'run_code', { code }, { signal: new AbortController().signal });
      expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining('Returned: [true,true]') })]);
    } finally {
      resume.open();
      await coded.close('done');
    }
  });

  it.each(['navigation', 'cleanup'])('closes an unreturned tab when a parallel call fails during %s', async (stage) => {
    const cleaning = gate();
    const closes: string[] = [];
    const budgets: number[] = [];
    let failedTab: string | undefined;
    const fake = createFakeEngine({
      screens: { open: true },
      async onNavigate(url, _handle, screenId) {
        if (!url.endsWith('/broken')) return;
        failedTab = screenId;
        if (stage === 'navigation') {
          cleaning.open();
          await sleep(0);
        }
        throw new Error('navigation failed first');
      },
      extend: () => () => ({
        context: {
          async failDuringCleanup() {
            await cleaning.promise;
            throw new Error('parallel call failed');
          },
        },
      }),
    });
    const windows = fake.screens!;
    const hooksFor = windows.hooksFor;
    windows.hooksFor = (handle) => {
      const hooks = hooksFor(handle);
      return {
        ...hooks,
        // If cleanup goes back to checking the listing first, cancel there before close can start.
        async list(call) {
          if (stage === 'cleanup' && failedTab !== undefined && closes.length === 0) {
            cleaning.open();
            await sleep(0);
            call.signal.throwIfAborted();
          }
          return hooks.list(call);
        },
        async close(tab, call) {
          closes.push(tab.id);
          budgets.push(call.timeoutMs);
          cleaning.open();
          await sleep(0);
          call.signal.throwIfAborted();
          await hooks.close(tab, call);
        },
      };
    };
    const coded = host(() => fake, { actionTimeout: 5_000, cleanupTimeout: 100 });
    const id = sessionId(await coded.open({}));
    const run = (code: string) => coded.call(id, 'run_code', { code }, { signal: new AbortController().signal });
    try {
      const { result } = await run(`await context.waitForScreen(async () => {
  globalThis.keptTab = await context.newScreen();
  await Promise.all([context.newScreen('/broken'), context.failDuringCleanup()]);
}, { timeout: 5_000 });`);
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining('parallel call failed') })]);
      expect(failedTab).toBeDefined();
      expect(closes).toEqual([failedTab]);
      expect(budgets).toEqual([stage === 'navigation' ? 100 : 5_000]);
      expect(windows.list()).toHaveLength(2);
      const { result: next } = await run('const kept = globalThis.keptTab; delete globalThis.keptTab; await kept.activate(); return kept.isActive();');
      expect(next.content).toEqual([expect.objectContaining({ text: expect.stringContaining('Returned: true') })]);
    } finally {
      cleaning.open();
      await coded.close('done');
    }
  });

  it.each([
    { caught: false, delayed: 'open' },
    { caught: true, delayed: 'open' },
    { caught: false, delayed: 'guarded open' },
    { caught: false, delayed: 'close' },
    { caught: false, delayed: 'explicit close' },
  ])('refuses queued actions only while a screen trigger is still cleaning up (wait caught: $caught, delayed: $delayed)', async ({ caught, delayed }) => {
    const started = gate();
    const release = gate();
    const closeReturned = gate();
    const closed = gate();
    const observed = vi.fn();
    const navigated = vi.fn();
    const fake = createFakeEngine({ screens: { open: true }, observe: observed, onNavigate: navigated });
    const windows = fake.screens!;
    const hooksFor = windows.hooksFor;
    windows.hooksFor = (handle) => {
      const hooks = hooksFor(handle);
      return {
        ...hooks,
        async open(call) {
          const tab = await hooks.open!(call);
          started.open();
          if (delayed === 'guarded open') {
            // The driver discards a late tab after its caller has stopped waiting for it.
            return raceAbort(async () => {
              await release.promise;
              if (call.signal.aborted) {
                await hooks.close(tab, call);
                closed.open();
              }
              return tab;
            }, call.signal, 'screen');
          }
          if (delayed === 'open') await release.promise;
          else if (delayed === 'close') {
            const cancelled = AbortSignal.any([call.signal, AbortSignal.timeout(2_000)]);
            if (!cancelled.aborted) await new Promise<void>((resolve) => cancelled.addEventListener('abort', () => resolve(), { once: true }));
            // The late open starts its close after the command has begun waiting for cleanup.
            await sleep(0);
          }
          return tab;
        },
        async close(tab, call) {
          // The browser's deadline can reject the call before the tab actually closes.
          const signal = delayed === 'close' ? AbortSignal.any([call.signal, AbortSignal.timeout(20)]) : call.signal;
          try {
            await raceAbort(async () => {
              if (delayed !== 'open') await release.promise;
              await hooks.close(tab, call);
              closed.open();
            }, signal, 'screen');
          } finally {
            closeReturned.open();
          }
        },
      };
    };
    const sessions = [fake, createFakeEngine({ screens: { open: true } })];
    const coded = host(() => sessions.shift()!, { cleanupTimeout: 100, maxSessions: 2 });
    const id = sessionId(await coded.open({}));
    const other = sessionId(await coded.open({}));
    const extra = { signal: new AbortController().signal };
    const count = (session: string) => coded.call(session, 'run_code', { code: 'return (await context.screens()).length;' }, extra);
    const one = [{ text: expect.stringMatching(/^Returned: 1\n/), type: 'text' }];
    const blocked = { isError: true, content: [{ text: expect.stringContaining('CLEANUP_TIMEOUT') }] };
    const fallback = setTimeout(release.open, 5_000);
    try {
      observed.mockClear();
      navigated.mockClear();
      const trigger = delayed === 'explicit close' ? 'await (await context.newScreen()).close();' : 'await context.newScreen();';
      const wait = `await context.waitForScreen(async () => { ${trigger} }, { timeout: 200 });`;
      const first = coded.call(id, 'run_code', { code: caught ? `try { ${wait} } catch {}` : wait }, extra);
      await Promise.race([started.promise, first]);
      const queued = coded.call(id, 'navigate', { url: '/queued' }, extra);
      const { result: failed } = await first;
      expect(failed).toMatchObject(blocked);
      expect(failed.content).toMatchObject([{ text: expect.stringMatching(caught ? /^Failed: CLEANUP_TIMEOUT/ : /^Failed: ACTION_FAILED/) }]);
      expect(await queued).toMatchObject({ errorCode: 'CLEANUP_TIMEOUT', result: blocked });
      if (delayed === 'close' || delayed === 'explicit close') {
        await closeReturned.promise;
      }
      await new Promise((resolve) => setImmediate(resolve));
      expect(windows.list()).toHaveLength(2);
      expect(await count(id)).toMatchObject({ errorCode: 'CLEANUP_TIMEOUT', result: blocked });
      expect(observed).not.toHaveBeenCalled();
      expect(navigated).not.toHaveBeenCalled();
      expect((await count(other)).result.content).toMatchObject(one);
      release.open();
      await closed.promise;
      // The close hook signals before its caller has returned the driver operation.
      await new Promise((resolve) => setImmediate(resolve));
      expect((await count(id)).result.content).toMatchObject(one);
    } finally {
      clearTimeout(fallback);
      release.open();
      await coded.closeAll('done');
    }
  });

  it.each([
    ['activation', 'await (await context.screens())[1].activate()'],
    ['reopen', 'await app.open()'],
    ['extension', 'await context.setViewport({ width: 741, height: 555 })'],
    ['page function', 'await screen.evaluate(() => document.title)'],
    ['page string', 'await screen.evaluate("document.title")'],
    ['aborted call budget', 'await screen.evaluate("document.title")'],
    ['expired call budget', 'await screen.evaluate("document.title")'],
    ['action after a callback', 'await context.updateAfterCallback(async () => {})'],
    ['action alongside a callback', 'await context.updateTogether(async () => new Promise(() => {}))'],
    ['action alongside a rejected callback', 'await context.updateTogether(async () => { throw new Error("callback refused"); })'],
    ['action alongside a detached callback', 'await context.updateTogether(async () => new Promise(() => {}))'],
    ['budget alongside a callback', 'await context.updateTogether(async () => new Promise(() => {}))'],
    ['budget alongside a rejected callback', 'await context.updateTogether(async () => { throw new Error("callback refused"); })'],
    ['input alongside a callback', 'await context.updateTogether(async () => new Promise(() => {}))'],
    ['connection input alongside a callback', 'await context.updateTogether(async () => new Promise(() => {}))'],
    ['connection input alongside a rejected callback', 'await context.updateTogether(async () => { throw new Error("callback refused"); })'],
    ['connection input on a fresh budget alongside a callback', 'await context.updateTogether(async () => new Promise(() => {}))'],
    ['connection budget alongside a callback', 'await context.updateTogether(async () => new Promise(() => {}))'],
    ['connection action alongside a callback', 'await context.updateTogether(async () => new Promise(() => {}))'],
    ['tap', 'await screen.getByRole("button", "Submit").tap()'],
  ])('blocks session calls while a cancelled %s is still in the driver', async (action, code) => {
    const connection = AsyncLocalStorage.snapshot();
    const started = gate();
    const release = gate();
    const finished = gate();
    const observed = vi.fn();
    let armed = false;
    const hold = async (): Promise<void> => {
      observed.mockClear();
      started.open();
      await release.promise;
    };
    const heldAction = async (): Promise<void> => {
      await hold();
      finished.open();
    };
    const fake = createFakeEngine({
      screens: { open: true },
      observe: observed,
      async onNavigate() {
        if (!armed) return;
        await heldAction();
      },
      extend: () => (_handle, step) => ({
        context: {
          setViewport: step({ name: 'context.setViewport' }, (call) => raceAbort(heldAction, call.signal, 'setViewport')),
          updateAfterCallback: step({ name: 'context.updateAfterCallback' }, async (call, callback: () => Promise<void>) => {
            await callback();
            return raceAbort(heldAction, call.signal, 'updateAfterCallback');
          }),
          updateTogether: step({ name: 'context.updateTogether' }, async (call, callback: () => Promise<void>) => {
            const budget = new CallBudget(call, 'updateTogether');
            if (action === 'action alongside a detached callback') {
              void callback();
              return budget.run(heldAction);
            }
            if (action.startsWith('connection ')) {
              const nested = new CallBudget({ ...call, signal: AbortSignal.any([call.signal]) }, 'nested');
              return budget.run(() => connection(async () => {
                const pending = callback();
                const dispatch = () => {
                  if (action.startsWith('connection action')) return raceAbort(heldAction, call.signal, 'connected');
                  if (action.startsWith('connection budget')) return nested.run(heldAction);
                  if (action.includes('fresh budget')) return new CallBudget(call, 'connected').send(heldAction);
                  return budget.send(heldAction);
                };
                await Promise.all([pending, dispatch()]);
              }));
            }
            if (action === 'input alongside a callback') {
              return budget.run(async () => { await Promise.all([callback(), budget.send(heldAction)]); });
            }
            await Promise.all([
              callback(),
              action.startsWith('budget alongside') ? budget.run(heldAction) : raceAbort(heldAction, call.signal, 'updateTogether'),
            ]);
          }),
        },
        screen: (_screen, screenStep) => ({
          evaluate: screenStep({ name: 'screen.evaluate' }, (call, script: string | (() => string)) => {
            expect(typeof script).toBe(action === 'page function' ? 'function' : 'string');
            if (action === 'aborted call budget') return new CallBudget(call, 'evaluate').run(heldAction);
            if (action === 'expired call budget') return new CallBudget({ ...call, timeoutMs: 50 }, 'evaluate').run(heldAction);
            return raceAbort(heldAction, call.signal, 'evaluate');
          }),
        }),
      }),
      perform: (_ref, _action, call) => raceAbort(heldAction, call.signal, 'tap'),
    });
    const windows = fake.screens!;
    windows.add('Other');
    const hooksFor = windows.hooksFor;
    windows.hooksFor = (handle) => {
      const hooks = hooksFor(handle);
      return {
        ...hooks,
        focus: (tab, call) => raceAbort(async () => {
          await hold();
          await hooks.focus(tab, call);
          finished.open();
        }, call.signal, 'screen'),
      };
    };
    const coded = host(() => fake, { cleanupTimeout: 100 });
    const id = sessionId(await coded.open({}));
    const extra = { signal: new AbortController().signal };
    const run = (body: string) => coded.call(id, 'run_code', { code: body }, extra);
    const active = 'return (await context.screens())[1].isActive()';
    const blocked = { isError: true, content: [{ text: expect.stringContaining('CLEANUP_TIMEOUT') }] };
    const fallback = setTimeout(release.open, 5_000);
    try {
      armed = true;
      const first = run(`await context.waitForScreen(async () => { ${code} }, { timeout: 200 })`);
      await Promise.race([started.promise, first]);
      const queued = run(active);
      const { result: failed } = await first;
      const firstError = action.endsWith('rejected callback') ? /callback refused/ : /^Failed: ACTION_FAILED/;
      expect(failed.content).toMatchObject([{ text: expect.stringMatching(firstError) }]);
      expect(failed).toMatchObject(blocked);
      expect(await queued).toMatchObject({ errorCode: 'CLEANUP_TIMEOUT', result: blocked });
      expect(await run(active)).toMatchObject({ errorCode: 'CLEANUP_TIMEOUT', result: blocked });
      expect(observed).not.toHaveBeenCalled();
      expect(windows.list()[1]?.focused).toBe(false);
      release.open();
      await finished.promise;
      await new Promise((resolve) => setImmediate(resolve));
      expect((await run(active)).result.content).toMatchObject([{ text: expect.stringContaining(`Returned: ${String(action === 'activation')}`) }]);
    } finally {
      clearTimeout(fallback);
      release.open();
      await coded.close('done');
    }
  });

  it.each([
    ['listener', '() => context.listen(callback)'],
    ['listener.bind(null)', '() => context.listen(callback)'],
    ['new Proxy(listener, {})', '() => context.listen(callback)'],
    ['listener', 'callback'],
  ])('releases an engine connection callback but cancels its late screen action with %s and trigger %s', async (expression, trigger) => {
    const connection = AsyncLocalStorage.snapshot();
    let saved: ((event: string) => Promise<void>) | undefined;
    const called = vi.fn();
    let rejection: unknown;
    const fake = createFakeEngine({
      screens: { open: true },
      extend: () => (_handle, step) => ({
        context: {
          remember(listener: (event: string) => Promise<void>) { saved = listener; },
          listen: step({ name: 'context.listen' }, (call, listener: (event: string) => Promise<void>) =>
            raceAbort(() => connection(() => {
              called(listener === saved);
              const pending = listener('connected');
              void pending.then(() => {}).catch((cause: unknown) => { rejection = cause; });
              return pending;
            }), call.signal, 'listen')),
        },
      }),
    });
    const coded = host(() => fake, { cleanupTimeout: 100 });
    const id = sessionId(await coded.open({}));
    const run = (code: string) => coded.call(id, 'run_code', { code }, { signal: new AbortController().signal });
    try {
      const { result } = await run(`
        const resume = Promise.withResolvers();
        const finished = Promise.withResolvers();
        globalThis.resumeListener = () => { resume.resolve(); return finished.promise; };
        async function listener(event) {
          if (event === undefined) return context.listen(callback);
          await resume.promise;
          try { await context.newScreen(); finished.resolve('opened'); }
          catch (error) { finished.resolve(error.code); }
        }
        const callback = ${expression};
        context.remember(callback);
        await context.waitForScreen(${trigger}, { timeout: 200 });
      `);
      expect(called).toHaveBeenCalledWith(true);
      expect(result.content).toMatchObject([{ text: expect.stringMatching(/^Failed: ACTION_FAILED/) }]);
      expect(result.content).toMatchObject([{ text: expect.not.stringContaining('CLEANUP_TIMEOUT') }]);
      expect(isAbandonedRejection(rejection)).toBe(true);
      const after = await run('return [await globalThis.resumeListener(), (await context.screens()).length];');
      expect(after.result.content).toMatchObject([{ text: expect.stringMatching(/^Returned: \["CANCELLED",1\]/) }]);
    } finally {
      Reflect.deleteProperty(globalThis, 'resumeListener');
      await coded.close('done');
    }
  });

  it.each(['read', 'command'])('keeps a pending listener with its cancelled %s when a new screen trigger delivers it', async (boundary) => {
    const ready = gate();
    const release = gate();
    const paths: string[] = [];
    let notify: (() => Promise<void>) | undefined;
    const fake = createFakeEngine({
      screens: { open: true },
      onNavigate(url) { paths.push(new URL(url).pathname); },
      extend: () => () => ({
        context: {
          subscribe(listener: (event: string) => Promise<void>) {
            notify = () => listener('event');
            ready.open();
            return release.promise;
          },
          ready() { return ready.promise; },
          deliver() {
            if (!notify) throw new Error('no subscription');
            return notify();
          },
        },
      }),
    });
    const coded = host(() => fake);
    const id = sessionId(await coded.open({}));
    const run = (code: string) => coded.call(id, 'run_code', { code }, { signal: new AbortController().signal });
    const subscribe = `async () => {
      globalThis.pendingListener = event => event ? screen.navigate('/late') : context.newScreen();
      await Promise.all([
        context.subscribe(globalThis.pendingListener),
        context.ready().then(() => { throw new Error('stop listening'); }),
      ]);
    }`;
    const deliver = `async () => {
      const outcomes = [];
      async function notify() {
        try { await context.deliver(); outcomes.push('navigated'); }
        catch (error) { outcomes.push(error.code); }
      }
      const fresh = await context.waitForScreen(globalThis.pendingListener);
      await fresh.close();
      await notify();
      const tab = await context.waitForScreen(async () => {
        await notify();
        await context.newScreen();
      });
      await tab.close();
      return outcomes;
    }`;
    try {
      if (boundary === 'command') {
        const failed = await run(`await context.waitForScreen(${subscribe})`);
        expect(failed.result.content).toMatchObject([{ text: expect.stringContaining('stop listening') }]);
      }
      const { result } = await run(boundary === 'command' ? `return await (${deliver})();` : `
        let attempts = 0;
        let outcomes;
        await expect.poll(async () => {
          if (++attempts === 1) return (${subscribe})();
          outcomes = await (${deliver})();
          return true;
        }, { timeout: 3000 }).toBe(true);
        return attempts === 2 && outcomes;`);
      expect(result.content).toMatchObject([{ text: expect.stringMatching(/^Returned: \["CANCELLED","CANCELLED"\]/) }]);
      expect(paths).not.toContain('/late');
    } finally {
      release.open();
      Reflect.deleteProperty(globalThis, 'pendingListener');
      await coded.close('done');
    }
  });

  it.each(['direct', 'options', 'step', 'connection', 'budget'])('cancels a connection listener first called after command end via %s', async (shape) => {
    const connection = AsyncLocalStorage.snapshot();
    const issued = gate();
    const release = gate();
    const delivered = gate();
    const paths: string[] = [];
    let cancelled = false;
    let rejection: unknown;
    type Callback = () => Promise<void>;
    const fake = createFakeEngine({
      onNavigate(url) { paths.push(new URL(url).pathname); },
      screens: { open: true },
      extend: () => (_handle, step) => ({
        context: {
          issued() { return issued.promise; },
          listen: step({ name: 'context.listen' }, (call, arg: Callback | { onReady: Callback }) => {
            const handler = typeof arg === 'function' ? arg : arg.onReady;
            const deliver = async () => {
              issued.open();
              await release.promise;
              cancelled = call.signal.aborted;
              void handler().catch((cause: unknown) => { rejection = cause; });
              delivered.open();
            };
            if (shape === 'step') return connection(deliver);
            if (shape === 'connection') return connection(() => raceAbort(deliver, call.signal, 'listen'));
            if (shape === 'budget') {
              const budget = new CallBudget(call, 'listen');
              return connection(() => budget.run(deliver));
            }
            return raceAbort(() => connection(deliver), call.signal, 'listen');
          }),
        },
      }),
    });
    const coded = host(() => fake, { cleanupTimeout: 100 });
    const id = sessionId(await coded.open({}));
    const run = (code: string) => coded.call(id, 'run_code', { code }, { signal: new AbortController().signal });
    try {
      const first = await run(`
        const resume = Promise.withResolvers();
        const finished = Promise.withResolvers();
        globalThis.resumeFirst = () => { resume.resolve(); return finished.promise; };
        async function listener() {
          await resume.promise;
          try { await screen.navigate('/late'); finished.resolve('navigated'); }
          catch (error) { finished.resolve(error.code); }
        }
        await context.waitForScreen(() => Promise.all([
          context.listen(${shape === 'options' ? '{ onReady: listener }' : 'listener'}),
          context.issued().then(() => { throw new Error('trigger failed'); }),
        ]), { timeout: 2_000 });
      `);
      expect(first.result.content).toMatchObject([{ text: expect.stringContaining('trigger failed') }]);
      expect((await run("return 'too early';")).errorCode).toBe('CLEANUP_TIMEOUT');
      paths.length = 0;
      release.open();
      await delivered.promise;
      await new Promise((resolve) => setImmediate(resolve));
      const next = await run("await screen.navigate('/echo'); return await globalThis.resumeFirst();");
      expect(next.result.content).toMatchObject([{ text: expect.stringMatching(/^Returned: "CANCELLED"/) }]);
      expect(paths).toEqual(['/echo']);
      expect(cancelled).toBe(true);
      expect(isAbandonedRejection(rejection)).toBe(true);
      expect(first.result.content).toMatchObject([{ text: expect.stringContaining('CLEANUP_TIMEOUT') }]);
    } finally {
      release.open();
      Reflect.deleteProperty(globalThis, 'resumeFirst');
      await coded.closeAll('done');
    }
  });

  it('removes the same listeners inside and outside triggers in later commands', async () => {
    const listeners = new Set<unknown>();
    const fake = createFakeEngine({
      screens: { open: true },
      extend: () => () => ({
        context: {
          remember(listener: unknown) { listeners.add(listener); },
          forget(listener: unknown) { listeners.delete(listener); },
        },
      }),
    });
    const coded = host(() => fake);
    const id = sessionId(await coded.open({}));
    const run = async (code: string): Promise<void> => {
      const { result } = await coded.call(id, 'run_code', { code }, { signal: new AbortController().signal });
      expect(result.isError).not.toBe(true);
    };
    try {
      await run(`function listener() {}
        globalThis.savedListeners = [listener, listener.bind(null), new Proxy(listener, {})];
        for (const fn of globalThis.savedListeners) context.remember(fn);`);
      expect(listeners.size).toBe(3);
      await run(`await context.waitForScreen(async () => {
        for (const fn of globalThis.savedListeners) context.forget(fn);
        await context.newScreen();
      });`);
      expect(listeners.size).toBe(0);
      await run(`await context.waitForScreen(async () => {
        for (const fn of globalThis.savedListeners) context.remember(fn);
        await context.newScreen();
      });`);
      expect(listeners.size).toBe(3);
      await run('for (const fn of globalThis.savedListeners) context.forget(fn);');
      expect(listeners.size).toBe(0);
    } finally {
      Reflect.deleteProperty(globalThis, 'savedListeners');
      await coded.close('done');
    }
  });

  it('preserves constructor identity in screen trigger assertions', async () => {
    const coded = host(() => createFakeEngine({ screens: { open: true } }));
    const id = sessionId(await coded.open({}));
    try {
      const { result } = await coded.call(id, 'run_code', { code: `
        await context.waitForScreen(async () => {
          function Item() {}
          for (const Type of [new Proxy(Error, {}), Error.bind(null), Item]) {
            const value = new Type();
            expect(value).toBeInstanceOf(Type);
            expect(value).toEqual(expect.any(Type));
            expect(() => { throw value; }).toThrow(Type);
          }
          await context.newScreen();
        });
        return 'matched';
      ` }, { signal: new AbortController().signal });
      expect(result.content).toMatchObject([{ text: expect.stringContaining('Returned: "matched"') }]);
    } finally {
      await coded.close('done');
    }
  });

  it.each([
    ['ordinary', 'context.waitForDownload(callback)'],
    ['bound', 'context.waitForDownload(callback.bind(null))'],
    ['proxied', 'context.waitForDownload(new Proxy(callback, {}))'],
    ['thenable', 'context.waitForDownload(() => ({ then() {} }))'],
    ['nested in options', 'context.waitForListener({ listeners: [callback] })'],
    ['bound in options', 'context.waitForListener({ listeners: [callback.bind(null)] })'],
    ['proxied in options', 'context.waitForListener({ listeners: [new Proxy(callback, {})] })'],
    ['class-prefixed method', 'context.waitForListener({ listeners: [({ classify() { return callback(); } }).classify] })'],
    ['renamed bound in options', 'context.waitForListener({ listeners: [Object.defineProperty(callback.bind(null), "name", { value: "ordinary" })] })'],
  ])('allows later commands when only a callback in an engine step is still running (%s)', async (_kind, action) => {
    const invoked = vi.fn();
    const release = gate();
    const wait = async (callback: () => Promise<void>): Promise<void> => {
      invoked();
      await Promise.race([callback(), release.promise]);
    };
    const fake = createFakeEngine({
      screens: { open: true },
      extend: () => (_handle, step) => ({
        context: {
          waitForDownload: step({ name: 'context.waitForDownload' }, (call, trigger: () => Promise<void>) =>
            raceAbort(() => wait(trigger), call.signal, 'download')),
          waitForListener: step({ name: 'context.waitForListener' }, (call, options: { listeners: [() => Promise<void>] }) =>
            raceAbort(() => wait(options.listeners[0]), call.signal, 'listener')),
        },
      }),
    });
    const coded = host(() => fake, { cleanupTimeout: 100 });
    const id = sessionId(await coded.open({}));
    const run = (code: string) => coded.call(id, 'run_code', { code }, { signal: new AbortController().signal });
    const fallback = setTimeout(release.open, 5_000);
    try {
      const { result: failed } = await run(`const callback = () => new Promise(() => {});
await context.waitForScreen(() => ${action}, { timeout: 200 });`);
      expect(invoked).toHaveBeenCalledOnce();
      expect(failed.content).toMatchObject([{ text: expect.stringMatching(/^Failed: ACTION_FAILED/) }]);
      expect(failed.content).toMatchObject([{ text: expect.not.stringContaining('CLEANUP_TIMEOUT') }]);
      expect((await run('return (await context.screens()).length;')).result.content).toMatchObject([{ text: expect.stringContaining('Returned: 1') }]);
    } finally {
      clearTimeout(fallback);
      release.open();
      await coded.close('done');
    }
  });

  it.each(['listing', 'poll listing', 'trigger', 'open', 'slow open'])('ends a saved route wait started between commands during %s', async (stage) => {
    const entered = gate();
    const release = gate();
    let route: (() => Promise<string>) | undefined;
    let holdList = false;
    const fake = createFakeEngine({
      screens: { open: true },
      extend: () => () => ({
        context: {
          route(handler: () => Promise<string>) { route = handler; },
          async pause() { entered.open(); await release.promise; },
        },
      }),
    });
    const windows = fake.screens!;
    const hooksFor = windows.hooksFor;
    const opened = vi.fn();
    windows.hooksFor = (handle) => {
      const hooks = hooksFor(handle);
      return {
        ...hooks,
        async list(call) {
          if (holdList) {
            holdList = false;
            entered.open();
            await release.promise;
          }
          return hooks.list(call);
        },
        async open(call) {
          opened();
          const tab = await hooks.open!(call);
          if (stage === 'open' || stage === 'slow open') {
            if (stage === 'open') call.signal.addEventListener('abort', release.open, { once: true });
            entered.open();
            await release.promise;
          }
          return tab;
        },
      };
    };
    const coded = host(() => fake, { cleanupTimeout: 100 });
    const id = sessionId(await coded.open({}));
    const run = (code: string) => coded.call(id, 'run_code', { code }, { signal: new AbortController().signal });
    try {
      const { result } = await run(`await context.route(async () => {
  const wait = async () => {
    try {
      await context.waitForScreen(async () => {
        ${stage === 'trigger' ? 'await context.pause();' : ''}
        await context.newScreen();
      });
      return 'opened';
    } catch (error) { return error.code; }
  };
  if (${stage !== 'poll listing'}) return wait();
  let outcome;
  await expect.poll(async () => {
    outcome = await wait();
    return true;
  }).toBe(true);
  return outcome;
});`);
      expect(result.isError).not.toBe(true);
      holdList = stage === 'listing' || stage === 'poll listing';
      const waiting = route!();
      expect(await Promise.race([entered.promise.then(() => 'started'), waiting])).toBe('started');
      const next = await run('return "next";');
      if (stage === 'slow open') {
        expect(next.errorCode).toBe('CLEANUP_TIMEOUT');
        expect((await run('return "blocked";')).errorCode).toBe('CLEANUP_TIMEOUT');
      } else {
        expect(next.result.content).toMatchObject([{ text: expect.stringMatching(/^Returned: "next"\n/) }]);
      }
      release.open();
      expect(await waiting).toBe('CANCELLED');
      await vi.waitFor(() => expect(windows.list()).toHaveLength(1));
      expect(opened).toHaveBeenCalledTimes(stage === 'open' || stage === 'slow open' ? 1 : 0);
      expect((await run('return (await context.screens()).length;')).result.content).toMatchObject([{ text: expect.stringMatching(/^Returned: 1\n/) }]);
    } finally {
      release.open();
      await coded.closeAll('done');
    }
  });

  it.each([false, true])('counts navigation once when a saved route overruns cleanup (navigation failed: %s)', async (failed) => {
    const release = gate();
    let route: (() => Promise<void>) | undefined;
    const fake = createFakeEngine({
      screens: { open: true },
      extend: () => () => ({ context: { route: (handler: () => Promise<void>) => { route = handler; } } }),
      async onNavigate(url) {
        if (!url.endsWith('/overrun')) return;
        await route?.();
        if (failed) throw new Error('navigation refused');
      },
    });
    const windows = fake.screens!;
    const hooksFor = windows.hooksFor;
    windows.hooksFor = (handle) => {
      const hooks = hooksFor(handle);
      return {
        ...hooks,
        async open(call) {
          const tab = await hooks.open!(call);
          await release.promise;
          return tab;
        },
      };
    };
    const summaries: McpSessionSummary[] = [];
    const coded = host(() => fake, { cleanupTimeout: 100, onSessionEnd: (summary) => summaries.push(summary) });
    const id = sessionId(await coded.open({}));
    const extra = { signal: new AbortController().signal };
    const fallback = setTimeout(release.open, 5_000);
    try {
      const code = `await context.route(async () => {
  try { await context.waitForScreen(async () => { await context.newScreen(); }, { timeout: 200 }); }
  catch (error) { if (error.code !== 'ACTION_FAILED') throw error; }
});`;
      const { result: registered } = await coded.call(id, 'run_code', { code }, extra);
      expect(registered.isError).not.toBe(true);
      const { result, errorCode } = await coded.call(id, 'navigate', { url: '/overrun' }, extra);
      expect(errorCode).toBe(failed ? 'APP_UNREACHABLE' : 'CLEANUP_TIMEOUT');
      expect(result.isError).toBe(true);
      const cleanup = { text: expect.stringContaining('CLEANUP_TIMEOUT') };
      expect(result.content).toMatchObject(failed ? [{ text: expect.stringContaining('navigation refused') }, cleanup] : [cleanup]);
    } finally {
      clearTimeout(fallback);
      release.open();
      await coded.closeAll('done');
    }
    expect(summaries[0]).toMatchObject({ failedCalls: 1, errorCodes: new Map([[failed ? 'APP_UNREACHABLE' : 'CLEANUP_TIMEOUT', 1]]) });
  });

  it('reports overdue cleanup in the reply of a project tool that throws', async () => {
    const release = gate();
    const refusal = 'tool refused';
    let route: (() => Promise<void>) | undefined;
    const fake = createFakeEngine({
      screens: { open: true },
      extend: () => () => ({ context: { route: (handler: () => Promise<void>) => { route = handler; } } }),
    });
    const windows = fake.screens!;
    const hooksFor = windows.hooksFor;
    windows.hooksFor = (handle) => {
      const hooks = hooksFor(handle);
      return {
        ...hooks,
        async open(call) {
          const tab = await hooks.open!(call);
          await release.promise;
          return tab;
        },
      };
    };
    const summaries: McpSessionSummary[] = [];
    const coded = host(() => fake, {
      cleanupTimeout: 100,
      onSessionEnd: (summary) => summaries.push(summary),
      tools: {
        // A tool can reach the app on its own, and the app's request then runs the saved route.
        refuse: defineTool({
          description: 'Run the saved route, then fail.',
          inputSchema: z.object({}),
          execute: async () => {
            await route?.();
            throw new Error(refusal);
          },
        }, { mutates: true }),
      },
    });
    const id = sessionId(await coded.open({}));
    const extra = { signal: new AbortController().signal };
    const fallback = setTimeout(release.open, 5_000);
    try {
      const code = `await context.route(async () => {
  try { await context.waitForScreen(async () => { await context.newScreen(); }, { timeout: 200 }); }
  catch (error) { if (error.code !== 'ACTION_FAILED') throw error; }
});`;
      const { result: registered } = await coded.call(id, 'run_code', { code }, extra);
      expect(registered.isError).not.toBe(true);
      const { result, errorCode } = await coded.call(id, 'refuse', {}, extra);
      expect(errorCode).toBe('ACTION_FAILED');
      expect(result.isError).toBe(true);
      expect(result.content).toMatchObject([{ text: expect.stringContaining(refusal) }, { text: expect.stringContaining('CLEANUP_TIMEOUT') }]);
      expect(await coded.call(id, 'observe', {}, extra)).toMatchObject({ errorCode: 'CLEANUP_TIMEOUT' });
    } finally {
      clearTimeout(fallback);
      release.open();
      await coded.closeAll('done');
    }
    expect(summaries[0]).toMatchObject({ failedCalls: 2, errorCodes: new Map([['ACTION_FAILED', 1], ['CLEANUP_TIMEOUT', 1]]) });
  });

  it('cancels an in-flight run_code call on its signal without breaking later calls or double-counting failures', async () => {
    const summaries: McpSessionSummary[] = [];
    const started = gate();
    const shared = globalThis as unknown as { runCodeStarted?: () => void };
    shared.runCodeStarted = () => started.open();
    const coded = host(() => createFakeEngine({ gadget: true }), { onSessionEnd: (summary) => summaries.push(summary) });
    const id = sessionId(await coded.open({}));
    try {
      const cancel = new AbortController();
      const slow = coded.call(
        id,
        'run_code',
        { code: 'globalThis.runCodeStarted(); await context.gadget.pace(60_000);' },
        { signal: cancel.signal },
      );
      await started.promise;
      cancel.abort();
      const cancelled = await slow;
      expect(cancelled.result.isError).toBe(true);
      expect(cancelled.errorCode).toBe('CANCELLED');
      const next = await coded.call(id, 'observe', {}, { signal: new AbortController().signal });
      expect(next.result.isError).not.toBe(true);
    } finally {
      delete shared.runCodeStarted;
      await coded.close('done', id);
    }
    expect(summaries[0]).toMatchObject({ failedCalls: 1, errorCodes: new Map([['CANCELLED', 1]]) });
  });

  it('threads per-call cancellation into screenshot file writes and leaves no file behind when cancelled', async () => {
    const started = gate();
    const release = gate();
    let seenSignal: AbortSignal | undefined;
    const fake = createFakeEngine({ artifacts: true });
    const baseStart = fake.engine.start!.bind(fake.engine);
    const wrappedEngine: typeof fake.engine = {
      ...fake.engine,
      async start(options) {
        const runtime = await baseStart(options);
        const baseLaunch = runtime.launch.bind(runtime);
        return {
          ...runtime,
          async launch(launchOptions) {
            const handle = await baseLaunch(launchOptions);
            const origScreenshot = handle.artifacts!.screenshot!.bind(handle.artifacts);
            return {
              ...handle,
              artifacts: {
                ...handle.artifacts,
                async screenshot(opts, call) {
                  seenSignal = call.signal;
                  started.open();
                  await release.promise;
                  return origScreenshot(opts, call);
                },
              },
            };
          },
        };
      },
    };
    const coded = host(() => ({ ...fake, engine: wrappedEngine }));
    const id = sessionId(await coded.open({}));
    try {
      const cancel = new AbortController();
      const pending = coded.call(id, 'screenshot', { path: 'shots/aborted.png' }, { signal: cancel.signal });
      await started.promise;
      expect(seenSignal?.aborted).toBe(false);
      cancel.abort();
      expect(seenSignal?.aborted).toBe(true);
      const result = await pending;
      expect(result.result.isError).toBe(true);
      expect(result.errorCode).toBe('CANCELLED');
      release.open();
      await coded.call(id, 'observe', {}, { signal: new AbortController().signal });
      expect(existsSync(path.join(dir, 'shots/aborted.png'))).toBe(false);
    } finally {
      release.open();
      await coded.close('done', id);
    }
  });

  it('keeps the app timeout while run_code overrides screen navigation on the same context', async () => {
    let extensions = 0;
    const fake = createFakeEngine({ extend: () => () => { extensions += 1; return {}; } });
    const coded = host(() => fake);
    const id = sessionId(await coded.open({}));
    const signal = new AbortController().signal;
    for (const timeout of [undefined, 1234]) {
      const code = "await app.open(); await screen.navigate('/next'); return context.screen === screen;";
      const { result } = await coded.call(id, 'run_code', { code, timeout }, { signal });
      expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining('Returned: true') })]);
      const calls = fake.operations.filter(({ method }) => method.startsWith('navigate('));
      const [appOpenTimeout, screenNavTimeout] = calls.slice(-2).map((call) => call.timeoutMs);
      expect(appOpenTimeout).toBeGreaterThanOrEqual(119_000);
      expect(appOpenTimeout).toBeLessThanOrEqual(120_000);
      expect(screenNavTimeout).toBe(timeout ?? 5_000);
    }
    expect(extensions).toBe(1);
    await coded.close('done');
  });

  it("exposes engine members to run_code only through context and lists none of core's own", async () => {
    const fake = createFakeEngine({ screens: { open: true }, extend: () => () => ({ screen: () => ({ advance: () => 5 }), context: { default: 'kept', 'my-api': 'kept too', gadget: 'gadget' } }) });
    const coded = host(() => fake);
    const opened = await coded.open({});
    const line = /^ {2}context: a test body's context: (.*); what the engine adds: (.*)\.$/m.exec(opened.text);
    expect(opened.text).toMatch(/^  screen: .*startRecording\(options\?\), stopRecording\(\)/m);
    expect(opened.text).toMatch(/^  screen: .*navigate\(url\).*advance\(\)/m);
    expect(opened.text).not.toMatch(/^  screen: .*\b(back|waitForURL)\(/m);
    expect(line?.[1]).toBe('platform, metadata, app, screen, storage, screens(), waitForScreen(), newScreen()');
    expect(line?.[2]?.split(', ').toSorted()).toEqual(['default', 'gadget', 'my-api']);
    const id = sessionId(opened);
    const { result: ran } = await coded.call(id, 'run_code', { code: "return [typeof newScreen, typeof gadget, typeof device, context.default, context['my-api'], context.platform].join(' ');" }, { signal: new AbortController().signal });
    const text = ran.content.map((part) => ('text' in part ? part.text : '')).join('\n');
    expect(ran.isError === true, text).toBe(false);
    expect(text).toMatch(/^Returned: "undefined undefined undefined kept kept too fake"\n/);
    await coded.close('done');
  });

  it('fails run_code at its time limit even when the code catches the failure the limit causes', async () => {
    const coded = host(() => createFakeEngine({ gadget: true }));
    const id = sessionId(await coded.open({}));
    // The limit is five minutes: a fake clock reaches it, and keeps moving so the call can observe the screen after.
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const running = coded.call(id, 'run_code', { code: "try { await context.gadget.pace(600_000); } catch { return 'caught'; }" }, { signal: new AbortController().signal });
      const finished = running.then((result) => ({ result: result.result }));
      let outcome: Awaited<typeof finished> | undefined;

      for (let step = 0; outcome === undefined && step < 40; step++) {
        await vi.advanceTimersByTimeAsync(10_000);
        // A call that has finished wins the race with a value that is already there.
        outcome = await Promise.race([finished, Promise.resolve(undefined)]);
      }

      if (outcome === undefined) {
        throw new Error('run_code did not finish within 400 s of fake time');
      }

      const ran = outcome.result;
      const text = ran.content.map((part) => ('text' in part ? part.text : '')).join('\n');
      expect(ran.isError, text).toBe(true);
      expect(text).toContain('run_code: the code did not finish within 300000 ms');
    } finally {
      vi.useRealTimers();
      await coded.close('done');
    }
  });

  it('leaves the tests and suite hooks of a suite run_code starts on their own attempts', async () => {
    const nested = createProject({
      'tests/nested.e2e.ts': `import { beforeAll, expect, test } from 'e2e';

beforeAll(() => {
  test.setTimeout(4_000);
});

test('runs on its own attempt', async () => {
  test.setTimeout(4_000);
  const started = Date.now();
  // Gives up at the run's assertionTimeout, which only the attempt carries; off it, a poll waits 5 s.
  const failure: unknown = await expect.poll(() => false).toBe(true).then(() => undefined, (error: unknown) => error);
  if (failure === undefined) throw new Error('the poll passed');
  if (Date.now() - started > 2_000) throw new Error('the poll ignored the run assertionTimeout');
});
`,
    });
    const shared = globalThis as unknown as { nestedSuite?: unknown };
    shared.nestedSuite = {
      cwd: nested.dir,
      config: { targets: [{ name: 'fake', engine: createFakeEngine({ platform: 'test' }).engine, app: FAKE_APP }], assertionTimeout: 150 },
    };
    const coded = host(engines().next);
    try {
      const id = sessionId(await coded.open({}));
      const runner = new URL('../../dist/runner.js', import.meta.url).href;
      const code = `const { run } = await import(${JSON.stringify(runner)}); const { exitCode, report } = await run(globalThis.nestedSuite); return [exitCode, ...report.run.results.map((result) => result.status + ' ' + (result.attempts[0]?.error?.message ?? '')), ...report.run.errors.map((error) => error.message)].join(' | ');`;
      const { result: ran } = await coded.call(id, 'run_code', { code }, { signal: new AbortController().signal });
      const text = ran.content.map((part) => ('text' in part ? part.text : '')).join('\n');
      expect(ran.isError === true, text).toBe(false);
      expect(text).toContain('Returned: "0 | passed "');
    } finally {
      delete shared.nestedSuite;
      await coded.close('done');
      nested.cleanup();
    }
  });

  it('answers UNKNOWN_TOOL for a name every object inherits', async () => {
    const signal = new AbortController().signal;
    const sessions = host(engines().next);
    const id = sessionId(await sessions.open({}));
    try {
      for (const name of ['constructor', 'toString', '__proto__']) {
        const unknown = expect.objectContaining({ code: 'UNKNOWN_TOOL' });
        expect(() => sessions.call(id, name, {}, { signal })).toThrow(unknown);
        expect(() => sessions.catalog(id, name)).toThrow(unknown);
      }
    } finally {
      await sessions.close('done', id);
    }
  });

  it('reports one summary per open: its calls by tool, its failures by code, and how it ended', async () => {
    const summaries: McpSessionSummary[] = [];
    const counted = host(engines().next, { idleMs: 300, onSessionEnd: (summary) => summaries.push(summary) });
    const signal = new AbortController().signal;
    const id = sessionId(await counted.open({}));
    await counted.call(id, 'observe', {}, { signal });
    const { result: missed } = await counted.call(id, 'tap', { target: 'n999' }, { signal });
    expect(missed.isError).toBe(true);
    // The code comes from the failure itself, never from text the agent typed that looks like one.
    const { result: lookalike } = await counted.call(id, 'select', { target: 'n999', value: 'Order failed: VIP_TIER: gold' }, { signal });
    expect(lookalike.isError).toBe(true);
    expect(() => counted.call(id, 'teleport', {}, { signal })).toThrow(/UNKNOWN_TOOL|not available/);
    await counted.close('closed by the agent', id);
    await expect(counted.open({ target: 'nowhere' })).rejects.toMatchObject({ code: 'UNKNOWN_TARGET' });
    await counted.open({});
    await expect.poll(() => summaries, { timeout: 5_000 }).toHaveLength(3);

    const [closed, failed, idle] = summaries as [McpSessionSummary, McpSessionSummary, McpSessionSummary];
    expect(closed).toMatchObject({
      outcome: 'closed',
      endedBy: 'agent',
      platform: 'kiosk',
      engine: { name: 'fake' },
      headed: false,
      concurrent: 0,
      toolCalls: new Map([['observe', 1], ['select', 1], ['tap', 1], ['teleport', 1]]),
      projectToolCalls: 0,
      failedCalls: 3,
      errorCodes: new Map([['LOCATOR_NOT_FOUND', 2], ['UNKNOWN_TOOL', 1]]),
    });
    expect(closed.durationMs).toBeGreaterThan(0);
    expect(failed).toMatchObject({ outcome: 'open-failed', endedBy: undefined, openErrorCode: 'UNKNOWN_TARGET', platform: undefined });
    expect(idle).toMatchObject({ outcome: 'closed', endedBy: 'idle', platform: 'kiosk' });
  });

  it('redacts a secret from what a project tool returns or throws', async () => {
    const echo = defineTool(
      { description: 'Echo the admin password.', inputSchema: z.object({}), execute: async () => 'pw=kiosk-pw' },
      { mutates: false },
    );
    const leak = defineTool(
      { description: 'Fail with the admin password.', inputSchema: z.object({}), execute: async () => { throw new Error('denied kiosk-pw'); } },
      { mutates: false },
    );
    const extra = { signal: new AbortController().signal };
    const text = (result: { content: { type: string; text?: string }[] }) => result.content.map((part) => part.text ?? '').join('\n');
    const session = host(engines().next, { tools: { echo, leak } });
    const id = sessionId(await session.open({}));

    const { result: echoed } = await session.call(id, 'echo', {}, extra);
    expect(text(echoed)).toBe('pw=<secret:admin.password>');
    const { result: thrown } = await session.call(id, 'leak', {}, extra);
    expect(thrown.isError).toBe(true);
    expect(text(thrown)).toContain('denied <secret:admin.password>');
    expect(text(thrown)).not.toContain('kiosk-pw');
    await session.close('done', id);
  });

  it('counts an action that failed and then could not look at the screen as one failed call', async () => {
    let broken = false;
    const fake = createFakeEngine({
      observe: () => {
        if (broken) throw new Error('screen unavailable');
      },
    });
    const summaries: McpSessionSummary[] = [];
    const counted = host(() => fake, { onSessionEnd: (summary) => summaries.push(summary) });
    const id = sessionId(await counted.open({}));
    broken = true;
    const { result } = await counted.call(id, 'tap', { target: 'n999' }, { signal: new AbortController().signal });
    expect(result.isError).toBe(true);
    broken = false;
    await counted.close('done', id);
    expect(summaries[0]).toMatchObject({ toolCalls: new Map([['tap', 1]]), failedCalls: 1 });
  });

  it('logs a warning with recent output when a shared app command exits and restarts it for the next session', async () => {
    writeStartupScripts(dir);
    writeFileSync(path.join(dir, 'crashing.cjs'), `
const fs = require('node:fs');
setInterval(() => {
  if (fs.existsSync('crash')) {
    console.error('fatal: boom from shared app');
    process.exit(1);
  }
}, 10);
require('./server.cjs');
`);
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const shared = host(engines().next, {
      maxSessions: 2,
      app: { url, command: { executable: process.execPath, args: ['crashing.cjs', String(port)], log: 'app.log' } },
    });
    const first = sessionId(await shared.open({}));
    try {
      writeFileSync(path.join(dir, 'crash'), '');
      await expect.poll(
        () => logs.find((entry) => entry.startsWith('warning: app:') && entry.includes('exited with code 1 after becoming ready')),
        { timeout: 5_000 },
      ).toContain('fatal: boom from shared app');
      rmSync(path.join(dir, 'crash'));
      const second = sessionId(await shared.open({}));
      expect(startupLog(dir)).toBe('app\napp\n');
      await shared.close('done', second);
    } finally {
      await shared.close('done', first).catch(() => undefined);
    }
  });

  it('redacts URL credentials, query strings, and fragments when open_session fails to navigate', async () => {
    const failing = host(
      engines({
        onNavigate: () => {
          throw new Error('net::ERR_ABORTED at /login?token=secret123#frag and https://user:hunter2@app.test/login?token=secret123#frag');
        },
      }).next,
    );
    const opened = await failing.open({ path: '/login?token=secret123#frag' });
    const id = sessionId(opened);
    try {
      expect(opened.text).toContain('Opening /login failed:');
      expect(opened.text).not.toMatch(/hunter2|secret123|frag/);
    } finally {
      await failing.close('done', id);
    }

    // Redirected URL extending the input query (with & or ;) and bracketed echoes must all be redacted.
    const redirected = host(
      engines({
        onNavigate: () => {
          throw new Error('net::ERR_ABORTED at https://app.test/login?token=abc&session=SECRET_SESSION and /login?token=abc;session=SECRET_SEMI and /login?token=abc&filter[x]=1&session=SECRET_BRACKET and (/login?token=abc&next=(a)&session=SECRET_PAREN) and [/login?token=abc]');
        },
      }).next,
    );
    const redirOpened = await redirected.open({ path: '/login?token=abc' });
    const redirId = sessionId(redirOpened);
    try {
      expect(redirOpened.text).not.toMatch(/SECRET_SESSION|SECRET_SEMI|SECRET_BRACKET|SECRET_PAREN|token=abc/);
    } finally {
      await redirected.close('done', redirId);
    }

    // Without app.url, configuration refusals (APP_URL_REQUIRED) must redact whitespace-padded, spaced, and userinfo paths too.
    const noBase = host(engines().next, { app: {} });
    for (const badPath of [' /reset?token=secret999#frag ', '/cb?q=a b&token=secret999', ' /user:secret999@sso.test/cb?code=xyz ']) {
      const refusal = await noBase.open({ path: badPath }).then(() => undefined, (cause: unknown) => cause as Error);
      expect(refusal).toMatchObject({ code: 'APP_URL_REQUIRED' });
      expect(refusal?.message).not.toMatch(/secret999|frag|code=xyz/);
    }
  });
});
