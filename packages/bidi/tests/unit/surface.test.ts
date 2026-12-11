import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineStepFactory } from '@e2e-dev/core/engine';
import { createBrowser } from '../../src/browser.ts';
import { bidi } from '../../src/engine.ts';
import { launchBrowser } from '../../src/launch/launch.ts';
import { gotoNetworkIdle } from '../../src/network-fixture.ts';
import type { BidiSurface } from '../../src/surface.ts';
import { cleanup, deferred, fakeBrowser, listening, operation, signal, started, startedWorker, type Answer, type Heard } from './support/fake-browser.ts';

vi.mock('../../src/launch/launch.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/launch/launch.ts')>()), launchBrowser: vi.fn() }));

afterEach(() => {
  vi.mocked(launchBrowser).mockReset();
  vi.unstubAllEnvs();
});

/** A top-level context the browser reports created or destroyed. */
const topLevel = (context: string, userContext: string, url = 'about:blank') => ({ context, parent: null, url, userContext, children: null, clientWindow: 'w', originalOpener: null });

describe('BidiSurface handles', () => {
  it('changes nothing once its handle closed under a new tab, a restart, or a clear', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    // The handle closes right after `newTab` made its last check, before its caller resumes: nothing is shown.
    for (const run of [(surface: BidiSurface) => surface.openTab(operation()), (surface: BidiSurface) => surface.restart(operation())]) {
      const surface = await worker.openSurface(listening());
      const inner = surface as unknown as { newTab: (generation?: number) => Promise<unknown> };
      const original = inner.newTab.bind(surface);
      let ending: Promise<void> | undefined;
      inner.newTab = async (generation) => {
        const tab = await original(generation);
        ending = surface.dispose(cleanup);
        return tab;
      };
      await expect(run(surface)).rejects.toMatchObject({ code: 'INVALID_STATE' });
      await ending;
      expect(surface.shownTab()).toBeUndefined();
      expect(() => surface.tabFor({})).toThrow(/no app page is open/);
    }

    // A clear that outlived its budget: the user context it got after its handle closed is removed, and the next handle's stands.
    const surface = await worker.openSurface(listening());
    const created = deferred<Answer>();
    fake.answers.set('browser.createUserContext', () => created.promise);
    await expect(surface.reset(operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    fake.answers.delete('browser.createUserContext');
    await surface.dispose(cleanup);
    const next = await worker.openSurface(listening());
    const shown = next.shownTab()!.context;
    created.resolve({ result: { userContext: 'late' } });
    await vi.waitFor(() => expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toContain('late'));
    expect(fake.calls('script.addPreloadScript').map((each) => each.params['userContexts'])).not.toContainEqual(['late']);
    expect(fake.calls('browsingContext.create').map((each) => each.params['userContext'])).not.toContain('late');
    expect(next.openTabs().map((tab) => tab.context)).toEqual([shown]);
  });

  it('opens no user context again once its handle closed, a restore that read its Blob across the close too', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const surface = await worker.openSurface(listening());
    await surface.dispose(cleanup);
    const contexts = fake.calls('browser.createUserContext').length;
    await expect(surface.reset(operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });

    const restoring = await worker.openSurface(listening());
    const read = deferred<ArrayBuffer>();
    const data = { arrayBuffer: () => read.promise } as unknown as Blob;
    const restore = restoring.setStorage({ data }, operation());
    await restoring.dispose(cleanup);
    read.resolve(new ArrayBuffer(0));
    await expect(restore).rejects.toMatchObject({ code: 'INVALID_STATE' });
    // The second handle's own user context, and none after either close.
    expect(fake.calls('browser.createUserContext')).toHaveLength(contexts + 1);
  });

  it('opens a tab in front only once the gesture under way on Firefox ended, so the new tab takes none of its input', async () => {
    const fake = fakeBrowser('firefox');
    const worker = await startedWorker(fake, { browser: 'firefox' });
    const first = await worker.openSurface(listening());
    const pressed = deferred<Answer>();
    const before = fake.calls('input.performActions').length;
    fake.answers.set('input.performActions', () => pressed.promise);
    const gesture = first.pressKey('Enter', operation());
    await vi.waitFor(() => expect(fake.calls('input.performActions')).toHaveLength(before + 1));
    fake.answers.delete('input.performActions');
    const tabs = fake.calls('browsingContext.create').length;
    const opening = worker.openSurface(listening());
    await vi.waitFor(() => expect(fake.calls('script.addPreloadScript').length).toBeGreaterThan(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls('browsingContext.create')).toHaveLength(tabs);
    pressed.resolve({ result: {} });
    await gesture;
    await opening;
    expect(fake.calls('browsingContext.create')).toHaveLength(tabs + 1);
    // The key went to the first handle's tab, the one in front while it was pressed.
    expect(fake.landed[before]).toBe(first.openTabs()[0]!.context);
  });

  it('opens a plain handle of contract members only', async () => {
    const handle = await (await startedWorker(fakeBrowser())).open(listening());
    expect(Object.getPrototypeOf(handle)).toBe(Object.prototype);
    expect(Object.keys(handle).toSorted()).toEqual(
      ['actions', 'artifacts', 'back', 'dispose', 'extend', 'flush', 'info', 'keyboard', 'locate', 'measureViewportIntersection', 'navigate', 'observe', 'perform', 'performAt', 'pointerActions', 'readStyle', 'reset', 'resize', 'restart', 'screens', 'storage'].toSorted(),
    );
    await handle.dispose(cleanup);
  });

  it('adds the browser members to context flat, names the browser in metadata, and keeps browser as the deprecated alias', async () => {
    const surface = await started(fakeBrowser());
    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const { members, metadata, browser } = createBrowser(surface, steps, (url) => url);
    expect(Object.keys(members)).not.toContain('name');
    expect(Object.keys(members)).not.toContain('version');
    // Deprecated on arrival: screens replace them on `context`, so only the alias keeps them.
    for (const deprecated of ['tabs', 'newTab', 'waitForPopup']) expect(Object.keys(members)).not.toContain(deprecated);
    expect(browser.newTab).toBeTypeOf('function');
    expect(members.cookies).toBe(browser.cookies);
    expect({ ...metadata }).toEqual({ browser: browser.name, version: browser.version });
    expect(metadata.browser).toBe(surface.identity().name);
    // `expect(context)` and `expect(browser)` reach the same matchers.
    const brand = Symbol.for('e2e.expectation.v1');
    expect(Object.keys(Reflect.get(members, brand) as object).toSorted()).toEqual(Object.keys(Reflect.get(browser, brand) as object).toSorted());
    await surface.dispose(cleanup);
  });

  it('forgets the tabs it opened once they closed or the handle closed', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const own = (surface as unknown as { ownContexts: Set<string> }).ownContexts;
    await surface.openTab(operation());
    fake.emit('browsingContext.contextDestroyed', topLevel('tab3', 'uc1'));
    expect([...own]).toEqual(['tab2']);
    await surface.dispose(cleanup);
    expect(own.size).toBe(0);
  });

  it('asks again at the next teardown for a user context the browser did not remove', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    fake.answers.set('browser.removeUserContext', () => ({ error: 'unknown error' }));
    await (await worker.open(listening())).dispose(cleanup);
    fake.answers.delete('browser.removeUserContext');
    await (await worker.open(listening())).dispose(cleanup);
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1', 'uc1', 'uc3']);
    await (await worker.open(listening())).dispose(cleanup);
    // Confirmed gone, it is not asked for again.
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1', 'uc1', 'uc3', 'uc5']);
  });

  it('adopts no popup that closed while the engine opened a tab', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const opening = surface.openTab(operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.create')).toHaveLength(2));
    fake.emit('browsingContext.contextCreated', topLevel('popup', 'uc1'));
    fake.emit('browsingContext.contextDestroyed', topLevel('popup', 'uc1'));
    created.resolve({ result: { context: 'mine' } });
    await opening;
    expect(surface.openTabs().map((tab) => tab.context)).toEqual(['tab2', 'mine']);
  });

  it('runs two handles side by side on one browser, each with its own user context, tabs, and events', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const heardFirst: Heard = { events: [], errors: [] };
    const heardSecond: Heard = { events: [], errors: [] };
    const first = await worker.openSurface(listening(heardFirst));
    const second = await worker.openSurface(listening(heardSecond));
    expect(vi.mocked(launchBrowser)).toHaveBeenCalledTimes(1);
    expect(fake.calls('browser.createUserContext')).toHaveLength(2);
    expect(first.openTabs().map((tab) => tab.context)).toEqual(['tab2']);
    expect(second.openTabs().map((tab) => tab.context)).toEqual(['tab4']);

    // A popup goes to the handle whose user context it opened in, and nowhere else.
    fake.emit('browsingContext.contextCreated', topLevel('popup', 'uc3', 'http://app/help'));
    expect(first.openTabs().map((tab) => tab.context)).toEqual(['tab2']);
    expect(second.openTabs().map((tab) => tab.context)).toEqual(['tab4', 'popup']);
    expect(heardSecond.events).toContainEqual({ type: 'navigation', line: 'the app opened a new tab at http://app/help' });
    expect(heardFirst.events).toEqual([]);

    // Console lines and page errors go to the handle whose tab logged them.
    fake.emit('log.entryAdded', { type: 'console', level: 'warn', text: 'careful', source: { realm: 'r', context: 'tab2' }, timestamp: 0, method: 'warn', args: [] });
    fake.emit('log.entryAdded', { type: 'javascript', level: 'error', text: 'TypeError: x is undefined', source: { realm: 'r', context: 'popup' }, timestamp: 0 });
    expect(heardFirst.events).toEqual([{ type: 'console', level: 'warning', text: 'careful' }]);
    expect(heardSecond.events).toContainEqual({ type: 'pageError', text: 'TypeError: x is undefined' });

    // Closing one leaves the other running.
    await first.dispose(cleanup);
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1']);
    expect(second.openTabs().map((tab) => tab.context)).toEqual(['tab4', 'popup']);
    fake.emit('log.entryAdded', { type: 'console', level: 'info', text: 'still here', source: { realm: 'r', context: 'tab4' }, timestamp: 0, method: 'log', args: [] });
    expect(heardSecond.events).toContainEqual({ type: 'console', level: 'info', text: 'still here' });
  });

  it('reports a failed request and an error status to the handle whose tab sent it', async () => {
    const fake = fakeBrowser();
    const heard: Heard = { events: [], errors: [] };
    await started(fake, {}, listening(heard));
    const request = { request: 'r1', url: 'http://app/api', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: 0, destination: '', initiatorType: null, timings: {} };
    fake.emit('network.responseCompleted', { context: 'tab2', request, response: { status: 200, url: 'http://app/api' } });
    fake.emit('network.responseCompleted', { context: 'tab2', request, response: { status: 503, url: 'http://app/api' } });
    fake.emit('network.fetchError', { context: 'tab2', request, errorText: 'net::ERR_CONNECTION_REFUSED' });
    fake.emit('network.fetchError', { context: 'elsewhere', request, errorText: 'net::ERR_FAILED' });
    expect(heard.events).toEqual([
      { type: 'network', method: 'GET', url: 'http://app/api', status: 503 },
      { type: 'network', method: 'GET', url: 'http://app/api', error: 'net::ERR_CONNECTION_REFUSED' },
    ]);
  });

  it('reports an unhandled dialog as an error event, not the next step, and flushes a running handler without throwing', async () => {
    const fake = fakeBrowser();
    const heard: Heard = { events: [], errors: [] };
    const surface = await started(fake, {}, listening(heard));
    fake.emit('browsingContext.userPromptOpened', { context: 'tab2', handler: 'ignore', message: 'are you sure?', type: 'confirm', userContext: 'uc1' });
    await surface.flush(operation());
    expect(heard.errors).toMatchObject([{ code: 'INVALID_STATE', message: 'unhandled confirm dialog: are you sure?' }]);
    expect(fake.calls('browsingContext.handleUserPrompt').map((each) => each.params['accept'])).toEqual([false]);
    // The next step runs as it would have.
    fake.answers.set('browsingContext.getTree', () => ({ result: { contexts: [{ url: 'http://app/' }] } }));
    await expect(surface.listScreens(operation())).resolves.toHaveLength(1);

    let release: () => void = () => undefined;
    surface.onDialog(async (dialog) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      throw new Error(`the handler broke on ${dialog.message}`);
    });
    fake.emit('browsingContext.userPromptOpened', { context: 'tab2', handler: 'ignore', message: 'again', type: 'alert', userContext: 'uc1' });
    const flushing = surface.flush(operation());
    release();
    await expect(flushing).resolves.toBeUndefined();
    expect(heard.errors).toHaveLength(2);
    expect(String(heard.errors[1])).toMatch(/the handler broke on again/);
  });

  it('fails the viewport change, the screen list, the cookie calls, and a new tab that follow a dialog nothing answered', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    // The members `context` gets flat, which the deprecated `browser` shares.
    const browser = createBrowser(surface, steps, (url) => new URL(url, 'http://app/').href).browser;
    // Waits for the decline, not a flush: a flush would report the failure instead of leaving it to the next step.
    const unanswered = async (message: string) => {
      const declined = fake.calls('browsingContext.handleUserPrompt').length;
      fake.emit('browsingContext.userPromptOpened', { context: 'tab2', handler: 'ignore', message, type: 'alert', userContext: 'uc1' });
      await vi.waitFor(() => expect(fake.calls('browsingContext.handleUserPrompt')).toHaveLength(declined + 1));
    };

    await unanswered('before the resize');
    const sized = fake.calls('browsingContext.setViewport').length;
    await expect(browser.setViewport({ width: 800, height: 600 })).rejects.toMatchObject({ code: 'INVALID_STATE', message: 'unhandled alert dialog: before the resize' });
    expect(fake.calls('browsingContext.setViewport')).toHaveLength(sized);

    await unanswered('before the list');
    await expect(surface.listScreens(operation())).rejects.toMatchObject({ code: 'INVALID_STATE', message: 'unhandled alert dialog: before the list' });

    // The cookie calls and a new tab, each once: the step after the one it failed goes on.
    for (const [message, run, method] of [
      ['before the cookies', () => browser.cookies(), 'storage.getCookies'],
      ['before setting cookies', () => browser.setCookies([{ name: 'a', value: 'b', url: 'http://app/' }]), 'storage.setCookie'],
      ['before clearing cookies', () => browser.clearCookies(), 'storage.deleteCookies'],
      ['before the new tab', () => browser.newTab(), 'browsingContext.create'],
    ] as const) {
      await unanswered(message);
      const sent = fake.calls(method).length;
      await expect(run()).rejects.toMatchObject({ code: 'INVALID_STATE', message: `unhandled alert dialog: ${message}` });
      expect(fake.calls(method)).toHaveLength(sent);
    }
  });

  it('fails every call of a handle whose browser went away, and says so on its events', async () => {
    const fake = fakeBrowser();
    const heard: Heard = { events: [], errors: [] };
    const surface = await started(fake, {}, listening(heard));
    (fake.browser.connection as unknown as { shutDown(reason: string): void }).shutDown('the browser crashed');
    expect(heard.events).toContainEqual({ type: 'system', level: 'error', text: 'the browser went away: the browser crashed' });
    await expect(surface.openTab(operation())).rejects.toMatchObject({ code: 'INVALID_STATE', message: /the browser crashed/ });
  });

  it('isolates routes per handle across two open handles and flushes in-flight route handlers', async () => {
    const fake = fakeBrowser();
    fake.answers.set('network.addIntercept', () => ({ result: { intercept: 'i1' } }));
    fake.answers.set('network.addDataCollector', () => ({ result: { collector: 'c1' } }));
    const worker = await startedWorker(fake);
    const heardFirst: Heard = { events: [], errors: [] };
    const heardSecond: Heard = { events: [], errors: [] };
    const first = await worker.openSurface(listening(heardFirst));
    const second = await worker.openSurface(listening(heardSecond));
    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const firstBrowser = createBrowser(first, steps, (url) => new URL(url, 'http://app/').href).members;

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await firstBrowser.route('**/fail', async () => {
      await gate;
      throw new Error('route exploded');
    });

    // A blocked request in the second handle (which has no routes) is continued by the worker instead of hanging.
    fake.emit('network.beforeRequestSent', {
      context: 'tab4',
      isBlocked: true,
      intercepts: ['i1'],
      navigation: null,
      redirectCount: 0,
      timestamp: 0,
      request: { request: 'r-other', url: 'http://app/fail', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: null, destination: '', initiatorType: null, timings: {} },
    });
    await vi.waitFor(() => expect(fake.calls('network.continueRequest').map((each) => each.params['request'])).toEqual(['r-other']));

    // A blocked request in the first handle runs its route handler; `flush` waits for it and reports its failure.
    fake.emit('network.beforeRequestSent', {
      context: 'tab2',
      isBlocked: true,
      intercepts: ['i1'],
      navigation: null,
      redirectCount: 0,
      timestamp: 0,
      request: { request: 'r-own', url: 'http://app/fail', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: null, destination: '', initiatorType: null, timings: {} },
    });
    await new Promise((resolve) => setImmediate(resolve));
    const flushing = first.flush(operation());
    release();
    await flushing;
    expect(heardFirst.errors).toMatchObject([{ message: 'route exploded' }]);
    expect(heardSecond.errors).toEqual([]);
    await first.dispose(cleanup);
    await second.dispose(cleanup);
  });
});

