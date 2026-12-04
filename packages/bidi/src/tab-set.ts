/**
 * The tabs of one attempt, in the order they opened: which one is shown
 * (where a call that names no screen goes), which one is first
 * (`FIRST_SCREEN`, where the test's `screen` goes), and the id each has as a
 * screen of the engine contract.
 */

import { FIRST_SCREEN, TestError } from '@e2e-dev/core/engine';
import type { Tab } from './tab.ts';

export class TabSet {
  private list: Tab[] = [];
  private readonly ids = new Map<Tab, string>();
  private readonly byId = new Map<string, Tab>();
  /** Counts the tabs of the attempt, so an id is never given twice in it. */
  private ordinal = 0;
  private first: Tab | undefined;
  /** The tab a call that names no screen reads and acts on. */
  shown: Tab | undefined;

  /** The open tabs, in the order they opened. */
  get open(): readonly Tab[] {
    return this.list;
  }

  /** Takes a tab that opened. With no other tab open it is the first one, whatever closed before it. */
  add(tab: Tab): void {
    if (this.list.length === 0) this.first = tab;
    this.ordinal += 1;
    const id = `tab-${String(this.ordinal)}`;
    this.ids.set(tab, id);
    this.byId.set(id, tab);
    this.list.push(tab);
  }

  /** Shows a tab as the first of a fresh start: a restart's, which closes the ones before it. */
  startOver(tab: Tab): void {
    this.first = tab;
    this.shown = tab;
  }

  /** Forgets a tab that closed, or is being closed. When it was shown, the one before it is shown next. */
  drop(tab: Tab): void {
    tab.closed = true;
    tab.forget();
    this.byId.delete(this.idOf(tab));
    this.ids.delete(tab);
    const index = this.list.indexOf(tab);
    if (index < 0) return;
    this.list.splice(index, 1);
    if (this.shown === tab) this.shown = this.list[Math.max(0, index - 1)];
  }

  /** Forgets every tab: the user context they were in is going away. */
  dropAll(): void {
    for (const tab of this.list) {
      tab.closed = true;
      tab.forget();
    }
    this.list = [];
    this.ids.clear();
    this.byId.clear();
    this.shown = undefined;
    this.first = undefined;
  }

  /** Starts the ids over, for the next attempt. */
  endAttempt(): void {
    this.dropAll();
    this.ordinal = 0;
  }

  /** The open tab a screen id names, `FIRST_SCREEN` among them. A tab that closed is never answered with another. */
  named(screen: string): Tab {
    const tab = screen === FIRST_SCREEN ? this.first : this.byId.get(screen);
    if (tab === undefined || tab.closed) {
      throw new TestError('ACTION_FAILED', screen === FIRST_SCREEN ? 'the first tab has closed; context.screens() lists the open ones' : `tab ${JSON.stringify(screen)} is not open: it closed, or the id names none`);
    }
    return tab;
  }

  /** The id a tab has as a screen. */
  idOf(tab: Tab): string {
    return this.ids.get(tab) ?? '';
  }

  isFirst(tab: Tab): boolean {
    return this.first === tab;
  }
}
