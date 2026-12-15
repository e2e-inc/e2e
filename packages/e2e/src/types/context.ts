import type { ContextBase, ContextOptions, WindowScreen, WindowScreens } from '@e2e-dev/core';

/**
 * The runner's context fixture. Each test has its own context and can
 * create siblings on the same target, optionally from saved sessions.
 */
export interface TestContext<Platform extends string = string, Metadata = object, Profile extends object = never> extends ContextBase<Platform, Metadata> {
  /** `default` for the test's own context. */
  readonly name: string;
  /** The name of the config target the context runs on. */
  readonly target: string;
  /**
   * Makes another context of the test on the same target: a second user,
   * with cookies, storage, and app data of its own, and its own `app`,
   * `screen`, and `agent`. It gets the target's app as configured, and does
   * not run the target's `app.command`. It is closed with the test, or
   * earlier through its `close()`. Rejects with `UNSUPPORTED_CAPABILITY` on
   * an engine that cannot host a second one, and outside a test.
   */
  create(options?: TestContextOptions<Profile>): Promise<this>;
  /** Closes a context `create()` made, and cancels the calls still running on it. Idempotent. The test's own context closes with the test, and throws here. */
  close(): Promise<void>;
  /** `close()` on a context `create()` made; nothing on the test's own context, which closes with the test. */
  [Symbol.asyncDispose](): Promise<void>;
}

/** What `context.create()` takes. */
export interface TestContextOptions<Profile extends object = object> extends ContextOptions<Profile> {
  /**
   * A session a setup test saved, which the context starts from. The test
   * lists it in its `sessions` option, so that setup runs first. Use either
   * `session` or `storage` to restore a context.
   */
  session?: string;
}

/** The context of an engine with more than one screen: the web, Electron, and the desktop. `S` is the engine's screen. */
export interface TestWindowContext<S extends WindowScreen = WindowScreen, Platform extends string = string, Metadata = object> extends TestContext<Platform, Metadata>, WindowScreens<S> {
  readonly screen: S;
}
