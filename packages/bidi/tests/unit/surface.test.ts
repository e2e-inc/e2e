import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { launchBrowser } from '../../src/launch/launch.ts';
import { resolveOptions } from '../../src/options.ts';
import { toRoutePattern } from '../../src/route-pattern.ts';
import { RouteTable, storedRoute } from '../../src/routes.ts';
import { BidiSurface } from '../../src/surface.ts';
import { attempt, cleanup, deferred, fakeBrowser, initInfo, operation, signal, started, type Answer } from './support/fake-browser.ts';

vi.mock('../../src/launch/launch.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/launch/launch.ts')>()), launchBrowser: vi.fn() }));
vi.mock('../../src/ffmpeg.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/ffmpeg.ts')>()), ensureFfmpeg: vi.fn(() => Promise.resolve('/fake/ffmpeg')) }));
vi.mock('../../src/video.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/video.ts')>()),
  Recorder: class {
    start(): void {}
    stop(): Promise<never[]> {
      return Promise.resolve([]);
    }
  },
}));

afterEach(() => {
  vi.mocked(launchBrowser).mockReset();
});

describe('BidiSurface attempts', () => {
  it('leaves the next attempt alone when a clear outlived its budget', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const removal = deferred<Answer>();
    fake.answers.set('browser.removeUserContext', () => removal.promise);
    await expect(surface.reset(operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    fake.answers.delete('browser.removeUserContext');
    await surface.endAttempt(cleanup);
    await surface.startAttempt(attempt);
    const shown = surface.shownTab().context;
    removal.resolve({ result: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The clear's continuation opened nothing: the next attempt's context and tab stand.
    expect(fake.calls('browser.createUserContext')).toHaveLength(2);
    expect(surface.shownTab().context).toBe(shown);
    expect(surface.openTabs().map((tab) => tab.context)).toEqual([shown]);
  });

  it('removes the user context a clear created after the next attempt took over', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const created = deferred<Answer>();
    fake.answers.set('browser.createUserContext', () => created.promise);
    await expect(surface.reset(operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    fake.answers.delete('browser.createUserContext');
    await surface.endAttempt(cleanup);
    await surface.startAttempt(attempt);
    const shown = surface.shownTab().context;
    created.resolve({ result: { userContext: 'late' } });
    await vi.waitFor(() => expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toContain('late'));
    // The clear's context got no preload, no tab, and did not replace the running attempt's.
    expect(fake.calls('script.addPreloadScript').map((each) => each.params['userContexts'])).not.toContainEqual(['late']);
    expect(fake.calls('browsingContext.create').map((each) => each.params['userContext'])).not.toContain('late');
    expect(surface.shownTab().context).toBe(shown);
  });

  it('forgets the tabs it opened once they closed or the attempt ended', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const own = (surface as unknown as { ownContexts: Set<string> }).ownContexts;
    await surface.openTab(operation());
    fake.emit('browsingContext.contextDestroyed', { context: 'tab3', parent: null, url: 'about:blank', userContext: 'uc1', children: null, clientWindow: 'w', originalOpener: null });
    expect([...own]).toEqual(['tab2']);
    await surface.endAttempt(cleanup);
    expect(own.size).toBe(0);
  });

  it('asks again at the next teardown for a user context the browser did not remove', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    fake.answers.set('browser.removeUserContext', () => ({ error: 'unknown error' }));
    await surface.endAttempt(cleanup);
    fake.answers.delete('browser.removeUserContext');
    await surface.startAttempt(attempt);
    await surface.endAttempt(cleanup);
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1', 'uc1', 'uc3']);
    await surface.startAttempt(attempt);
    await surface.endAttempt(cleanup);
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
    fake.emit('browsingContext.contextCreated', { context: 'popup', parent: null, url: 'about:blank', userContext: 'uc1', children: null, clientWindow: 'w', originalOpener: null });
    fake.emit('browsingContext.contextDestroyed', { context: 'popup', parent: null, url: 'about:blank', userContext: 'uc1', children: null, clientWindow: 'w', originalOpener: null });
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
    await vi.waitFor(() => expect(surface.shownTab().context).toBe('tab2'));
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
    await vi.waitFor(() => expect(surface.shownTab().context).toBe('first'));
  });
});

describe('BidiSurface navigation and downloads', () => {
  it('does not take a download of another URL for the navigation that finished', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    fake.answers.set('browsingContext.navigate', () => {
      // The departing page's own download, which starts as the navigation runs.
      fake.emit('browsingContext.downloadWillBegin', { context: 'tab2', navigation: null, timestamp: 0, url: 'http://localhost/export.csv', download: 'd1', suggestedFilename: 'export.csv', userContext: 'uc1' });
      return { result: { navigation: null, url: 'http://localhost/next' } };
    });
    await expect(surface.open('http://localhost/next', operation())).resolves.toBeUndefined();
  });

  it('still says a navigation that turned into a download of its URL is starting one', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    fake.answers.set('browsingContext.navigate', () => {
      fake.emit('browsingContext.downloadWillBegin', { context: 'tab2', navigation: null, timestamp: 0, url: 'http://localhost/report.pdf', download: 'd1', suggestedFilename: 'report.pdf', userContext: 'uc1' });
      return { result: { navigation: null, url: 'http://localhost/report.pdf' } };
    });
    await expect(surface.open('http://localhost/report.pdf', operation())).rejects.toThrow(/Download is starting/);
  });
});

