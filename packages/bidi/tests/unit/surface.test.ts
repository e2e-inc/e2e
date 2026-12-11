import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineStepFactory } from '@e2e-dev/core/engine';
import { createBrowser } from '../../src/browser.ts';
import { bidi } from '../../src/engine.ts';
import { launchBrowser } from '../../src/launch/launch.ts';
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

  it('keeps the opener chain of a popup whose opener closed while the engine opened a tab', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const popup = (context: string, opener: string): Record<string, unknown> => ({ context, parent: null, url: 'about:blank', userContext: 'uc1', children: null, clientWindow: 'w', originalOpener: opener });
    fake.emit('browsingContext.contextCreated', popup('first', 'tab2'));
    const tabOf = (context: string) => surface.openTabs().find((tab) => tab.context === context)!;
    await vi.waitFor(() => expect(surface.openTabs().map((tab) => tab.context)).toContain('first'));
    await surface.showTab(tabOf('first'), operation());
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const opening = surface.openTab(operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.create')).toHaveLength(2));
    fake.emit('browsingContext.contextCreated', popup('second', 'first'));
    fake.emit('browsingContext.contextDestroyed', popup('first', 'tab2'));
    created.resolve({ result: { context: 'mine' } });
    await opening;
    await surface.showTab(tabOf('second'), operation());
    fake.emit('browsingContext.contextDestroyed', popup('second', 'first'));
    // The closed opener's own opener, not the tab shown most recently before the popup.
    await vi.waitFor(() => expect(surface.shownTab()!.context).toBe('tab2'));
  });

  it('keeps the opener of a popup opened by another popup while the engine opened a tab', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const popup = (context: string, opener: string): Record<string, unknown> => ({ context, parent: null, url: 'about:blank', userContext: 'uc1', children: null, clientWindow: 'w', originalOpener: opener });
    const tabOf = (context: string) => surface.openTabs().find((tab) => tab.context === context)!;
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const opening = surface.openTab(operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.create')).toHaveLength(2));
    fake.emit('browsingContext.contextCreated', popup('first', 'tab2'));
    fake.emit('browsingContext.contextCreated', popup('second', 'first'));
    created.resolve({ result: { context: 'mine' } });
    await opening;
    await surface.showTab(tabOf('second'), operation());
    fake.emit('browsingContext.contextDestroyed', popup('second', 'first'));
    // The popup that opened it, which was still held when the nested one was created.
    await vi.waitFor(() => expect(surface.shownTab()!.context).toBe('first'));
  });

  it('retains origins loaded by a held popup that navigates and closes before adoption, without adopting engine-owned seed tabs', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const opening = surface.openTab(operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.create')).toHaveLength(2));
    // Popup opens at about:blank while browsingContext.create is pending, starts an uncommitted navigation, then loads an HTTP origin and closes.
    fake.emit('browsingContext.contextCreated', topLevel('popup', 'uc1', 'about:blank'));
    fake.emit('browsingContext.navigationStarted', { context: 'popup', navigation: 'n0', timestamp: 0, url: 'https://uncommitted.example/aborted' });
    fake.emit('browsingContext.navigationStarted', { context: 'popup', navigation: 'n1', timestamp: 0, url: 'https://idp.example/callback' });
    fake.emit('browsingContext.load', { context: 'popup', navigation: 'n1', timestamp: 0, url: 'https://idp.example/callback' });
    fake.emit('browsingContext.contextDestroyed', topLevel('popup', 'uc1', 'https://idp.example/callback'));
    // Also a popup that stays open after an uncommitted navigation and a loaded navigation while held.
    fake.emit('browsingContext.contextCreated', topLevel('stay', 'uc1', 'about:blank'));
    fake.emit('browsingContext.navigationStarted', { context: 'stay', navigation: 'n2a', timestamp: 0, url: 'https://uncommitted-stay.example/aborted' });
    fake.emit('browsingContext.load', { context: 'stay', navigation: 'n2', timestamp: 0, url: 'https://stay.example/page' });
    created.resolve({ result: { context: 'mine' } });
    fake.answers.delete('browsingContext.create');
    await opening;
    expect(surface.openTabs().map((tab) => tab.context)).toEqual(['tab2', 'stay', 'mine']);

    // An ordinary tab starting an uncommitted navigation must not record its origin, while navigationCommitted and domContentLoaded do.
    fake.emit('browsingContext.navigationStarted', { context: 'tab2', navigation: 'n3a', timestamp: 0, url: 'https://aborted-tab.example/never' });
    fake.emit('browsingContext.navigationCommitted', { context: 'tab2', navigation: 'n3c', timestamp: 0, url: 'https://early-redirect.example/streamed' });
    fake.emit('browsingContext.domContentLoaded', { context: 'tab2', navigation: 'n3b', timestamp: 0, url: 'https://committed.example/interactive' });
    fake.answers.set('storage.getCookies', () => ({ result: { cookies: [], partitionKey: {} } }));
    fake.answers.set('script.callFunction', (params) => {
      const ctx = (params['target'] as { context: string }).context;
      const seedUrls = fake.calls('browsingContext.navigate').filter((each) => each.params['context'] === ctx).map((each) => String(each.params['url']));
      const origin = ctx === 'stay' ? 'https://stay.example' : ctx === 'tab2' || ctx === 'mine' ? 'null' : new URL(seedUrls.at(-1)!).origin;
      const payload = origin === 'https://idp.example' ? { origin, localStorage: [{ name: 'k', value: 'v' }], indexedDB: [] } : { origin, localStorage: [], indexedDB: [] };
      return { result: { type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify(payload) } } };
    });
    const saved = await surface.getStorage(operation());
    const navigated = fake.calls('browsingContext.navigate').map((each) => each.params['url']);
    expect(navigated).toEqual(['https://idp.example/', 'https://early-redirect.example/', 'https://committed.example/']);
    expect(JSON.parse(await saved.data.text())).toMatchObject({
      format: 'playwright-storage-state',
      version: 1,
      state: { origins: [{ origin: 'https://idp.example', localStorage: [{ name: 'k', value: 'v' }] }] },
    });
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

  it('opens no seed tab and starts no navigation after getStorage times out', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    // Record an origin that no open tab currently shows.
    fake.emit('browsingContext.load', { context: 'tab2', navigation: 'n1', timestamp: 0, url: 'https://idp.example/login' });
    fake.answers.set('storage.getCookies', () => ({ result: { cookies: [], partitionKey: {} } }));

    // Case 1: current-tab read resolves after getStorage timed out -> no seed tab opened.
    const read = deferred<Answer>();
    fake.answers.set('script.callFunction', () => read.promise);
    const createsBefore = fake.calls('browsingContext.create').length;
    await expect(surface.getStorage(operation(BUDGET_MS))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    read.resolve({ result: { type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify({ origin: 'http://app.example', localStorage: [], indexedDB: [] }) } } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls('browsingContext.create')).toHaveLength(createsBefore);

    // Case 2: seed tab creation was pending at expiry -> no navigation starts and the late tab is closed.
    fake.answers.set('script.callFunction', () => ({
      result: { type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify({ origin: 'http://app.example', localStorage: [], indexedDB: [] }) } },
    }));
    const lateSeed = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => lateSeed.promise);
    const navBefore = fake.calls('browsingContext.navigate').length;
    await expect(surface.getStorage(operation(BUDGET_MS))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    lateSeed.resolve({ result: { context: 'late-seed' } });
    await vi.waitFor(() => expect(fake.calls('browsingContext.close').map((each) => each.params['context'])).toContain('late-seed'));
    expect(fake.calls('browsingContext.navigate')).toHaveLength(navBefore);

    // Case 3: network.addIntercept was pending at expiry -> no navigation starts, intercept/subscription are cleaned up, and the seed tab is closed.
    fake.answers.delete('browsingContext.create');
    fake.answers.set('session.subscribe', () => ({ result: { subscription: 'sub-late' } }));
    const lateIntercept = deferred<Answer>();
    fake.answers.set('network.addIntercept', () => lateIntercept.promise);
    await expect(surface.getStorage(operation(BUDGET_MS))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    lateIntercept.resolve({ result: { intercept: 'int-late' } });
    await vi.waitFor(() => expect(fake.calls('network.removeIntercept').map((each) => each.params['intercept'])).toContain('int-late'));
    await vi.waitFor(() => expect(fake.calls('session.unsubscribe').flatMap((each) => each.params['subscriptions'] as string[])).toContain('sub-late'));
    expect(fake.calls('browsingContext.navigate')).toHaveLength(navBefore);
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

describe('BidiSurface dialogs on reads', () => {
  /** A surface whose tab opened an alert nothing answered. */
  async function withUnansweredDialog(): Promise<BidiSurface> {
    const fake = fakeBrowser();
    const surface = await started(fake);
    fake.emit('browsingContext.userPromptOpened', { context: 'tab2', type: 'alert', message: 'Saved', handler: 'dismiss', userContext: 'uc1' });
    await vi.waitFor(() => expect(fake.calls('browsingContext.handleUserPrompt')).toHaveLength(1));
    return surface;
  }

  it('fails the observation after a dialog nothing answered, as the web engine does', async () => {
    const surface = await withUnansweredDialog();
    await expect(surface.observe({}, operation())).rejects.toThrow(/unhandled alert dialog/);
  });

  it('fails a style read, a viewport measure, and a screenshot after a dialog nothing answered', async () => {
    const style = await withUnansweredDialog();
    await expect(style.readStyle({ id: 'n1', revision: 'r' }, ['color'], operation())).rejects.toThrow(/unhandled alert dialog/);
    const viewport = await withUnansweredDialog();
    await expect(viewport.measureViewportIntersection({ id: 'n1', revision: 'r' }, operation())).rejects.toThrow(/unhandled alert dialog/);
    const shot = await withUnansweredDialog();
    await expect(shot.screenshot({}, operation())).rejects.toThrow(/unhandled alert dialog/);
  });
});

describe('BidiSurface trace and evaluate', () => {
  /** A page whose read answers one document node, and whose user agent is `UA/1`. */
  function readablePage(fake: ReturnType<typeof fakeBrowser>): void {
    const meta = {
      nodes: [{ parent: -1, role: 'document', name: null, labels: null, text: null, value: null, selection: null, inputPurpose: 'none', states: { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: false, secure: false, readonly: null, empty: null }, level: null, attributes: {}, testId: null, rect: { x: 0, y: 0, width: 800, height: 600 }, origin: null }],
      ids: ['1'],
      truncated: false,
      href: 'http://localhost/',
      title: '',
      baseURI: 'http://localhost/',
      viewport: { width: 800, height: 600 },
      selected: {},
      invalid: {},
    };
    fake.answers.set('script.callFunction', (params) => {
      const args = params['arguments'] as { value?: unknown }[] | undefined;
      if (args === undefined) return { result: { type: 'success', realm: 'r', result: { type: 'undefined' } } };
      if (args.length === 1) return { result: { type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify({ ok: true, value: 1 }) } } };
      return { result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(meta) }] } } };
    });
    fake.answers.set('script.evaluate', () => ({ result: { type: 'success', realm: 'r', result: { type: 'string', value: 'UA/1' } } }));
  }

  it('hands the trace the screen after navigate, back, resize, focusScreen, and closeScreen', async () => {
    const fake = fakeBrowser();
    readablePage(fake);
    const heard: Heard = { events: [], errors: [] };
    const surface = await started(fake, {}, listening(heard, { traced: true }));
    const snapshots = () => heard.events.filter((each) => each.type === 'snapshot');
    await surface.navigate('http://localhost/', 'complete', operation(), 'navigation');
    expect(snapshots()).toHaveLength(1);
    await surface.resize({ width: 640, height: 480 }, operation());
    expect(snapshots()).toHaveLength(2);
    const second = await surface.openScreen(operation());
    await surface.focusScreen(second.id, operation());
    expect(snapshots()).toHaveLength(3);
    await surface.closeScreen(second.id, operation());
    expect(snapshots()).toHaveLength(4);
    // `back` traces the screen once history moved.
    const original = fake.answers.get('script.callFunction')!;
    fake.answers.set('script.callFunction', (params) => {
      const target = params['target'];
      const sandbox = typeof target === 'object' && target !== null && 'sandbox' in target ? target.sandbox : undefined;
      if (sandbox !== undefined) {
        const declaration = String(params['functionDeclaration']);
        return declaration.includes('popstate')
          ? { result: { type: 'success', realm: 'r', result: { type: 'undefined' } } }
          : { result: { type: 'success', realm: 'r', result: { type: 'string', value: 'complete' } } };
      }
      const args = params['arguments'] as { value?: unknown }[] | undefined;
      if (args?.[0]?.value === 'readyState') return { result: { type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify('complete') } } };
      return original(params);
    });
    await surface.back(operation());
    expect(snapshots()).toHaveLength(5);
  });

  it('bounds the trace read to the operation remaining budget and stops on cancellation without failing the operation', async () => {
    const fake = fakeBrowser();
    const heard: Heard = { events: [], errors: [] };
    const surface = await started(fake, {}, listening(heard, { traced: true }));
    // Stall every script.callFunction (the trace read) so only the remaining budget / signal ends it.
    fake.answers.set('script.callFunction', () => new Promise<Answer>(() => undefined));
    const startedAt = Date.now();
    await surface.navigate('http://localhost/', 'complete', operation(60), 'navigation');
    expect(Date.now() - startedAt).toBeLessThan(400);

    const controller = new AbortController();
    const nav = surface.navigate('http://localhost/next', 'complete', { signal: controller.signal, timeoutMs: 5_000, origin: 'test' }, 'navigation');
    await vi.waitFor(() => expect(fake.calls('browsingContext.navigate')).toHaveLength(2));
    const cancelledAt = Date.now();
    controller.abort();
    await nav;
    expect(Date.now() - cancelledAt).toBeLessThan(400);
  });

  it("includes the page's user agent in info(), and falls back to the browser alone when unavailable", async () => {
    const fake = fakeBrowser();
    readablePage(fake);
    const surface = await started(fake);
    expect(await surface.info(operation())).toEqual({ browser: 'chromium 1', 'user agent': 'UA/1' });
    fake.answers.set('script.evaluate', () => ({ error: 'unknown error' }));
    expect(await surface.info(operation())).toEqual({ browser: 'chromium 1' });
  });

  it('sends userActivation: true for evaluate, matching the web engine', async () => {
    const fake = fakeBrowser();
    readablePage(fake);
    const surface = await started(fake);
    await surface.evaluate(surface.shownTab()!, '(x) => x', { type: 'number', value: 1 }, operation(), 'context.evaluate');
    expect(fake.calls('script.callFunction').at(-1)?.params).toMatchObject({ userActivation: true });
  });
});