describe('BidiSurface tabs', () => {
  it('keeps the shown tab when the one being shown closes', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    await surface.openTab(operation());
    const activated = deferred<Answer>();
    fake.answers.set('browsingContext.activate', () => activated.promise);
    const switching = surface.showTab(surface.openTabs()[0]!, operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.activate')).toHaveLength(1));
    fake.emit('browsingContext.contextDestroyed', topLevel('tab2', 'uc1'));
    activated.resolve({ error: 'no such frame' });
    await expect(switching).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(surface.shownTab()!.context).toBe('tab3');
  });
});

describe('BidiSurface budgets', () => {
  /** Long enough that the first command goes out before the budget ends on a loaded machine; the stalled answer is what ends it. */
  const BUDGET_MS = 400;
  const cookie = (name: string) => ({ name, value: 'v', domain: 'localhost', path: '/' });

  it('sends no more cookies once the step timed out, and says one may have reached the browser', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const stalled = deferred<Answer>();
    fake.answers.set('storage.setCookie', () => stalled.promise);
    await expect(surface.setCookies([cookie('a'), cookie('b'), cookie('c')], operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('storage.setCookie');
    stalled.resolve({ result: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls('storage.setCookie')).toHaveLength(1);
  });

  it('deletes no more cookies once the step timed out', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const stalled = deferred<Answer>();
    fake.answers.set('storage.deleteCookies', () => stalled.promise);
    await expect(surface.clearCookies([cookie('a'), cookie('b')], operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('storage.deleteCookies');
    stalled.resolve({ result: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls('storage.deleteCookies')).toHaveLength(1);
  });

  it('reads the call timing out as OPERATION_TIMEOUT before input went out, and as ACTION_MAY_HAVE_COMMITTED after', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const stalled = deferred<Answer>();
    fake.answers.set('storage.setCookie', () => stalled.promise);
    const timeout = new AbortController();
    const reason = { name: 'EngineError', code: 'OPERATION_TIMEOUT', message: 'the operation exceeded its 5000ms budget' };
    const setting = surface.setCookies([cookie('a')], { signal: timeout.signal, timeoutMs: 5_000, origin: 'test' });
    await vi.waitFor(() => expect(fake.calls('storage.setCookie')).toHaveLength(1));
    timeout.abort(reason);
    await expect(setting).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    const aborted = new AbortController();
    aborted.abort(reason);
    await expect(surface.cookies({ signal: aborted.signal, timeoutMs: 5_000, origin: 'test' })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    const cancelled = new AbortController();
    cancelled.abort(new Error('the test ended'));
    await expect(surface.cookies({ signal: cancelled.signal, timeoutMs: 5_000, origin: 'test' })).rejects.toMatchObject({ code: 'CANCELLED' });
    stalled.resolve({ result: {} });
  });

  it('shows and keeps no tab a restart opened after its step timed out', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const shown = surface.shownTab()!.context;
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    await expect(surface.restart(operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('browsingContext.create');
    created.resolve({ result: { context: 'late' } });
    await vi.waitFor(() => expect(fake.calls('browsingContext.close').map((each) => each.params['context'])).toContain('late'));
    expect(surface.shownTab()!.context).toBe(shown);
    expect(surface.openTabs().map((tab) => tab.context)).toEqual([shown]);
  });

  it('sizes no more tabs once the step timed out', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    await surface.openTab(operation());
    const before = fake.calls('browsingContext.setViewport').length;
    const stalled = deferred<Answer>();
    fake.answers.set('browsingContext.setViewport', () => stalled.promise);
    await expect(surface.resize({ width: 800, height: 600 }, operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('browsingContext.setViewport');
    stalled.resolve({ result: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls('browsingContext.setViewport')).toHaveLength(before + 1);
  });
});

describe('BidiSurface history', () => {
  it('waits until the tab shows another entry, not for the document it leaves', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    // The page answers `complete` throughout; only the sandbox's mark tells the entry moved, on the third read.
    const states = ['here', 'here', 'complete'];
    fake.answers.set('script.callFunction', (params) => {
      const target = params['target'];
      const sandbox = typeof target === 'object' && target !== null && 'sandbox' in target ? target.sandbox : undefined;
      const declaration = String(params['functionDeclaration']);
      if (sandbox === undefined) return { result: { type: 'success', result: { type: 'string', value: JSON.stringify('complete') }, realm: 'r' } };
      if (declaration.includes('popstate')) return { result: { type: 'success', result: { type: 'undefined' }, realm: 'r' } };
      return { result: { type: 'success', result: { type: 'string', value: states.shift() ?? 'complete' }, realm: 'r' } };
    });
    await surface.traverse(surface.shownTab()!, -1, operation());
    expect(states).toEqual([]);
    expect(fake.calls('browsingContext.traverseHistory')).toHaveLength(1);
  });

  it('says there is no page to go back to', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    fake.answers.set('browsingContext.traverseHistory', () => ({ error: 'no such history entry' }));
    await expect(surface.back(operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/no page to go back to/) });
  });
});

describe('bidi().doctor', () => {
  const doctorOptions = (headed: boolean) => ({ app: { declared: {} }, projectRoot: process.cwd(), headed, signal, onEvent: () => undefined });

  it('fails an executablePath that names no executable file', async () => {
    const [check] = await bidi({ executablePath: '/nowhere/chrome' }).doctor!(doctorOptions(false));
    expect(check).toMatchObject({ id: 'browser', status: 'fail' });
    const [found] = await bidi({ executablePath: process.execPath }).doctor!(doctorOptions(false));
    expect(found).toMatchObject({ id: 'browser', status: 'pass' });
  });

  it.runIf(['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64'].includes(`${process.platform}-${process.arch}`))('describes the build the run takes: the headless shell, or full Chrome when headed', async () => {
    vi.stubEnv('E2E_BIDI_BROWSERS_PATH', path.join(tmpdir(), `e2e-bidi-doctor-${process.pid}`));
    const engine = bidi();
    const [headless] = await engine.doctor!(doctorOptions(false));
    expect(headless?.message).toContain('headless shell');
    const [headed] = await engine.doctor!(doctorOptions(true));
    expect(headed?.message).not.toContain('headless shell');
  });
});

describe('BidiSurface network and teardown edge cases', () => {
  it('starts network detach even when disposal signal is already aborted', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const surface = await worker.openSurface(listening());
    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    fake.answers.set('network.addIntercept', () => ({ result: { intercept: 'i1' } }));
    const { members } = createBrowser(surface, steps, (url) => url);
    await members.route('**/*', (route) => route.continue());
    expect(fake.calls('network.addIntercept')).toHaveLength(1);

    const aborted = new AbortController();
    aborted.abort();
    await surface.dispose({ signal: aborted.signal, timeoutMs: 0 });
    await vi.waitFor(() => expect(fake.calls('network.removeIntercept')).toHaveLength(1));
    expect(fake.calls('network.setCacheBehavior').at(-1)?.params['cacheBehavior']).toBe('default');
  });

  it('recognizes a stale intercept from a closing handle before replaying buffered requests for another handle', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const handleA = await worker.openSurface(listening());
    const handleB = await worker.openSurface(listening());
    const handleC = await worker.openSurface(listening());
    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const membersA = createBrowser(handleA, steps, (url) => url).members;
    const membersC = createBrowser(handleC, steps, (url) => url).members;

    let nextIntercept = 0;
    const pendingA = deferred<Answer>();
    fake.answers.set('network.addIntercept', () => {
      nextIntercept += 1;
      if (nextIntercept === 1) return { result: { intercept: 'Y' } };
      return pendingA.promise;
    });

    // C installs active intercept Y; A starts adding intercept X.
    await membersC.route('**/*', (route) => route.continue());
    const addingA = membersA.route('**/*', (route) => route.continue());
    await vi.waitFor(() => expect(fake.calls('network.addIntercept')).toHaveLength(2));

    // Non-routing handle B sends a request blocked by both pending X and active Y.
    const tabB = handleB.shownTab()!.context;
    fake.emit('network.beforeRequestSent', {
      context: tabB,
      isBlocked: true,
      intercepts: ['X', 'Y'],
      navigation: null,
      redirectCount: 0,
      timestamp: 0,
      request: { request: 'req-b', url: 'http://app.test/data', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: null, destination: '', initiatorType: null, timings: {} },
    });

    // A closes before addIntercept resolves; once X resolves, B's buffered request must be continued.
    await handleA.dispose(cleanup);
    pendingA.resolve({ result: { intercept: 'X' } });
    await addingA.catch(() => undefined);
    await vi.waitFor(() => expect(fake.calls('network.continueRequest').map((each) => each.params['request'])).toContain('req-b'));
  });

  it('keeps route handler errors containing NS_BINDING_ABORTED on the rejection path during gotoNetworkIdle', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const { members } = createBrowser(surface, steps, (url) => url);
    const tab = surface.shownTab()!.context;
    fake.answers.set('network.addIntercept', () => ({ result: { intercept: 'i1' } }));
    await members.route('**/*', async () => {
      throw new Error('route boom: NS_BINDING_ABORTED');
    });
    const navDeferred = deferred<Answer>();
    fake.answers.set('network.failRequest', () => {
      navDeferred.resolve({ error: 'unknown error', message: 'NS_BINDING_ABORTED' });
      return { result: {} };
    });
    fake.answers.set('browsingContext.navigate', () => {
      fake.emit('network.beforeRequestSent', {
        context: tab,
        isBlocked: true,
        intercepts: ['i1'],
        navigation: 'nav1',
        redirectCount: 0,
        timestamp: 0,
        request: { request: 'doc-1', url: 'http://app.test/', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: null, destination: 'document', initiatorType: null, timings: {} },
      });
      return navDeferred.promise;
    });
    await expect(gotoNetworkIdle(surface, 'http://app.test/', operation(2_000), 'context.goto')).rejects.toThrow('route boom: NS_BINDING_ABORTED');
  });

  it('waits on the navigated tab when a client redirect interrupts goto and another tab becomes shown', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const tabA = surface.shownTab()!;
    const tabB = await surface.openTab(operation());
    await surface.showTab(tabA, operation());

    fake.answers.set('browsingContext.navigate', async () => {
      // Another step activates tabB while tabA's navigation is superseded by a client redirect that loads nav2.
      await surface.showTab(tabB, operation());
      fake.emit('browsingContext.navigationStarted', { context: tabA.context, navigation: 'nav1', timestamp: 0, url: 'http://app.test/' });
      fake.emit('browsingContext.navigationStarted', { context: tabA.context, navigation: 'nav2', timestamp: 0, url: 'http://app.test/final' });
      fake.emit('browsingContext.load', { context: tabA.context, navigation: 'nav2', timestamp: 0, url: 'http://app.test/final' });
      fake.emit('network.beforeRequestSent', {
        context: tabA.context,
        isBlocked: false,
        navigation: null,
        redirectCount: 0,
        timestamp: 0,
        request: { request: 'req-a', url: 'http://app.test/pending-on-a', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: null, destination: '', initiatorType: null, timings: {} },
      });
      return { error: 'unknown error', message: 'NS_BINDING_ABORTED' };
    });

    await expect(gotoNetworkIdle(surface, 'http://app.test/', operation(300), 'context.goto')).rejects.toThrow('http://app.test/pending-on-a');
  });

  it('fails gotoNetworkIdle when a route aborts the replacement document after a client redirect', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const { members } = createBrowser(surface, steps, (url) => url);
    const tab = surface.shownTab()!.context;
    fake.answers.set('network.addIntercept', () => ({ result: { intercept: 'i1' } }));
    await members.route('**/final', (route) => route.abort());

    fake.answers.set('network.failRequest', () => {
      fake.emit('network.fetchError', {
        context: tab,
        isBlocked: false,
        navigation: 'nav2',
        redirectCount: 0,
        timestamp: 0,
        errorText: 'NS_ERROR_ABORT',
        request: { request: 'doc-2', url: 'http://app.test/final', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: null, destination: 'document', initiatorType: null, timings: {} },
      });
      fake.emit('browsingContext.navigationFailed', { context: tab, navigation: 'nav2', timestamp: 0, url: 'http://app.test/final' });
      return { result: {} };
    });

    fake.answers.set('browsingContext.navigate', () => {
      fake.emit('browsingContext.navigationStarted', { context: tab, navigation: 'nav1', timestamp: 0, url: 'http://app.test/' });
      fake.emit('browsingContext.navigationStarted', { context: tab, navigation: 'nav2', timestamp: 0, url: 'http://app.test/final' });
      // Replacement request is intercepted shortly after the superseded navigate returns.
      queueMicrotask(() => {
        fake.emit('network.beforeRequestSent', {
          context: tab,
          isBlocked: true,
          intercepts: ['i1'],
          navigation: 'nav2',
          redirectCount: 0,
          timestamp: 0,
          request: { request: 'doc-2', url: 'http://app.test/final', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: null, destination: 'document', initiatorType: null, timings: {} },
        });
      });
      return { error: 'unknown error', message: 'NS_BINDING_ABORTED' };
    });

    await expect(gotoNetworkIdle(surface, 'http://app.test/', operation(2_000), 'context.goto')).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('a route aborted the request for http://app.test/final'),
    });
  });

  it.each(['network.fetchError', 'browsingContext.navigationFailed'] as const)(
    'fails gotoNetworkIdle when only %s arrives during the replacement wait',
    async (failureEvent) => {
      const fake = fakeBrowser();
      const surface = await started(fake);
      const tab = surface.shownTab()!.context;
      const entered = deferred<void>();

      fake.answers.set('browsingContext.navigate', () => {
        fake.emit('browsingContext.navigationStarted', { context: tab, navigation: 'nav1', timestamp: 0, url: 'http://app.test/' });
        fake.emit('browsingContext.navigationStarted', { context: tab, navigation: 'nav2', timestamp: 0, url: 'http://app.test/final' });
        entered.resolve();
        return { error: 'unknown error', message: 'NS_BINDING_ABORTED' };
      });

      const pending = gotoNetworkIdle(surface, 'http://app.test/', operation(5_000), 'context.goto');
      await entered.promise;
      for (let i = 0; i < 5; i += 1) await Promise.resolve();

      if (failureEvent === 'network.fetchError') {
        fake.emit('network.fetchError', {
          context: tab,
          isBlocked: false,
          navigation: 'nav2',
          redirectCount: 0,
          timestamp: 0,
          errorText: 'net::ERR_CONNECTION_REFUSED',
          request: { request: 'doc-2', url: 'http://app.test/final', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: null, destination: 'document', initiatorType: null, timings: {} },
        });
      } else {
        fake.emit('browsingContext.navigationFailed', { context: tab, navigation: 'nav2', timestamp: 0, url: 'http://app.test/final' });
      }

      await expect(pending).rejects.toThrow(failureEvent === 'network.fetchError' ? /ERR_CONNECTION_REFUSED/ : /navigation to http:\/\/app\.test\/final failed/);
    },
  );

  it('fails a pending replacement navigation wait immediately when reset drops its tab', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const tab = surface.shownTab()!.context;
    const entered = deferred<void>();

    fake.answers.set('browsingContext.navigate', () => {
      fake.emit('browsingContext.navigationStarted', { context: tab, navigation: 'nav1', timestamp: 0, url: 'http://app.test/' });
      fake.emit('browsingContext.navigationStarted', { context: tab, navigation: 'nav2', timestamp: 0, url: 'http://app.test/final' });
      entered.resolve();
      return { error: 'unknown error', message: 'NS_BINDING_ABORTED' };
    });

    const pending = gotoNetworkIdle(surface, 'http://app.test/', operation(5_000), 'context.goto');
    await entered.promise;
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    await surface.reset(operation());
    await expect(pending).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining('tab closed') });
  });

  it('starts the worker when the browser rejects optional browsingContext.navigationFailed subscription', async () => {
    const fake = fakeBrowser('firefox');
    fake.answers.set('session.subscribe', (params) => {
      const events = params['events'];
      if (Array.isArray(events) && events.includes('browsingContext.navigationFailed')) {
        return { error: 'invalid argument', message: 'unknown event browsingContext.navigationFailed' };
      }
      return { result: {} };
    });
    const worker = await startedWorker(fake, { browser: 'firefox' });
    const surface = await worker.openSurface(listening());
    expect(surface.shownTab()).toBeDefined();
    await surface.dispose(cleanup);
  });

  it('keeps route-abort tracking inside tab.exclusive when a second goto queues on the same tab', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const { members } = createBrowser(surface, steps, (url) => url);
    const tab = surface.shownTab()!.context;
    fake.answers.set('network.addIntercept', () => ({ result: { intercept: 'i1' } }));
    await members.route('**/first', (route) => route.abort());

    const firstNav = deferred<Answer>();
    const failSent = deferred<void>();
    fake.answers.set('network.failRequest', () => {
      failSent.resolve();
      return { result: {} };
    });
    let navCalls = 0;
    fake.answers.set('browsingContext.navigate', () => {
      navCalls += 1;
      if (navCalls === 1) {
        fake.emit('network.beforeRequestSent', {
          context: tab,
          isBlocked: true,
          intercepts: ['i1'],
          navigation: 'nav1',
          redirectCount: 0,
          timestamp: 0,
          request: { request: 'doc-1', url: 'http://app.test/first', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: null, destination: 'document', initiatorType: null, timings: {} },
        });
        return firstNav.promise;
      }
      return { result: {} };
    });

    const goto1 = surface.navigate('http://app.test/first', 'complete', operation(), 'context.goto');
    await failSent.promise;
    // Queue a second goto on the same tab while goto1 is still waiting for the browser's navigate error.
    const goto2 = surface.navigate('http://app.test/second', 'complete', operation(), 'context.goto');
    firstNav.resolve({ error: 'unknown error', message: 'NS_ERROR_ABORT' });

    await expect(goto1).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('a route aborted the request for http://app.test/first') });
    await goto2;
  });

  it('reports CLEANUP_TIMEOUT when a route handler outlives flush() and drops its late error', async () => {
    const fake = fakeBrowser();
    const heard: Heard = { events: [], errors: [] };
    const surface = await started(fake, {}, listening(heard));
    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const { members } = createBrowser(surface, steps, (url) => url);
    const tab = surface.shownTab()!.context;
    fake.answers.set('network.addIntercept', () => ({ result: { intercept: 'i1' } }));
    const handlerStarted = deferred<void>();
    const releaseHandler = deferred<void>();
    await members.route('**/slow', async () => {
      handlerStarted.resolve();
      await releaseHandler.promise;
      throw new Error('late assertion failure');
    });

    fake.emit('network.beforeRequestSent', {
      context: tab,
      isBlocked: true,
      intercepts: ['i1'],
      navigation: null,
      redirectCount: 0,
      timestamp: 0,
      request: { request: 'r-slow', url: 'http://app.test/slow', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: null, destination: '', initiatorType: null, timings: {} },
    });
    await handlerStarted.promise;

    await surface.flush(operation(30));
    expect(heard.errors).toEqual([expect.objectContaining({ code: 'CLEANUP_TIMEOUT' })]);

    // A late rejection from the abandoned handler must not report a second error.
    releaseHandler.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await surface.flush(operation(30));
    expect(heard.errors).toHaveLength(1);
  });

  it('rejects goto({ waitUntil: "networkidle" }) when the top-level tab closes, while dropping destroyed child frame requests silently', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const tab = surface.shownTab()!;
    fake.answers.set('browsingContext.navigate', () => {
      // Keep a top-level request in flight when `navigate` finishes so `waitForIdle` is actively waiting.
      fake.emit('network.beforeRequestSent', {
        context: tab.context,
        isBlocked: false,
        navigation: null,
        redirectCount: 0,
        timestamp: 0,
        request: { request: 'slow-top', url: 'http://app.test/slow', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: null, destination: '', initiatorType: null, timings: {} },
      });
      return { result: { navigation: 'nav1', url: 'http://app.test/' } };
    });

    const pending = gotoNetworkIdle(surface, 'http://app.test/', operation(5_000), 'context.goto');
    await vi.waitFor(() => expect(fake.calls('browsingContext.navigate')).toHaveLength(1));
    await Promise.resolve();
    fake.emit('browsingContext.contextDestroyed', topLevel(tab.context, 'uc1'));
    await expect(pending).rejects.toMatchObject({ code: 'INVALID_STATE' });

    // A destroyed child frame drops its outstanding request without failing the top-level tab's idle wait.
    const fake2 = fakeBrowser();
    const surface2 = await started(fake2);
    const tab2 = surface2.shownTab()!;
    fake2.emit('browsingContext.contextCreated', { context: 'child1', parent: tab2.context, url: 'http://app.test/frame', userContext: 'uc1', children: null, clientWindow: 'w', originalOpener: null });
    fake2.answers.set('browsingContext.navigate', () => {
      fake2.emit('network.beforeRequestSent', {
        context: 'child1',
        isBlocked: false,
        navigation: null,
        redirectCount: 0,
        timestamp: 0,
        request: { request: 'child-req', url: 'http://app.test/child', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: null, destination: '', initiatorType: null, timings: {} },
      });
      return { result: { navigation: 'nav2', url: 'http://app.test/' } };
    });

    const childIdle = gotoNetworkIdle(surface2, 'http://app.test/', operation(5_000), 'context.goto');
    await vi.waitFor(() => expect(fake2.calls('browsingContext.navigate')).toHaveLength(1));
    await Promise.resolve();
    fake2.emit('browsingContext.contextDestroyed', { context: 'child1', parent: tab2.context, url: 'http://app.test/frame', userContext: 'uc1', children: null, clientWindow: 'w', originalOpener: null });
    await expect(childIdle).resolves.toBeUndefined();
  });

  it('scopes both network.addDataCollector attempts to the handle userContext', async () => {
    const fake = fakeBrowser();
    let attempts = 0;
    fake.answers.set('network.addDataCollector', () => {
      attempts += 1;
      return attempts === 1 ? { error: 'unsupported operation', message: 'no request collector' } : { result: { collector: 'c1' } };
    });
    const surface = await started(fake);
    await surface.network.ensureCollector();
    const calls = fake.calls('network.addDataCollector');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.params).toMatchObject({ dataTypes: ['request', 'response'], userContexts: ['uc1'] });
    expect(calls[1]!.params).toMatchObject({ dataTypes: ['response'], userContexts: ['uc1'] });
  });

  it('buffers early blocked requests in BidiWorker while network.addIntercept is pending and routes them once resolved', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const originalShared = worker.isSharedIntercept.bind(worker);
    worker.isSharedIntercept = (id) => id === 'credentials' || originalShared(id);
    const surface = await worker.openSurface(listening());
    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const { members } = createBrowser(surface, steps, (url) => url);
    const tab = surface.shownTab()!.context;

    const addIntercept = deferred<Answer>();
    fake.answers.set('network.addIntercept', () => addIntercept.promise);
    const routed: string[] = [];
    const adding = members.route('**/*', async (route) => {
      routed.push(route.request.url);
      await route.fulfill({ status: 200, body: 'routed' });
    });
    await vi.waitFor(() => expect(fake.calls('network.addIntercept')).toHaveLength(1));

    fake.emit('network.beforeRequestSent', {
      context: tab,
      isBlocked: true,
      intercepts: ['i1', 'credentials'],
      navigation: null,
      redirectCount: 0,
      timestamp: 0,
      request: { request: 'r1', url: 'http://app.test/poll', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: null, destination: '', initiatorType: null, timings: {} },
    });
    fake.emit('network.beforeRequestSent', {
      context: tab,
      isBlocked: true,
      intercepts: ['another'],
      navigation: null,
      redirectCount: 0,
      timestamp: 0,
      request: { request: 'r2', url: 'http://app.test/other', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: null, destination: '', initiatorType: null, timings: {} },
    });
    await Promise.resolve();
    expect(routed).toEqual([]);

    addIntercept.resolve({ result: { intercept: 'i1' } });
    await adding;
    await vi.waitFor(() => expect(fake.calls('network.provideResponse')).toHaveLength(1));
    expect(routed).toEqual(['http://app.test/poll']);
    expect(fake.calls('network.provideResponse').map((call) => call.params['request'])).toEqual(['r1']);
    expect(fake.calls('network.continueRequest')).toEqual([]);
  });

  it('continues foreign-tab requests without leaking configured headers and defers to non-shared intercepts in BidiWorker', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const workerInternals = worker as unknown as {
      isSharedIntercept: (id: string) => boolean;
      configuredHeadersFor: (url: string) => Readonly<Record<string, string>> | undefined;
    };
    workerInternals.isSharedIntercept = (id) => id === 'credentials';
    workerInternals.configuredHeadersFor = () => ({ 'x-preview-token': 'abc' });
    const surface = await worker.openSurface(listening());
    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const { members } = createBrowser(surface, steps, (url) => url);
    fake.answers.set('network.addIntercept', () => ({ result: { intercept: 'i1' } }));
    await members.route('**/*', (route) => route.abort());

    // Foreign tab blocked by route + shared intercept: continued with no added headers.
    fake.emit('network.beforeRequestSent', {
      context: 'users-tab',
      isBlocked: true,
      intercepts: ['i1', 'credentials'],
      navigation: null,
      redirectCount: 0,
      timestamp: 0,
      request: { request: 'r-foreign', url: 'http://app.test/', method: 'GET', headers: [{ name: 'Accept', value: { type: 'string', value: '*/*' } }], cookies: [], headersSize: 0, bodySize: null, destination: '', initiatorType: null, timings: {} },
    });
    // Foreign tab blocked by route + another non-shared intercept (e.g. seed tab): left for that intercept.
    fake.emit('network.beforeRequestSent', {
      context: 'seed',
      isBlocked: true,
      intercepts: ['i1', 'seed', 'credentials'],
      navigation: null,
      redirectCount: 0,
      timestamp: 0,
      request: { request: 'r-seed', url: 'http://app.test/', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: null, destination: '', initiatorType: null, timings: {} },
    });
    await vi.waitFor(() => expect(fake.calls('network.continueRequest')).toHaveLength(1));
    expect(fake.calls('network.continueRequest').map((call) => call.params)).toEqual([{ request: 'r-foreign' }]);
    expect(fake.calls('network.failRequest')).toEqual([]);
  });
});
