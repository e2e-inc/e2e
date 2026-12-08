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
 * The live browser of a `bidi()` handle. Each accessor reads the current
 * attempt and throws `INVALID_STATE` outside one, or once the browser is gone.
 */
export interface BidiLiveSurface {
  /** The WebDriver BiDi browsing context id of the active tab. */
  readonly context: () => string;
  /** The user context id the attempt's tabs, cookies, and storage live in. */
  readonly userContext: () => string;
  /** Sends one WebDriver BiDi command over the engine's session and resolves with its result; throws `INVALID_STATE` outside an attempt. */
  readonly send: <M extends BidiMethod>(method: M, params: BidiParams<M>) => Promise<BidiResult<M>>;
  /**
   * Calls `handler` for each `event` the session receives, until the
   * returned function is called or the attempt ends; throws `INVALID_STATE`
   * outside an attempt. The engine subscribes to the events it follows
   * itself; subscribe to any other with `send('session.subscribe', …)`.
   */
  readonly on: <E extends BidiEventName>(event: E, handler: (params: BidiEventParams<E>) => void) => () => void;
}

const surfaces = new WeakMap<EngineHandle, BidiSurface>();

/** Records the surface behind a handle `bidi()` made. */
export function registerSurface(handle: EngineHandle, surface: BidiSurface): void {
  surfaces.set(handle, surface);
}

/** The live surface of a handle `bidi()` created, or undefined for any other engine. Unstable. */
export function surfaceOf(engine: EngineHandle): BidiLiveSurface | undefined {
  const surface = surfaces.get(engine);
  if (surface === undefined) return undefined;
  return {
    context: () => surface.shownTab().context,
    userContext: () => surface.attemptUserContext(),
    send: (method, params) => surface.attemptConnection().send(method, params),
    on: (event, handler) => surface.followForAttempt(event, handler),
  };
}
