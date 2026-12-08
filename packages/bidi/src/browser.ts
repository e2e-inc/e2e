/**
 * The `browser` fixture: what a test asks of the browser rather than of a
 * control on the page. The harness records each call as a `browser.<method>`
 * step bounded by the action timeout, or by the test timeout for a
 * navigation.
 */

import {
  ConfigurationError,
  Deadline,
  describePattern,
  EngineError,
  isSecret,
  matchesText,
  pollCondition,
  rejectUnknownOptions,
  stepTimeout,
  TestError,
  toTextPattern,
  urlMatches,
  validateJsonValue,
  withTimeout,
  type EngineFixtureContext,
  type Expectable,
  type FixtureOperation,
  type FixtureOperations,
  type JsonValue,
  type Locator,
  type LocatorExpression,
  type OperationContext,
} from '@e2e-dev/core/engine';
import { clockInstallLabel, clockTicks, clockTicksLabel, clockTime, clockTimeLabel, type ClockCall } from './clock.ts';
import { cookieMatchesUrl, cookieUrlsLabel, resolveCookieUrl, resolveCookieUrls, validateCookies } from './cookies.ts';
import type { DialogHandler } from './dialogs.ts';
import { collectDownloads, downloadName, type DownloadSink } from './downloads.ts';
import { decodeEvaluation, evaluationDeclaration, localValue, pageFunctionSource } from './evaluation.ts';
import type { BidiBrowser, BidiBrowserExpectation, BidiBrowserTab, Cookie, CookieFilter, FrameScreen } from './fixtures.ts';
import { hasKey, parseChord, unknownKey } from './input.ts';
import { initScriptLabel, testInitScriptSource } from './init-scripts.ts';
import { MEDIA_KEYS, mediaLabel, mediaProblem } from './media.ts';
import { unsupported } from './errors.ts';
import { gotoNetworkIdle, networkMembers } from './network-fixture.ts';
import { isSize } from './options.ts';
import type { BidiSurface, BrowserCookie } from './surface.ts';
import type { Tab } from './tab.ts';
import { urlPattern, describeExpectedUrl } from './url-glob.ts';
import { createWebMcp } from './webmcp.ts';

/** One read of a matcher poll: whether the condition holds (undefined: nothing to read yet), and what was seen. */
interface Sample {
  readonly matches: boolean | undefined;
  readonly observed: string;
}

/** What names one poll: the call its timeout belongs to, and the heading of its failure. */
interface PollCall {
  readonly api: string;
  readonly name: string;
  readonly negated: boolean;
}

