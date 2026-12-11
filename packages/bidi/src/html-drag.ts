/**
 * A trusted HTML drag on Chromium. The pointer input WebDriver BiDi sends
 * starts no HTML drag there: the browser hands a drag to the OS, which a
 * headless browser has none of. So, as Playwright does, the engine asks the
 * page's DevTools session to intercept drags (`Input.setInterceptDrags`),
 * presses and moves the pointer, and when the page started a drag it takes
 * the drag's data from `Input.dragIntercepted` and sends the rest of the
 * drag as `Input.dispatchDragEvent`: the browser fires every drag event,
 * trusted, with its own `DataTransfer`. Firefox has no DevTools
 * passthrough; there the engine keeps firing the drag events in the page.
 *
 * The press and the moves go through the same session too, not through the
 * BiDi input source: after a drop, the button that source held would have
 * to be released, and that release reaches the page as a `mouseup` no
 * person's drop fires.
 */

import { BidiError, type BidiConnection } from './protocol/connection.ts';

const INTERCEPTED = 'goog:cdp.Input.dragIntercepted';
/** The sandbox the drag probe runs in, where the page does not see it. */
const SANDBOX = 'e2e-drag';
/** Watches the next `dragstart` and keeps whether the page let it start, read once every listener of the event ran. */
const ARM = `() => {
  const state = { outcome: 'none' };
  const listener = (event) => {
    state.outcome = 'pending';
    setTimeout(() => { state.outcome = event.defaultPrevented ? 'cancelled' : 'started'; }, 0);
  };
  addEventListener('dragstart', listener, { capture: true, once: true });
  state.stop = () => removeEventListener('dragstart', listener, { capture: true });
  globalThis.e2eDrag = state;
}`;
const READ = "() => new Promise((resolve) => setTimeout(() => resolve(globalThis.e2eDrag?.outcome ?? 'none'), 0))";
/** Stops watching. */
const DISARM = '() => { globalThis.e2eDrag?.stop(); delete globalThis.e2eDrag; }';
/** How long the engine waits for the browser to report a drag the page started. */
const INTERCEPT_WAIT_MS = 2_000;

/** Connections whose browser has no DevTools passthrough (Firefox), and those subscribed to the intercept event. */
const noPassthrough = new WeakSet<BidiConnection>();
const subscribed = new WeakMap<BidiConnection, Promise<void>>();

/** The drag the browser started and the engine now drives: each point a `dragover`, then the drop or a cancel. */
export interface TrustedDrag {
  over(x: number, y: number): Promise<void>;
  drop(x: number, y: number): Promise<void>;
  cancel(): Promise<void>;
}

/** Hooks a Chromium drag shares with the tab and action budget. */
interface DragInterceptOptions {
  /** Throws when the action's budget or signal has ended, stopping further setup and dispatch commands. */
  readonly check?: () => void;
  /** Signal that aborts the action so waiting for `dragIntercepted` stops promptly. */
  readonly signal?: AbortSignal;
  /** Remaining time (ms) in the action's budget so waiting for `dragIntercepted` stays within the deadline. */
  readonly remainingMs?: () => number;
  /** Current CDP modifier bitmask from held keyboard keys. */
  readonly modifiers?: () => number;
  /** Synchronizes the tab's shared `Mouse` position after CDP pointer/drag input succeeds. */
  readonly onMove?: (x: number, y: number) => void;
}

/** One press of a drag on Chromium: intercepts the drag the page may start, and gives up intercepting once it is over. */
export class DragIntercept {
  private data: unknown;
  private dragActive = false;
  private at = { x: 0, y: 0 };
  private readonly heard: Promise<void>;
  private stopListening: () => void = () => undefined;
  private readonly check: () => void;
  private readonly signal: AbortSignal | undefined;
  private readonly remainingMs: (() => number) | undefined;
  private readonly modifiers: () => number;
  private readonly onMove: (x: number, y: number) => void;

  private constructor(
    private readonly connection: BidiConnection,
    private readonly context: string,
    private readonly session: string | undefined,
    options: DragInterceptOptions = {},
  ) {
    this.check = options.check ?? (() => undefined);
    this.signal = options.signal;
    this.remainingMs = options.remainingMs;
    this.modifiers = options.modifiers ?? (() => 0);
    this.onMove = options.onMove ?? (() => undefined);
    this.heard = new Promise<void>((resolve) => {
      this.stopListening = connection.onExtension(INTERCEPTED, (params) => {
        if (!isRecord(params) || (session !== undefined && params.session !== session) || !isRecord(params.params)) return;
        this.data = params.params.data;
        this.dragActive = true;
        resolve();
      });
    });
  }

