/**
 * What a `bidi()` target adds to a test's `context` and to each `screen`,
 * as types only: what the package's public entries declare, apart from the
 * engine's own modules. The members on `context` are a subset of
 * `@e2e-dev/web`'s, with the same names and signatures, so a test written
 * for one reads the same on the other.
 */

import type { App, WindowScreen } from '@e2e-dev/core';
import type { EngineExtension, Expectable, JsonValue, Locator, Screen, TextMatch, TestWindowContext } from '@e2e-dev/core/engine';
import type { DialogHandler } from './dialogs.ts';
import type { BrowserName } from './install/index.ts';

/** `app` on a bidi target. A `bidi()` target always declares `app.url`, so `baseUrl` is always set. */
export interface BidiApp extends App {
  /** The target's `app.url` with the run's port and no trailing slash: `${app.baseUrl}/api/users`. */
  readonly baseUrl: string;
}

/** What a session on a `bidi()` target holds, typed for it. */
export interface BidiFixtures {
  readonly app: BidiApp;
  readonly context: BidiContext;
  readonly screen: BidiScreen;
}

/** What a bidi target adds to each screen: `url`, `goto`, and `evaluate` as `context` has them, and selector queries. */
export interface BidiScreenMembers extends Pick<BidiBrowserMembers, 'url' | 'goto' | 'evaluate'> {
  /** Creates a CSS or XPath locator on this screen. */
  locator(selector: string): Locator;
  /** Creates a screen query scope inside one iframe of this screen. */
  frameLocator(selector: string): FrameScreen;
}

/**
 * One tab of the context as a screen: the test's `screen` is the first, and
 * `context.screens()`, `waitForScreen`, and `newScreen` give the others.
 * `url`, `goto`, and `evaluate` are `context`'s, on this tab
 * whichever one is active.
 */
export interface BidiScreen extends WindowScreen, BidiScreenMembers {}

/** What a bidi target adds to `context`: its navigation, cookies, dialogs, keyboard, and mouse, and `expect(context)`'s matchers. */
export type BidiContextMembers = BidiBrowserMembers;

/** What `context.metadata` reads on a bidi target. */
export interface BidiMetadata {
  /** The browser the engine launched: the `bidi({ browser })` value. */
  readonly browser: BrowserName;
  /** The version the running browser reports. */
  readonly version: string;
}

/** What a bidi handle's `extend` returns, as the `bidi()` engine's type carries it. */
export type BidiExtension = EngineExtension<
  BidiContextMembers,
  BidiMetadata,
  BidiScreenMembers,
  'opens',
  BidiApp
>;

/**
 * `context` on a bidi target: the context's tabs, each a screen of its
 * own, and what the browser does, flat on it: `context.goto()`,
 * `context.cookies()`, `expect(context).toHaveURL()`.
 */
export interface BidiContext extends TestWindowContext<BidiScreen, 'web', BidiMetadata>, BidiContextMembers {
  readonly metadata: BidiMetadata;
  /** Opens a blank tab of the context, sharing its cookies and storage. It does not become the active one, and `screen` stays the first. */
  newScreen(): Promise<BidiScreen>;
}

/** A cookie's fields, apart from where it applies. */
export interface CookieFields {
  /** Cookie name. */
  name: string;
  /** Cookie value. */
  value: string;
  /** Unix timestamp in whole seconds. */
  expires?: number;
  /** HttpOnly flag. */
  httpOnly?: boolean;
  /** Secure flag. */
  secure?: boolean;
  /** SameSite attribute. */
  sameSite?: 'Strict' | 'Lax' | 'None';
}

/** `url`, or `domain` with an optional `path`, never both. */
export type Cookie = CookieFields &
  (
    | { url: string; domain?: never; path?: never }
    | { url?: never; domain: string; path?: string }
  );

/** Cookie filters are combined; strings match exactly, RegExp matches the field. */
export interface CookieFilter {
  name?: string | RegExp;
  domain?: string | RegExp;
  path?: string | RegExp;
}

/** The `expect(context)` matchers. */
export interface BidiBrowserExpectation {
  /** Inverts the matcher. */
  readonly not: BidiBrowserExpectation;
  /** Waits for the current URL to match; `ignoreCase` compares a string case-insensitively and adds the `i` flag to a RegExp, `false` removes it. */
  toHaveURL(expected: string | RegExp, options?: { ignoreCase?: boolean; timeout?: number }): Promise<void>;
  /** Waits for the current title to match. */
  toHaveTitle(expected: TextMatch, options?: { timeout?: number }): Promise<void>;
  /** Waits for the target's `class` attribute to match: a string is the whole normalized class list, a RegExp is tested against it. */
  toHaveClass(target: Locator, expected: TextMatch, options?: { timeout?: number }): Promise<void>;
}