/** Builds the `browser` fixture for one attempt over the worker's surface. */
export function createBrowserFixture(surface: BidiSurface, context: EngineFixtureContext): BidiBrowser {
  /** One handle per tab, so the same tab is the same object for the attempt. */
  const handles = new WeakMap<Tab, BidiBrowserTab>();
  const tabAction: FixtureOperation = { kind: 'resource' };
  /** Runs one fixture call after the dialog check every step makes first: a dialog nothing answered fails this call, as it fails an action. */
  const guarded = async <T>(call: () => Promise<T>): Promise<T> => {
    surface.failOnDialog();
    return await call();
  };
  /** Runs one checked clock call as the step's operation. */
  const runClock = (call: ClockCall): Promise<void> => guarded(() => surface.clock.call(call, context.operation()));
  const handle = (tab: Tab): BidiBrowserTab => {
    const known = handles.get(tab);
    if (known !== undefined) return known;
    const made = context.fixture<BidiBrowserTab>(
      'tab',
      {
        url: () => guarded(() => surface.currentUrl(tab, context.operation())),
        title: () => guarded(() => surface.titleOf(tab, context.operation())),
        isActive: () => !tab.closed && surface.openTabs().includes(tab) && shown() === tab,
        isClosed: () => tab.closed,
        activate: () => guarded(() => surface.showTab(tab, context.operation())),
        close: () => guarded(() => surface.closeOne(tab, context.operation())),
      },
      { url: tabAction, title: tabAction, activate: tabAction, close: tabAction },
    );
    handles.set(tab, made);
    return made;
  };
  const shown = (): Tab | undefined => {
    try {
      return surface.shownTab();
    } catch {
      return undefined;
    }
  };

  /** Where one `waitForDownload` takes its downloads from, the tab active when it starts, and saves and attaches the files. */
  const downloadSink = (): DownloadSink => {
    const tab = surface.shownTab();
    return {
      tracker: surface.downloads,
      inShownTab: (browsingContext) => tab.holds(browsingContext),
      artifactPath: (folder, label) => surface.artifactPath(folder, (counter) => downloadName(counter, label)),
      attach: (relative) => context.attachArtifact('download', relative),
      remote: surface.remote?.downloads(),
      attachedBrowser: surface.remote !== undefined,
    };
  };

  /** Relative URLs and URL matching need the configured base; resolving the empty reference yields it, or lets the harness raise `APP_URL_REQUIRED`. */
  const baseHref = (): string => context.app.resolveUrl('');

  /** A navigation's budget: the call's own timeout, else the test timeout, since a document load is not an action. */
  const navigationOperation = (api: string, options: { readonly timeout?: number } | undefined): OperationContext =>
    context.operation(stepTimeout(options?.timeout, api) ?? context.timeouts.test);

  const currentUrl = (deadline?: Deadline): Promise<string> => surface.currentUrl(surface.shownTab(), context.operation(deadline?.remaining()));
  const currentTitle = (deadline?: Deadline): Promise<string> => surface.titleOf(surface.shownTab(), context.operation(deadline?.remaining()));

  /** Polls `read` until it matches, or fails with the last read once the assertion timeout (or `timeout`) is over. */
  const poll = async (call: PollCall, label: string, read: (deadline: Deadline) => Promise<Sample>, timeout: number | undefined): Promise<void> => {
    const deadline = new Deadline(context.operation(stepTimeout(timeout, call.api) ?? context.timeouts.assertion).timeoutMs);
    let last: Sample | undefined;
    await pollCondition({
      deadline,
      signal: context.signal,
      negated: call.negated,
      evaluate: async () => {
        // A dialog nothing answered fails this step, as it fails any other.
        surface.failOnDialog();
        try {
          last = await read(deadline);
        } catch (cause) {
          // A read under a navigation finds no document: the next one reads the page that replaced it.
          if (!(cause instanceof EngineError && cause.retryable)) throw cause;
          last = { matches: undefined, observed: last?.observed ?? 'nothing: the page was loading' };
        }
        surface.failOnDialog();
        return last.matches;
      },
      onTimeout: (cause) =>
        new TestError('ASSERTION_FAILED', `${call.name} failed\nexpected: ${call.negated ? 'not ' : ''}${label}\nobserved: ${last?.observed ?? 'nothing'}`, cause === undefined ? undefined : { cause }),
    });
  };

  const expectation = (negated: boolean): BidiBrowserExpectation => {
    const call = (api: string): PollCall => ({ api, name: `expect.${negated ? 'not.' : ''}${api}`, negated });
    const validate = (api: string, options: object | undefined, keys: readonly string[] = ['timeout']): void => rejectUnknownOptions(`expect.${negated ? 'not.' : ''}${api}`, options, keys);
    return {
      get not() {
        return expectation(!negated);
      },
      toHaveURL(expected, options) {
        validate('toHaveURL', options, ['ignoreCase', 'timeout']);
        const ignoreCase = options?.ignoreCase;
        if (ignoreCase !== undefined && typeof ignoreCase !== 'boolean') throw new TestError('INVALID_ARGUMENT', `expect.${negated ? 'not.' : ''}toHaveURL option ignoreCase must be a boolean`);
        const target = baseHref();
        return poll(
          call('toHaveURL'),
          `URL ${describeExpectedUrl(expected, target)}${ignoreCase === true ? ' (ignoring case)' : ''}`,
          async (deadline) => {
            const url = await currentUrl(deadline);
            return { matches: urlMatches(url, expected, target, ignoreCase), observed: `URL ${url}` };
          },
          options?.timeout,
        );
      },
      toHaveTitle(expected, options) {
        validate('toHaveTitle', options);
        const pattern = toTextPattern(expected, { exact: true });
        return poll(
          call('toHaveTitle'),
          `title ${describePattern(pattern)}`,
          async (deadline) => {
            const title = await currentTitle(deadline);
            return { matches: matchesText(title, pattern), observed: `title ${JSON.stringify(title)}` };
          },
          options?.timeout,
        );
      },
      toHaveClass(target, expected, options) {
        validate('toHaveClass', options);
        const pattern = toTextPattern(expected, { exact: true });
        return poll(
          call('toHaveClass'),
          `class ${describePattern(pattern)}`,
          async (deadline) => {
            let value: string | null | undefined;
            try {
              // A locator read takes the action timeout; the poll's deadline is the tighter bound.
              value = await withTimeout(readClass(target), deadline.remaining(), () => new EngineError('OPERATION_TIMEOUT', 'class read timed out', { retryable: false }));
            } catch (cause) {
              if ((cause as { readonly code?: unknown }).code === 'LOCATOR_NOT_FOUND') return { matches: undefined, observed: 'no node' };
              throw cause;
            }
            if (value === undefined) return { matches: undefined, observed: 'no node' };
            // An absent attribute is no class list at all, which '' does not match.
            if (value === null) return { matches: false, observed: 'no class attribute' };
            return { matches: matchesText(value.trim().split(/\s+/).join(' '), pattern), observed: `class ${JSON.stringify(value)}` };
          },
          options?.timeout,
        );
      },
    };
  };

  const plainText = (value: unknown, method: string): string => {
    if (isSecret(value)) throw new ConfigurationError('POLICY_DENIED', `browser.keyboard.${method} cannot take a secret: fill it into a field with locator.fill`);
    if (typeof value !== 'string') throw new TestError('INVALID_ARGUMENT', `browser.keyboard.${method} takes a string`);
    return value;
  };
  const keyName = (value: unknown, method: string): string => {
    const name = plainText(value, method);
    if (!hasKey(name)) throw unsupported(unknownKey(name));
    return name;
  };
  // As on web, `browser.keyboard` presses only keys of a US keyboard; a node's `press` takes any character.
  const usChord = (chord: string): string => {
    if (parseChord(chord) === undefined) throw unsupported(unknownKey(chord));
    return chord;
  };
  const numbers = (call: string, ...values: readonly unknown[]): void => {
    if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) throw new TestError('INVALID_ARGUMENT', `browser.mouse.${call} takes two numbers`);
  };

  const network = networkMembers(
    { network: surface.network, shownTab: () => surface.shownTab(), browserName: () => surface.identity().name, projectRoot: () => surface.projectDir(), failOnDialog: () => surface.failOnDialog() },
    context,
  );

  const browser: Omit<BidiBrowser, keyof Expectable<BidiBrowserExpectation>> = {
    ...network.members,
    get name() {
      return surface.identity().name as BidiBrowser['name'];
    },
    get version() {
      return surface.identity().version;
    },
    async goto(url, options) {
      rejectUnknownOptions('browser.goto', options, ['waitUntil', 'timeout']);
      const waitUntil = options?.waitUntil ?? 'load';
      if (waitUntil !== 'load' && waitUntil !== 'domcontentloaded' && waitUntil !== 'networkidle') {
        throw new TestError('INVALID_ARGUMENT', `browser.goto({ waitUntil }) takes 'load', 'domcontentloaded', or 'networkidle', not ${JSON.stringify(waitUntil)}`);
      }
      const resolved = context.app.resolveUrl(url);
      const tab = surface.shownTab();
      if (waitUntil === 'networkidle') return await gotoNetworkIdle(surface, surface.network, tab, resolved, navigationOperation('browser.goto', options));
      await surface.network.navigating(tab, () => surface.navigate(tab, resolved, waitUntil === 'load' ? 'complete' : 'interactive', navigationOperation('browser.goto', options)));
    },
    async reload(options) {
      rejectUnknownOptions('browser.reload', options, ['timeout']);
      const tab = surface.shownTab();
      await surface.network.navigating(tab, () => surface.reload(tab, navigationOperation('browser.reload', options)));
    },
    async back(options) {
      rejectUnknownOptions('browser.back', options, ['timeout']);
      await surface.traverse(surface.shownTab(), -1, navigationOperation('browser.back', options));
    },
    async forward(options) {
      rejectUnknownOptions('browser.forward', options, ['timeout']);
      await surface.traverse(surface.shownTab(), 1, navigationOperation('browser.forward', options));
    },
    url: () => currentUrl(),
    title: () => currentTitle(),
    waitForURL(url, options) {
      rejectUnknownOptions('browser.waitForURL', options, ['timeout']);
      const { matches, label } = urlPattern(toTextPattern(url), baseHref);
      return poll({ api: 'browser.waitForURL', name: 'browser.waitForURL', negated: false }, `URL ${label}`, async (deadline) => {
        const current = await currentUrl(deadline);
        return { matches: matches(current), observed: `URL ${current}` };
      }, options?.timeout);
    },
    locator: (selector, options) => {
      const valid = requireSelector('browser.locator', selector);
      rejectUnknownOptions('browser.locator', options, ['within'], 'INVALID_LOCATOR');
      const within = options?.within;
      if (within === undefined) return context.locator({ kind: 'selector', selector: valid });
      return context.locator({ kind: 'selector', selector: valid, scope: context.expressionOf('browser.locator({ within })', within) });
    },
    frameLocator: (selector) => frameScreen(context, [requireSelector('browser.frameLocator', selector)]),
    async evaluate<T extends JsonValue>(fn: string | ((arg?: never) => T | Promise<T>), arg?: JsonValue): Promise<T> {
      if (typeof fn !== 'string' && typeof fn !== 'function') throw new TestError('INVALID_ARGUMENT', 'browser.evaluate takes a function or a string expression');
      if (holdsSecret(arg)) throw new ConfigurationError('POLICY_DENIED', 'browser.evaluate cannot take a secret as its argument: fill it into a field with locator.fill');
      const source = typeof fn === 'string' ? fn : pageFunctionSource(fn);
      validateJsonValue(arg, 'evaluate argument');
      const declaration = evaluationDeclaration(source, arg !== undefined);
      const report = await surface.evaluate(surface.shownTab(), declaration, localValue(arg), context.operation());
      return decodeEvaluation(report) as T;
    },
    async addInitScript(script: unknown, ...rest: unknown[]) {
      const source = await testInitScriptSource(script, rest.length === 0 ? undefined : { arg: rest[0] }, (file) => surface.setup.projectPath(file));
      await guarded(() => surface.setup.addInitScript(source, context.operation()));
    },
    async cookies(urls) {
      const targets = resolveCookieUrls(urls, context.app.resolveUrl);
      const all = await guarded(() => surface.cookies(context.operation()));
      const kept = targets === undefined ? all : all.filter((cookie) => targets.some((url) => cookieMatchesUrl({ domain: cookie.domain, path: cookie.path ?? '/', secure: cookie.secure === true }, url)));
      return kept.map(
        (cookie): Cookie => ({
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          path: cookie.path ?? '/',
          ...(cookie.expires === undefined || cookie.expires < 0 ? {} : { expires: Math.floor(cookie.expires) }),
          httpOnly: cookie.httpOnly === true,
          secure: cookie.secure === true,
          ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite }),
        }),
      );
    },
    async setCookies(cookies) {
      validateCookies(cookies);
      const scheme = new URL(baseHref()).protocol === 'https:' ? 'https' : 'http';
      // The harness's URL rule decides which cookie targets are admitted; a domain cookie is checked as the origin it would be sent to.
      const stored = cookies.map((cookie): BrowserCookie => {
        const target = resolveCookieUrl(cookie.url === undefined ? `${scheme}://${cookie.domain.replace(/^\./, '')}` : cookie.url, context.app.resolveUrl);
        const where = cookie.url === undefined ? { domain: cookie.domain, path: cookie.path ?? '/' } : urlCookieScope(target);
        return {
          name: cookie.name,
          value: cookie.value,
          ...where,
          ...(cookie.expires === undefined || cookie.expires === -1 ? {} : { expires: cookie.expires }),
          ...(cookie.httpOnly === undefined ? {} : { httpOnly: cookie.httpOnly }),
          ...(cookie.secure === undefined ? {} : { secure: cookie.secure }),
          ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite }),
        };
      });
      await guarded(() => surface.setCookies(stored, context.operation()));
    },
    async clearCookies(options) {
      rejectUnknownOptions('browser.clearCookies', options, ['name', 'domain', 'path']);
      for (const field of ['name', 'domain', 'path'] as const) {
        const value = options?.[field];
        if (value !== undefined && typeof value !== 'string' && !(value instanceof RegExp)) throw new TestError('INVALID_ARGUMENT', `browser.clearCookies ${field} must be a string or RegExp`);
      }
      if (options === undefined || (options.name === undefined && options.domain === undefined && options.path === undefined)) {
        await guarded(() => surface.clearCookies(undefined, context.operation()));
        return;
      }
      const all = await guarded(() => surface.cookies(context.operation()));
      await guarded(() => surface.clearCookies(all.filter((cookie) => cookieFilterMatches(options, cookie)), context.operation()));
    },
    async setViewport(size) {
      if (!isSize(size)) throw new TestError('INVALID_ARGUMENT', 'browser.setViewport takes { width, height }, whole CSS pixels above 0');
      await guarded(() => surface.resize({ width: size.width, height: size.height }, context.operation()));
      context.attachViewport({ width: size.width, height: size.height, scale: 1 });
    },
    async emulateMedia(media) {
      if (typeof media !== 'object' || media === null) throw new TestError('INVALID_ARGUMENT', 'browser.emulateMedia takes { colorScheme?, reducedMotion? }');
      rejectUnknownOptions('browser.emulateMedia', media, MEDIA_KEYS);
      for (const key of MEDIA_KEYS) {
        const problem = mediaProblem((name) => `browser.emulateMedia({ ${name} })`, key, media[key]);
        if (problem !== undefined) throw new TestError('INVALID_ARGUMENT', problem);
      }
      // Read once, so a test that changes its object later changes nothing here.
      const { colorScheme, reducedMotion } = media;
      const requested = { ...(colorScheme === undefined ? {} : { colorScheme }), ...(reducedMotion === undefined ? {} : { reducedMotion }) };
      await guarded(() => surface.setup.emulateMedia(requested, context.operation()));
    },
    clock: {
      async install(options) {
        rejectUnknownOptions('browser.clock.install', options, ['time']);
        const time = options?.time;
        await runClock({ method: 'install', ms: time === undefined ? Date.now() : clockTime('browser.clock.install', time) });
      },
      fastForward: async (ticks) => runClock({ method: 'fastForward', ms: clockTicks('browser.clock.fastForward', ticks) }),
      runFor: async (ticks) => runClock({ method: 'runFor', ms: clockTicks('browser.clock.runFor', ticks) }),
      pauseAt: async (time) => runClock({ method: 'pauseAt', ms: clockTime('browser.clock.pauseAt', time) }),
      resume: () => runClock({ method: 'resume' }),
      setFixedTime: async (time) => runClock({ method: 'setFixedTime', ms: clockTime('browser.clock.setFixedTime', time) }),
      setSystemTime: async (time) => runClock({ method: 'setSystemTime', ms: clockTime('browser.clock.setSystemTime', time) }),
    },
    // Async so the harness records the registration as a `browser.onDialog` step.
    async onDialog(handler: DialogHandler) {
      if (handler !== 'accept' && handler !== 'dismiss' && typeof handler !== 'function') {
        throw new TestError('INVALID_ARGUMENT', "browser.onDialog() takes 'accept', 'dismiss', or a function that answers the dialog");
      }
      const off = surface.onDialog(handler);
      return () => {
        off();
        return Promise.resolve();
      };
    },
    tabs: () => surface.openTabs().map(handle),
    async waitForPopup(trigger, options) {
      rejectUnknownOptions('browser.waitForPopup', options, ['timeout']);
      if (typeof trigger !== 'function') throw new TestError('INVALID_ARGUMENT', 'browser.waitForPopup() takes the function that opens the tab');
      return handle(await surface.waitForPopup(trigger, context.operation(stepTimeout(options?.timeout, 'browser.waitForPopup'))));
    },
    newTab: async () => handle(await guarded(() => surface.openTab(context.operation()))),
    webmcp: createWebMcp(surface, context),
    async waitForDownload(trigger, options) {
      rejectUnknownOptions('browser.waitForDownload', options, ['timeout']);
      const [file] = await guarded(() => collectDownloads(downloadSink(), trigger, 1, context.operation(stepTimeout(options?.timeout, 'browser.waitForDownload')), 'browser.waitForDownload'));
      return file!;
    },
    async waitForDownloads(trigger, options) {
      rejectUnknownOptions('browser.waitForDownloads', options, ['count', 'timeout']);
      const count = options?.count;
      if (!Number.isSafeInteger(count) || count < 1) throw new TestError('INVALID_ARGUMENT', 'waitForDownloads: count must be a positive safe integer');
      return await guarded(() => collectDownloads(downloadSink(), trigger, count, context.operation(stepTimeout(options.timeout, 'browser.waitForDownloads')), 'browser.waitForDownloads'));
    },
    keyboard: {
      press: (key) => surface.pressKey(usChord(plainText(key, 'press')), context.operation()),
      async down(key) {
        const name = keyName(key, 'down');
        await surface.input('keyboard.down', (tab, budget) => budget.send(() => tab.keyboard.down(name)), context.operation());
      },
      async up(key) {
        const name = keyName(key, 'up');
        await surface.input('keyboard.up', (tab, budget) => budget.send(() => tab.keyboard.up(name)), context.operation());
      },
      async type(text) {
        const typed = plainText(text, 'type');
        await surface.input('keyboard.type', (tab, budget) => budget.send(() => tab.keyboard.type(typed)), context.operation());
      },
    },
    mouse: {
      async move(x, y) {
        numbers('move(x, y)', x, y);
        await surface.input('mouse.move', (tab, budget) => budget.send(() => tab.mouse.move(x, y)), context.operation());
      },
      async wheel(deltaX, deltaY) {
        numbers('wheel(deltaX, deltaY)', deltaX, deltaY);
        await surface.input('mouse.wheel', (tab, budget) => budget.send(() => tab.mouse.wheel(deltaX, deltaY)), context.operation());
      },
      down: () => surface.input('mouse.down', (tab, budget) => budget.send(() => tab.mouse.down()), context.operation()),
      up: () => surface.input('mouse.up', (tab, budget) => budget.send(() => tab.mouse.up()), context.operation()),
    },
  };

  const action: FixtureOperation = { kind: 'resource' };
  const navigationCall = { kind: 'resource', timeout: false } as const;
  const matchers: FixtureOperations<BidiBrowserExpectation> = {
    toHaveURL: { kind: 'assertion', timeout: false, label: (expected) => String(expected) },
    toHaveTitle: { kind: 'assertion', timeout: false, label: (expected) => String(expected) },
    toHaveClass: { kind: 'assertion', timeout: false, label: (_target, expected) => String(expected) },
    get not() {
      return matchers;
    },
  };
  return context.fixture('browser', context.expectable(browser, () => context.fixture('expect', expectation(false), matchers)), {
    ...network.operations,
    goto: { ...navigationCall, label: (url) => String(url) },
    reload: navigationCall,
    back: navigationCall,
    forward: navigationCall,
    url: action,
    title: action,
    waitForURL: { ...navigationCall, verifies: true, label: (url) => String(url) },
    evaluate: action,
    addInitScript: { ...action, label: (script) => initScriptLabel(script) },
    cookies: { ...action, label: cookieUrlsLabel },
    setCookies: action,
    clearCookies: action,
    setViewport: action,
    emulateMedia: { ...action, label: (media) => mediaLabel(media) },
    clock: {
      install: { ...action, label: clockInstallLabel },
      fastForward: { ...action, label: clockTicksLabel },
      runFor: { ...action, label: clockTicksLabel },
      pauseAt: { ...action, label: clockTimeLabel },
      resume: action,
      setFixedTime: { ...action, label: clockTimeLabel },
      setSystemTime: { ...action, label: clockTimeLabel },
    },
    onDialog: action,
    waitForPopup: { ...action, timeout: false },
    newTab: action,
    waitForDownload: { ...action, timeout: false },
    waitForDownloads: { ...action, timeout: false },
    keyboard: {
      down: { ...action, label: (key) => String(key) },
      up: { ...action, label: (key) => String(key) },
      press: { ...action, label: (key) => String(key) },
      type: { ...action, label: (text) => `${typeof text === 'string' ? [...text].length : 0} chars` },
    },
    mouse: { move: action, wheel: action, down: action, up: action },
    webmcp: { tools: action, callTool: { ...action, label: (name) => String(name) } },
  });
}

