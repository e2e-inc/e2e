/**
 * `surfaceOf`: the escape hatch to the live browser behind a `bidi()`
 * handle, as `@e2e-dev/web`'s `surfaceOf` hands out its Playwright page, for
 * agent-side code that drives the page with its own WebDriver BiDi calls.
 * Unstable: it exposes the protocol itself, which the engine may drive
 * differently in any release. The harness stays the notary of what it
 * witnesses; a caller here acts out of band, and its commands are not steps.
 */

import type { EngineHandle } from '@e2e-dev/core/engine';
import type { BidiEventName, BidiEventParams, BidiMethod, BidiParams, BidiResult } from './protocol/connection.ts';
import type { BidiSurface } from './surface.ts';

/**
 * The live browser of a `bidi()` handle, bound to the attempt that was
 * running when `surfaceOf` made it. Each accessor throws `INVALID_STATE` once
 * that attempt has ended, even while a later one runs, when it was made
 * outside an attempt, or once the browser is gone.
 */
export interface BidiLiveSurface {
  /** The WebDriver BiDi browsing context id of the active tab. */
  readonly context: () => string;
  /** The user context id the attempt's tabs, cookies, and storage live in. */
  readonly userContext: () => string;
  /** Sends one WebDriver BiDi command over the engine's session and resolves with its result. */
  readonly send: <M extends BidiMethod>(method: M, params: BidiParams<M>) => Promise<BidiResult<M>>;
  /**
   * Calls `handler` for each `event` the session receives, until the
   * returned function is called or the attempt ends. The engine subscribes
   * to the events it follows itself; subscribe to any other with
   * `send('session.subscribe', …)`.
   */
  readonly on: <E extends BidiEventName>(event: E, handler: (params: BidiEventParams<E>) => void) => () => void;
}

const surfaces = new WeakMap<EngineHandle, BidiSurface>();

/** Records the surface behind a handle `bidi()` made. */
export function registerSurface(handle: EngineHandle, surface: BidiSurface): void {
  surfaces.set(handle, surface);
}

/**
 * The live surface of a handle `bidi()` created, bound to the attempt running
 * now, or undefined for any other engine. Unstable.
 */
export function surfaceOf(engine: EngineHandle): BidiLiveSurface | undefined {
  const surface = surfaces.get(engine);
  if (surface === undefined) return undefined;
  const identity = surface.attemptIdentity();
  const bound = (): BidiSurface => {
    surface.requireAttemptIdentity(identity);
    // The ids a gone browser had name nothing: every accessor fails as `send` does.
    surface.attemptConnection();
    return surface;
  };
  return {
    context: () => bound().shownTab().context,
    userContext: () => bound().attemptUserContext(),
    send: (method, params) => bound().attemptConnection().send(method, params),
    on: (event, handler) => bound().followForAttempt(event, handler),
  };
}
