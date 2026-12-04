/**
 * The app's windows as the surface tells them apart: which one a call with no
 * screen reads, which one `FIRST_SCREEN` names, the order they opened in, and
 * the sheet that held a window's focus when a point was taken in it.
 */

import { FIRST_SCREEN, TestError } from '@e2e-dev/core/engine';
import type { RawWindow } from './driver.ts';
import type { ProjectedScreen } from './nodes.ts';

/**
 * The app's windows in the order a command reads them when the test chose
 * none: the focused one, the main one (an app in the background may have no
 * focused window), the visible ones, the rest. A dialog macOS adds (Siri's,
 * which macOS 27 shows over an app after a press in a SwiftUI sheet, and
 * lists first) is left out, though it may take focus: read in place of an
 * unreadable window of the app, it would let a negative assertion pass.
 * `activate()` on its window still picks it.
 */
export function byPreference(windows: readonly RawWindow[]): RawWindow[] {
  const rank = (window: RawWindow): number => (window.is_focused === true ? 0 : window.is_main === true ? 1 : window.visible !== false ? 2 : 3);
  return windows.filter((window) => window.system !== true).toSorted((a, b) => rank(a) - rank(b));
}

/** Whether a window is one of the app's own that accessibility reads: not a dialog macOS put over the app, nor one only the window server lists. */
export function isReadable(window: RawWindow): boolean {
  return window.system !== true && window.accessible !== false;
}

/** The window a screen was read from, and the sheet that held its focus then: where a point taken in it was taken. */
export interface PointWindow {
  readonly id: string;
  readonly sheet: string | undefined;
}

export function pointIn(screen: ProjectedScreen): PointWindow | undefined {
  return screen.windowId === undefined ? undefined : { id: screen.windowId, sheet: screen.sheet };
}

/** Stands for a sheet the driver gave no key: it is never known to be the same sheet as another. */
export const UNKNOWN_SHEET = '?';

/** The sheet that holds a window's focus: its key, `UNKNOWN_SHEET` when the driver gave none, undefined for no sheet. */
export function sheetKey(window: RawWindow): string | undefined {
  if (window.sheet_focused !== true) return undefined;
  return window.sheet_id ?? UNKNOWN_SHEET;
}

/** Whether two sheet keys name the same sheet: both none, or both sheets with the same key. A sheet with no key matches none. */
export function sameSheet(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a !== UNKNOWN_SHEET && a === b;
}

/** The failure of a call that names a window no longer open: never a read of another window, nor an empty screen. */
export function closedWindow(screen: string): TestError {
  return new TestError(
    'ACTION_FAILED',
    screen === FIRST_SCREEN ? 'the first window has closed; context.screens() lists the open ones' : `window ${JSON.stringify(screen)} is not open: it closed, or the id names none`,
  );
}

/**
 * What the listings of the app's windows have shown since it launched: the
 * first window, and the order the others came in. macOS keeps no such record,
 * so it is kept here, from every listing the surface makes.
 */
export class OpenWindows {
  private first: string | undefined;
  /** Whether the first window closed while another stayed open: it then names no window until the app has none and opens one. */
  private firstClosed = false;
  /** When each open window was first listed, as a rank. */
  private readonly ranks = new Map<string, number>();
  private rank = 0;

  /** After a launch or a quit: the next window listed is the first. */
  reset(): void {
    this.first = undefined;
    this.firstClosed = false;
    this.ranks.clear();
  }

  /** The window a launch showed, which is the first whatever a listing made while the app was still opening took for it (a splash window). */
  launched(id: string): void {
    this.first = id;
    this.firstClosed = false;
  }

  /**
   * Takes in one listing of the app's windows. `locked` is asked only of a
   * listing with no window of the app's own: a locked screen lists none of
   * the windows it hides, which is no proof that they closed.
   */
  see(windows: readonly RawWindow[], locked: () => boolean): void {
    if (windows.every((window) => window.system === true)) {
      if ((this.first !== undefined || this.firstClosed || this.ranks.size > 0) && !locked()) this.reset();
      return;
    }
    const open = new Set(windows.map((window) => window.id));
    for (const id of this.ranks.keys()) if (!open.has(id)) this.ranks.delete(id);
    // The window server numbers windows as they open, which orders the ones one listing shows for the first time.
    const fresh = windows.filter((window) => !this.ranks.has(window.id)).toSorted((a, b) => Number(a.id) - Number(b.id) || 0);
    for (const window of fresh) this.ranks.set(window.id, (this.rank += 1));
    if (this.first !== undefined && !open.has(this.first)) {
      this.first = undefined;
      this.firstClosed = true;
    }
    if (this.first === undefined && !this.firstClosed) this.first = byPreference(windows).find(isReadable)?.id;
  }

  /** The id of the first window; undefined once it closed, and while the app has shown none. */
  get firstId(): string | undefined {
    return this.first;
  }

  /**
   * The window id a screen id names. `FIRST_SCREEN` is undefined while the
   * app has no window, where the next one to open is the first, and
   * `ACTION_FAILED` once the first window closed with another still open.
   */
  named(screen: string): string | undefined {
    if (screen !== FIRST_SCREEN) return screen;
    if (this.first === undefined && this.firstClosed) throw closedWindow(screen);
    return this.first;
  }

  /** The windows a test can name, the first one first and the rest in the order they opened. */
  inOrder(windows: readonly RawWindow[]): RawWindow[] {
    const rank = (window: RawWindow): number => (window.id === this.first ? 0 : (this.ranks.get(window.id) ?? Number.MAX_SAFE_INTEGER));
    return windows.filter(isReadable).toSorted((a, b) => rank(a) - rank(b));
  }
}