function requireSelector(method: string, selector: unknown): string {
  if (typeof selector !== 'string' || selector.length === 0) throw new TestError('INVALID_LOCATOR', `${method}() requires a nonempty selector`);
  return selector;
}

/**
 * The scope for the innermost of `frames` (outermost first). Every query and
 * both escape hatches compile through the same `frame` chain, so a `locator`
 * inside it resolves against the innermost document.
 */
function frameScreen(context: EngineFixtureContext, frames: readonly string[]): FrameScreen {
  const scope = (expression: LocatorExpression): LocatorExpression => frames.reduceRight<LocatorExpression>((source, selector) => ({ kind: 'frame', selector, source }), expression);
  return Object.assign(context.screen(scope), {
    // TypeScript allows no second argument, but JavaScript and `run_code` can pass one: refuse it rather than drop a `within`.
    locator: (selector: string, options?: unknown) => {
      if (options !== undefined) {
        throw new TestError('INVALID_LOCATOR', 'locator() on a frameLocator takes no options; to run a selector inside a locator in the frame, use browser.locator(selector, { within })');
      }
      return context.locator(scope({ kind: 'selector', selector: requireSelector('locator', selector) }));
    },
    frameLocator: (selector: string) => frameScreen(context, [...frames, requireSelector('frameLocator', selector)]),
  });
}

