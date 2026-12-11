/**
 * `surfaceOf`: the escape hatch to the live browser behind a `bidi()`
 * handle, as `@e2e-dev/web`'s `surfaceOf` hands out its Playwright page, for
 * agent-side code that drives the page with its own WebDriver BiDi calls.
 * Unstable: it exposes the protocol itself, which the engine may drive
 * differently in any release. The harness stays the notary of what it
 * witnesses; a caller here acts out of band, and its commands are not steps.
 */

import { invalidState } from './errors.ts';
import type { ResolvedBidiOptions } from './options.ts';
import type { BidiEventName, BidiEventParams, BidiMethod, BidiParams, BidiResult } from './protocol/connection.ts';
import { BidiSurface } from './surface.ts';

/**
 * The live browser of a `bidi()` context, bound to the handle that was open
 * when `surfaceOf` made it. Each accessor throws `INVALID_STATE` once that
 * context has closed, even while a later one runs, when it was made outside
 * an open context, or once the browser is gone.
 */
export interface BidiLiveSurface {
  /** The WebDriver BiDi browsing context id of the active tab. */
  readonly context: () => string;
  /** The user context id the context's tabs, cookies, and storage live in. */
  readonly userContext: () => string;
  /** Sends one WebDriver BiDi command over the engine's session and resolves with its result. */
  readonly send: <M extends BidiMethod>(method: M, params: BidiParams<M>) => Promise<BidiResult<M>>;
  /**
   * Calls `handler` for each `event` the session receives, until the
   * returned function is called or the context closes. The engine subscribes
   * to the events it follows itself; subscribe to any other with
   * `send('session.subscribe', ...)`.
   */
  readonly on: <E extends BidiEventName>(event: E, handler: (params: BidiEventParams<E>) => void) => () => void;
}

const optionsOf = new WeakMap<object, ResolvedBidiOptions>();
const surfaceOfHandle = new WeakMap<object, BidiSurface>();

/** Records the resolved options behind a `bidi()` engine handle. */
export function registerEngineOptions(engine: object, options: ResolvedBidiOptions): void {
  optionsOf.set(engine, options);
}

const liveHandles = new WeakMap<ResolvedBidiOptions, Set<BidiSurface>>();

/** Records an open surface for `options` so `surfaceOf(engine)` finds it. */
export function registerOpenHandle(options: ResolvedBidiOptions, surface: BidiSurface): void {
  let open = liveHandles.get(options);
  if (open === undefined) {
    open = new Set();
    liveHandles.set(options, open);
  }
  open.add(surface);
}

/** Forgets a closed surface for `options`. */
export function unregisterOpenHandle(options: ResolvedBidiOptions, surface: BidiSurface): void {
  liveHandles.get(options)?.delete(surface);
}

/** Records the surface behind an opened session handle `worker.open()` returned. */
export function registerLiveHandle(handle: object, surface: BidiSurface): void {
  surfaceOfHandle.set(handle, surface);
}

/** Builds a `BidiLiveSurface` bound strictly to `surface`. */
function liveSurfaceFor(surface: BidiSurface): BidiLiveSurface {
  const bound = (): BidiSurface => {
    // The ids a closed handle or gone browser had name nothing: every accessor fails as `send` does.
    surface.liveConnection();
    return surface;
  };
  return {
    context: () => bound().requireShownTab().context,
    userContext: () => bound().liveUserContext(),
    send: async (method, params) => await bound().liveConnection().send(method, params),
    on: (event, handler) => bound().followForHandle(event, handler),
  };
}

/**
 * The live surface of `bidi()`'s engine handle (bound to the first context
 * it has open in this process, the test's own) or of one opened handle;
 * undefined for any other engine or value. Unstable.
 */
export function surfaceOf(engine: unknown): BidiLiveSurface | undefined {
  if (engine instanceof BidiSurface) return liveSurfaceFor(engine);
  if (typeof engine !== 'object' || engine === null) return undefined;
  const fromHandle = surfaceOfHandle.get(engine);
  if (fromHandle !== undefined) return liveSurfaceFor(fromHandle);
  const options = optionsOf.get(engine);
  if (options === undefined) return undefined;
  const [first] = [...(liveHandles.get(options) ?? [])];
  if (first !== undefined) return liveSurfaceFor(first);
  const missing = (): never => {
    throw invalidState('no context of this bidi() engine is open in this process: read it while a test runs on the target');
  };
  return {
    context: missing,
    userContext: missing,
    send: async () => missing(),
    on: missing,
  };
}