  /**
   * Starts intercepting drags in a tab's page, before the press; undefined
   * where the browser has no DevTools passthrough or refuses to intercept, so
   * the caller drags as it did without.
   */
  static async start(connection: BidiConnection, context: string, options: DragInterceptOptions = {}): Promise<DragIntercept | undefined> {
    if (noPassthrough.has(connection)) return undefined;
    const check = options.check ?? (() => undefined);
    check();
    let session: string | undefined;
    try {
      const answer = await connection.sendExtension('goog:cdp.getSession', { context });
      session = isRecord(answer) && typeof answer.session === 'string' ? answer.session : undefined;
    } catch (cause) {
      if (cause instanceof BidiError && cause.error === 'unknown command') noPassthrough.add(connection);
      return undefined;
    }
    check();
    let subscribing = subscribed.get(connection);
    if (subscribing === undefined) {
      const attempt: Promise<void> = connection.send('session.subscribe', { events: [INTERCEPTED] }).then(
        () => undefined,
        (cause: unknown) => {
          // A subscription that failed (a reconnect dropped its reply) is asked for again by the next drag.
          if (subscribed.get(connection) === attempt) subscribed.delete(connection);
          throw cause;
        },
      );
      subscribing = attempt;
      subscribed.set(connection, subscribing);
    }
    const intercept = new DragIntercept(connection, context, session, options);
    let budgetError: unknown;
    try {
      await subscribing;
      try {
        check();
      } catch (cause) {
        budgetError = cause;
        throw cause;
      }
      await intercept.send('Input.setInterceptDrags', { enabled: true });
      try {
        check();
      } catch (cause) {
        budgetError = cause;
        throw cause;
      }
      await connection.send('script.callFunction', { functionDeclaration: ARM, awaitPromise: false, target: { context, sandbox: SANDBOX } });
    } catch {
      await intercept.stop();
      if (budgetError !== undefined) throw budgetError;
      return undefined;
    }
    return intercept;
  }
  /** Presses the left button at a point of the viewport. */
  async press(x: number, y: number): Promise<void> {
    await this.mouse('mousePressed', x, y);
  }

  /** Moves the pointer with the left button down. */
  async moveTo(x: number, y: number): Promise<void> {
    await this.mouse('mouseMoved', x, y);
  }

  /** Releases the left button where the pointer is: only when no drag took the press, as a drop or dragCancel ends the press itself. */
  async release(): Promise<void> {
    if (this.data !== undefined) {
      if (this.dragActive) await this.dispatch('dragCancel', this.at.x, this.at.y, this.data).catch(() => undefined);
      return;
    }
    await this.mouse('mouseReleased', this.at.x, this.at.y);
  }

  /**
   * After a move with the button down: the drag the page started there, now
   * at that point; `pointer` when the page cancelled it (an app that follows
   * the pointer itself), so the pointer goes on; undefined while no drag
   * started, as the browser starts one only past a few pixels of motion.
   */
  async started(x: number, y: number): Promise<TrustedDrag | 'pointer' | undefined> {
    if (this.data === undefined) {
      const outcome = await this.script(READ);
      if (outcome === 'cancelled') {
        this.check();
        return 'pointer';
      }
      if (outcome === 'started') await this.waitIntercepted();
    }
    const { data } = this;
    if (data === undefined) {
      this.check();
      return undefined;
    }
    const drag: TrustedDrag = {
      over: (toX, toY) => this.dispatch('dragOver', toX, toY, data),
      drop: (toX, toY) => this.dispatch('drop', toX, toY, data),
      cancel: () => this.dispatch('dragCancel', this.at.x, this.at.y, data),
    };
    try {
      this.check();
      await this.dispatch('dragEnter', x, y, data);
      this.check();
      await this.dispatch('dragOver', x, y, data);
    } catch (cause) {
      await drag.cancel().catch(() => undefined);
      throw cause;
    }
    return drag;
  }

  /** Waits for `Input.dragIntercepted`, bounded by `INTERCEPT_WAIT_MS`, the call's remaining deadline, and its abort signal. */
  private async waitIntercepted(): Promise<void> {
    if (this.data !== undefined || this.signal?.aborted === true) return;
    const waitMs = this.remainingMs === undefined ? INTERCEPT_WAIT_MS : Math.min(INTERCEPT_WAIT_MS, Math.max(0, this.remainingMs()));
    if (waitMs <= 0) return;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const signal = this.signal;
    try {
      await Promise.race([
        this.heard,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
          timer.unref();
          if (signal !== undefined) {
            onAbort = resolve;
            signal.addEventListener('abort', onAbort, { once: true });
          }
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
    }
  }
  /** Stops intercepting, whatever happened; a page that went away needs nothing stopped. */
  async stop(): Promise<void> {
    this.stopListening();
    await this.script(DISARM);
    await this.send('Input.setInterceptDrags', { enabled: false }).catch(() => undefined);
  }

  /** Runs a probe function in the drag sandbox of the tab's page: its string answer, or `none` when it has none or failed. */
  private async script(functionDeclaration: string): Promise<string> {
    return await this.connection
      .send('script.callFunction', { functionDeclaration, awaitPromise: true, target: { context: this.context, sandbox: SANDBOX } })
      .then((answer) => (answer.type === 'success' && answer.result.type === 'string' ? answer.result.value : 'none'), () => 'none');
  }

  private async mouse(type: 'mousePressed' | 'mouseMoved' | 'mouseReleased', x: number, y: number): Promise<void> {
    this.at = { x, y };
    // As the BiDi mouse does: one button, the pressure a pressed mouse reports, one click on the press and its release.
    await this.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: type === 'mouseMoved' ? 0 : 1,
      modifiers: this.modifiers(),
      ...(type === 'mouseReleased' ? {} : { force: 0.5 }),
    });
    this.onMove(x, y);
  }

  private async dispatch(type: 'dragEnter' | 'dragOver' | 'drop' | 'dragCancel', x: number, y: number, data: unknown): Promise<void> {
    if (type === 'drop' || type === 'dragCancel') this.dragActive = false;
    this.at = { x, y };
    await this.send('Input.dispatchDragEvent', { type, x, y, data, modifiers: this.modifiers() });
    if (type !== 'dragCancel') this.onMove(x, y);
  }
  private async send(method: string, params: object): Promise<void> {
    await this.connection.sendExtension('goog:cdp.sendCommand', { method, params, ...(this.session === undefined ? {} : { session: this.session }) });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