/**
 * The class attribute of one match, undefined while nothing matches. A read
 * waits for its match until the action timeout, so the poll samples absence
 * first: a node that never arrives stays an assertion failure.
 */
async function readClass(target: Locator): Promise<string | null | undefined> {
  if ((await target.count()) === 0) return undefined;
  return target.getAttribute('class');
}

/** Where a cookie set for a URL applies: the URL's host, and its path up to the last slash. */
function urlCookieScope(url: string): { readonly domain: string; readonly path: string } {
  const parsed = new URL(url);
  const slash = parsed.pathname.lastIndexOf('/');
  return { domain: parsed.hostname, path: slash <= 0 ? '/' : parsed.pathname.slice(0, slash) };
}

/** Whether a cookie matches every field of a `clearCookies` filter: a string exactly, a RegExp by test. */
function cookieFilterMatches(filter: CookieFilter, cookie: BrowserCookie): boolean {
  const field = (wanted: string | RegExp | undefined, value: string): boolean => wanted === undefined || (typeof wanted === 'string' ? wanted === value : new RegExp(wanted.source, wanted.flags.replace(/[gy]/g, '')).test(value));
  return field(filter.name, cookie.name) && field(filter.domain, cookie.domain) && field(filter.path, cookie.path ?? '/');
}

/** Whether a value is a secret handle or holds one in an array or a plain object, at any depth. */
function holdsSecret(value: unknown, seen = new Set<unknown>()): boolean {
  if (isSecret(value)) return true;
  if (typeof value !== 'object' || value === null || seen.has(value)) return false;
  seen.add(value);
  return (Array.isArray(value) ? value : Object.values(value)).some((item) => holdsSecret(item, seen));
}