/**
 * The screen scope `screen.frameLocator` returns. Every `Screen` query
 * answers from inside the frame, and `locator` and `frameLocator` follow it
 * in.
 */
export interface FrameScreen extends Screen {
  /** Creates a CSS or XPath locator inside this frame. */
  locator(selector: string): Locator;
  /** Creates a screen query scope inside an iframe nested in this frame. */
  frameLocator(selector: string): FrameScreen;
}

/**
 * What a bidi target adds to `context`, flat: what the browser context
 * does over WebDriver BiDi. Navigation, reads, `evaluate`, the keyboard and
 * mouse, and `expect(context)` act on the active tab, while `screen` stays
 * on the first one; cookies and dialog handlers cover every tab of the
 * context. Tabs are screens: `context.screens()`,
 * `context.waitForScreen()`, and `context.newScreen()`. Selector queries
 * are each screen's: `screen.locator` and `screen.frameLocator`. The
 * browser's name and version are in `context.metadata`.
 */
export interface BidiBrowserMembers extends Expectable<BidiBrowserExpectation> {
  /** Navigates to an allowed URL; resolves once the page loaded, or once its DOM is parsed with `waitUntil: 'domcontentloaded'`. */
  goto(url: string, options?: { waitUntil?: 'load' | 'domcontentloaded'; timeout?: number }): Promise<void>;
  /** Reloads the current document. */
  reload(options?: { timeout?: number }): Promise<void>;
  /** Navigates browser history back once. */
  back(options?: { timeout?: number }): Promise<void>;
  /** Navigates browser history forward once. */
  forward(options?: { timeout?: number }): Promise<void>;
  /** Returns the current URL. */
  url(): Promise<string>;
  /** Returns the current title. */
  title(): Promise<string>;
  /** Waits for the current URL to match: a string is a URL glob, resolved against the base URL. */
  waitForURL(url: string | RegExp, options?: { timeout?: number }): Promise<void>;
  /** Evaluates trusted test code in the page: a function, or a string expression whose value is returned, called first if it is a function. */
  evaluate<T extends JsonValue>(fn: string | (() => T | Promise<T>)): Promise<T>;
  /** Evaluates trusted test code with one required JSON-safe argument. */
  evaluate<T extends JsonValue, Arg extends JsonValue>(fn: string | ((arg: Arg) => T | Promise<T>), arg: Arg): Promise<T>;
  /**
   * Returns every cookie of the context, or only those a request to `urls`
   * (one URL or several) would carry. A relative URL resolves against the
   * base URL.
   */
  cookies(urls?: string | readonly string[]): Promise<Cookie[]>;
  /** Sets cookies after URL validation. */
  setCookies(cookies: readonly Cookie[]): Promise<void>;
  /** Removes matching cookies only; without filters removes every cookie, preserving other storage. */
  clearCookies(options?: CookieFilter): Promise<void>;
  /** Sets the viewport size of every tab of the context. */
  setViewport(size: { width: number; height: number }): Promise<void>;
  /** Registers a context-scoped dialog handler and returns an unsubscribe function. */
  onDialog(handler: DialogHandler): Promise<() => Promise<void>>;
  /** Viewport-level keyboard, for whatever has focus. */
  readonly keyboard: {
    /** Sends one key, with its modifiers: `'Escape'`, `'ControlOrMeta+A'`, `'Shift+Tab'`. */
    press(key: string): Promise<void>;
    /** Holds one key until up. */
    down(key: string): Promise<void>;
    /** Releases a held key. */
    up(key: string): Promise<void>;
    /** Types plain text. Never a secret: fill one with `locator.fill`. */
    type(text: string): Promise<void>;
  };
  /** Pointer input from test code, in viewport CSS pixels. */
  readonly mouse: {
    /** Moves the pointer. */
    move(x: number, y: number): Promise<void>;
    /** Scrolls the pointer wheel. */
    wheel(deltaX: number, deltaY: number): Promise<void>;
    /** Presses the primary pointer button. */
    down(): Promise<void>;
    /** Releases the primary pointer button. */
    up(): Promise<void>;
  };
}