describe('BidiSurface tabs', () => {
  /** Ends the attempt right after `newTab` made its last check, before its caller resumes. */
  function endAfterNewTab(surface: BidiSurface): Promise<void>[] {
    const endings: Promise<void>[] = [];
    const inner = surface as unknown as { newTab: (generation?: number) => Promise<unknown> };
    const original = inner.newTab.bind(surface);
    inner.newTab = async (generation) => {
      const tab = await original(generation);
      endings.push(surface.endAttempt(cleanup));
      return tab;
    };
    return endings;
  }

  it('shows no tab an attempt that ended while the tab opened would have owned', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const endings = endAfterNewTab(surface);
    await expect(surface.openTab(operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await Promise.all(endings);
    expect(() => surface.shownTab()).toThrow(/no app page is open/);
  });

  it('shows no tab a restart opened for an attempt that ended meanwhile', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const endings = endAfterNewTab(surface);
    await expect(surface.restart(operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await Promise.all(endings);
    expect(() => surface.shownTab()).toThrow(/no app page is open/);
  });

  it('starts no video for an attempt that ended while the window was measured', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake, { viewport: null });
    const measured = deferred<Answer>();
    fake.answers.set('script.evaluate', () => measured.promise);
    const starting = surface.startVideo(operation());
    await vi.waitFor(() => expect(fake.calls('script.evaluate')).toHaveLength(1));
    await surface.endAttempt(cleanup);
    measured.resolve({ result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'number', value: 800 }, { type: 'number', value: 600 }] } } });
    await expect(starting).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect((surface as unknown as { recorder: unknown }).recorder).toBeUndefined();
  });

  it('launches one browser again for an attempt that starts while the previous attempt is still relaunching it', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    await surface.endAttempt(cleanup);
    (fake.browser as { running: boolean }).running = false;
    const relaunched = fakeBrowser();
    const launch = deferred<typeof relaunched.browser>();
    vi.mocked(launchBrowser).mockReset().mockReturnValue(launch.promise);
    const aborted = new AbortController();
    const first = surface.startAttempt({ ...attempt, signal: aborted.signal });
    await vi.waitFor(() => expect(launchBrowser).toHaveBeenCalledTimes(1));
    aborted.abort();
    await surface.endAttempt(cleanup);
    const second = surface.startAttempt(attempt);
    await new Promise((resolve) => setTimeout(resolve, 10));
    launch.resolve(relaunched.browser);
    await expect(first).rejects.toThrow();
    await second;
    expect(launchBrowser).toHaveBeenCalledTimes(1);
  });

  it('numbers a missing tab from 1 in its message, as the web engine does', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    await expect(surface.switchTab(1, operation())).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'there is no tab 2: 1 tab is open' });
    await surface.openTab(operation());
    await expect(surface.closeTab(2, operation())).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'there is no tab 3: 2 tabs are open' });
  });

  it('keeps the shown tab when the one being shown closes', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    await surface.openTab(operation());
    const activated = deferred<Answer>();
    fake.answers.set('browsingContext.activate', () => activated.promise);
    const switching = surface.switchTab(0, operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.activate')).toHaveLength(1));
    fake.emit('browsingContext.contextDestroyed', { context: 'tab2', parent: null, url: 'about:blank', userContext: 'uc1', children: null, clientWindow: 'w', originalOpener: null });
    activated.resolve({ error: 'no such frame' });
    await expect(switching).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(surface.shownTab().context).toBe('tab3');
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

  it('shows and keeps no tab a restart opened after its step timed out', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const shown = surface.shownTab().context;
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    await expect(surface.restart(operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('browsingContext.create');
    created.resolve({ result: { context: 'late' } });
    await vi.waitFor(() => expect(fake.calls('browsingContext.close').map((each) => each.params['context'])).toContain('late'));
    expect(surface.shownTab().context).toBe(shown);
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

describe('BidiSurface app.open', () => {
  it('fails with the error of a route handler that threw on the document request, and the next step passes', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    fake.answers.set('network.addIntercept', () => ({ result: { intercept: 'intercept' } }));
    const table = new RouteTable(surface.network);
    const handler = () => Promise.reject(new Error('the handler failed'));
    await table.add(
      storedRoute(toRoutePattern('browser.route', '**/*'), () => true, handler, {
        network: surface.network,
        browserName: () => 'chromium',
        projectRoot: () => process.cwd(),
        resolveUrl: (url) => url,
        actionTimeout: () => 1_000,
      }),
    );
    const tab = surface.shownTab().context;
    fake.answers.set('browsingContext.navigate', async () => {
      const request = { request: 'r1', url: 'http://localhost/', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: null, destination: 'document', initiatorType: null, timings: {} };
      fake.emit('network.beforeRequestSent', { context: tab, isBlocked: true, intercepts: ['intercept'], navigation: 'n1', redirectCount: 0, timestamp: 0, request });
      await vi.waitFor(() => expect(fake.calls('network.failRequest')).toHaveLength(1));
      return { error: 'unknown error' };
    });
    await expect(surface.open('http://localhost/', operation())).rejects.toThrow('the handler failed');
    fake.answers.delete('browsingContext.navigate');
    await expect(surface.open('http://localhost/', operation())).resolves.toBeUndefined();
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
    await surface.traverse(surface.shownTab(), -1, operation());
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

describe('BidiSurface.doctor', () => {
  it('fails an executablePath that names no executable file', async () => {
    const missing = new BidiSurface(resolveOptions({ executablePath: '/nowhere/chrome' }));
    const [check] = await missing.doctor({ targetName: 'web', projectRoot: process.cwd(), app: {}, env: {}, headed: false, signal, log: () => undefined });
    expect(check).toMatchObject({ id: 'browser', status: 'fail' });
    const present = new BidiSurface(resolveOptions({ executablePath: process.execPath }));
    const [found] = await present.doctor({ targetName: 'web', projectRoot: process.cwd(), app: {}, env: {}, headed: false, signal, log: () => undefined });
    expect(found).toMatchObject({ id: 'browser', status: 'pass' });
  });

  it.runIf(['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64'].includes(`${process.platform}-${process.arch}`))('describes the build the run takes: the headless shell, or full Chrome when headed', async () => {
    const env = { E2E_BIDI_BROWSERS_PATH: path.join(tmpdir(), `e2e-bidi-doctor-${process.pid}`) };
    const surface = new BidiSurface(resolveOptions({}));
    const [headless] = await surface.doctor({ targetName: 'web', projectRoot: process.cwd(), app: {}, env, headed: false, signal, log: () => undefined });
    expect(headless?.message).toContain('headless shell');
    const [headed] = await surface.doctor({ targetName: 'web', projectRoot: process.cwd(), app: {}, env, headed: true, signal, log: () => undefined });
    expect(headed?.message).not.toContain('headless shell');
  });
});

describe('BidiSurface dialogs', () => {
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
    await expect(surface.observe(operation())).rejects.toThrow(/unhandled alert dialog/);
  });

  it('fails a style read and a viewport measure after a dialog nothing answered', async () => {
    const surface = await withUnansweredDialog();
    await expect(surface.readStyle({ id: 'n1', revision: 'r' }, ['color'], operation())).rejects.toThrow(/unhandled alert dialog/);
    const again = await withUnansweredDialog();
    await expect(again.viewportIntersection({ id: 'n1', revision: 'r' }, operation())).rejects.toThrow(/unhandled alert dialog/);
  });
});

describe('BidiSurface trace', () => {
  /** A page whose read answers one document node, and whose user agent is `UA`. */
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
    fake.answers.set('script.callFunction', () => ({ result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(meta) }] } } }));
    fake.answers.set('script.evaluate', () => ({ result: { type: 'success', realm: 'r', result: { type: 'string', value: 'UA/1' } } }));
  }

  /** A started surface whose attempt keeps every screen and environment fact it is handed. */
  async function tracing() {
    const fake = fakeBrowser();
    readablePage(fake);
    vi.mocked(launchBrowser).mockResolvedValue(fake.browser);
    const surface = new BidiSurface(resolveOptions({ executablePath: process.execPath }));
    await surface.init(initInfo);
    const screens: unknown[] = [];
    const facts: Record<string, string>[] = [];
    await surface.startAttempt({ ...attempt, screen: (snapshot) => screens.push(snapshot), environment: (each) => facts.push({ ...each }) });
    return { fake, surface, screens, facts };
  }

  it('hands the trace the screen after open, resize, and a tab switch or close', async () => {
    const { surface, screens } = await tracing();
    await surface.open('http://localhost/', operation());
    expect(screens).toHaveLength(1);
    await surface.resize({ width: 640, height: 480 }, operation());
    expect(screens).toHaveLength(2);
    await surface.openTab(operation());
    await surface.switchTab(0, operation());
    expect(screens).toHaveLength(3);
    await surface.closeTab(1, operation());
    expect(screens).toHaveLength(4);
  });

  it("adds the page's user agent to the environment line after the first navigation", async () => {
    const { surface, facts } = await tracing();
    expect(facts).toEqual([{ browser: 'chromium 1' }]);
    await surface.open('http://localhost/', operation());
    await vi.waitFor(() => expect(facts).toContainEqual({ 'user agent': 'UA/1' }));
    await surface.open('http://localhost/again', operation());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(facts.filter((each) => 'user agent' in each)).toHaveLength(1);
  });
});
