import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EngineCall } from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfiguredInitScripts, initScriptLabel, initScriptPreload, testInitScriptSource, validateInitScripts } from '../../src/init-scripts.ts';
import { resolveOptions } from '../../src/options.ts';
import { PageSetup } from '../../src/page-setup.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { deferred } from './support/fake-browser.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A project directory with one script file in it. */
function project(source: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'bidi-init-'));
  dirs.push(dir);
  writeFileSync(path.join(dir, 'seed.js'), source);
  return dir;
}

/** Runs one preload declaration the way the browser calls it, in this process. */
function runPreload(declaration: string): void {
  (new Function(`return (${declaration})`)() as () => void)();
}

const call = (overrides: Partial<EngineCall> = {}): EngineCall => ({
  origin: 'test',
  timeoutMs: 1_000,
  signal: new AbortController().signal,
  ...overrides,
});

describe('init scripts', () => {
  it('refuses a configured list that is not one of scripts, naming the entry', () => {
    expect(() => validateInitScripts('x')).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: 'bidi({ initScripts }) must be an array of scripts' }));
    expect(() => validateInitScripts(['ok', 3])).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: 'bidi({ initScripts })[1] must be a string of source, a { path }, or a function, got number' }));
    expect(() => validateInitScripts([{ path: 'a.js', other: 1 }])).toThrow(expect.objectContaining({ message: 'bidi({ initScripts })[0] takes only path, got other' }));
    expect(() => validateInitScripts([{ path: '' }])).toThrow(expect.objectContaining({ message: 'bidi({ initScripts })[0] path must be a non-empty string' }));
    expect(() => validateInitScripts(Array.from({ length: 2 }, (_, index) => (index === 0 ? 'a' : (undefined as unknown as string))))).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('takes the option through resolveOptions', () => {
    expect(resolveOptions({ initScripts: ['window.x = 1'] }).initScripts).toEqual(['window.x = 1']);
    expect(() => resolveOptions({ initScripts: [null] } as never)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('runs a function with its JSON argument, parsed in the page', async () => {
    const source = await testInitScriptSource(
      (value: { __proto__: number }) => {
        (globalThis as { seeded?: unknown }).seeded = Object.keys(value);
      },
      { arg: JSON.parse('{"__proto__": 1}') as never },
      (file) => file,
    );
    runPreload(initScriptPreload(source));
    expect((globalThis as { seeded?: unknown }).seeded).toEqual(['__proto__']);
  });

  it('refuses an argument beside a script that is not a function, and an argument that is not JSON', async () => {
    await expect(testInitScriptSource('window.x = 1', { arg: 1 }, (file) => file)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: 'context.addInitScript takes an argument only with a function script' });
    await expect(testInitScriptSource(() => undefined, { arg: () => 1 }, (file) => file)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(testInitScriptSource(5, undefined, (file) => file)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('reads a path against the project root, naming the file in the page', async () => {
    const root = project('globalThis.fromFile = 1;');
    const configured = new ConfiguredInitScripts([{ path: 'seed.js' }]);
    await configured.load(root);
    expect(configured.forAttempt()).toEqual([`globalThis.fromFile = 1;\n//# sourceURL=${path.join(root, 'seed.js')}`]);
    expect(await configured.doctor(root)).toEqual([{ id: 'init-scripts', status: 'pass', message: '1 script reads' }]);
  });

  it('fails the load and the doctor check for a file that cannot be read', async () => {
    const root = project('');
    const configured = new ConfiguredInitScripts([{ path: 'missing.js' }]);
    await expect(configured.load(root)).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringMatching(/^bidi\(\{ initScripts \}\)\[0\] path cannot be read: .*missing\.js \(ENOENT\)$/) });
    expect(await configured.doctor(root)).toEqual([expect.objectContaining({ id: 'init-scripts', status: 'fail' })]);
  });

  it('keeps a trailing line comment off the closing brace', () => {
    expect(() => runPreload(initScriptPreload('globalThis.y = 2 // trailing'))).not.toThrow();
  });

  it('labels a step by the file or the kind, never the source', () => {
    expect(initScriptLabel({ path: 'seed.js' })).toBe('seed.js');
    expect(initScriptLabel(() => undefined)).toBe('function');
    expect(initScriptLabel('secret source')).toBe('source');
  });
});

describe('PageSetup', () => {
  /** A connection that records what it was sent. */
  function recorder() {
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    let nextId = 0;
    const connection = {
      closed: false,
      send: (method: string, params: Record<string, unknown>) => {
        sent.push({ method, params });
        return Promise.resolve(method === 'script.addPreloadScript' ? { script: `s${(nextId += 1)}` } : {});
      },
    } as unknown as BidiConnection;
    return { sent, connection };
  }

  it('registers the configured scripts and the added ones, in order, on each user context it opens', async () => {
    const { sent, connection } = recorder();
    let userContext: string | undefined;
    const configured = new ConfiguredInitScripts(['configured()']);
    await configured.load(process.cwd());
    const setup = new PageSetup(resolveOptions({ initScripts: ['configured()'] }), { connection: () => connection, userContext: () => userContext }, configured.forAttempt());
    userContext = 'uc1';
    await setup.install(connection, 'uc1');
    await setup.addInitScript('added()', call());
    await setup.install(connection, 'uc2');
    expect(sent.filter(({ method }) => method === 'script.addPreloadScript').map(({ params }) => [params['userContexts'], params['functionDeclaration']])).toEqual([
      [['uc1'], initScriptPreload('configured()')],
      [['uc1'], initScriptPreload('added()')],
      [['uc2'], initScriptPreload('configured()')],
      [['uc2'], initScriptPreload('added()')],
    ]);
  });

  it("sends nothing once its step ended, and keeps none the browser refused for the next user context", async () => {
    let receive: (message: string) => void = () => undefined;
    const sentSources: string[] = [];
    const transport: BidiTransport = {
      send: (message) => {
        const { id, params } = JSON.parse(message) as { id: number; params: { functionDeclaration: string } };
        sentSources.push(params.functionDeclaration);
        const refused = params.functionDeclaration.includes('refused()');
        queueMicrotask(() => receive(JSON.stringify(refused ? { type: 'error', id, error: 'invalid argument', message: 'no' } : { type: 'success', id, result: { script: 'id' } })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const live = new BidiConnection(transport);
    const setup = new PageSetup(resolveOptions({}), { connection: () => live, userContext: () => 'uc1' });
    await setup.addInitScript('kept()', call());
    await expect(setup.addInitScript('refused()', call())).rejects.toThrow();
    const aborted = new AbortController();
    aborted.abort(new Error('done'));
    await expect(setup.addInitScript('cancelled()', call({ signal: aborted.signal }))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(sentSources).not.toContain(initScriptPreload('cancelled()'));
    const { sent, connection } = recorder();
    await setup.install(connection, 'uc2');
    expect(sent.filter(({ method }) => method === 'script.addPreloadScript').map(({ params }) => params['functionDeclaration'])).toEqual([initScriptPreload('kept()')]);
  });

  it('unregisters configured and added preload script IDs on uninstall and drops late registrations', async () => {
    const { sent, connection } = recorder();
    let userContext: string | undefined = 'uc1';
    const configured = new ConfiguredInitScripts(['configured()']);
    await configured.load(process.cwd());
    const setup = new PageSetup(resolveOptions({ initScripts: ['configured()'] }), { connection: () => connection, userContext: () => userContext }, configured.forAttempt());
    await setup.install(connection, 'uc1');
    await setup.addInitScript('added()', call());
    await setup.uninstall('uc1');
    expect(sent.filter(({ method }) => method === 'script.removePreloadScript').map(({ params }) => params['script'])).toEqual(['s1', 's2']);

    // A preload registration that resolves after uninstall removes itself immediately.
    const late = deferred<{ script: string }>();
    const removed: string[] = [];
    const lateConnection = {
      closed: false,
      send: (method: string, params: Record<string, unknown>) => {
        if (method === 'script.addPreloadScript') return late.promise;
        if (method === 'script.removePreloadScript') removed.push(String(params['script']));
        return Promise.resolve({});
      },
    } as unknown as BidiConnection;
    const lateSetup = new PageSetup(resolveOptions({}), { connection: () => lateConnection, userContext: () => userContext });
    userContext = 'uc2';
    const pending = lateSetup.addInitScript('late()', call());
    await Promise.resolve();
    userContext = undefined;
    await lateSetup.uninstall('uc2');
    late.resolve({ script: 'late-id' });
    await pending;
    expect(removed).toEqual(['late-id']);
  });
});
