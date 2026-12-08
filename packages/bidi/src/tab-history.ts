/**
 * Which tab is shown once the shown one closes, as `@e2e-dev/web` picks it
 * (`returnTo` in its `attempt-session.ts`): the tab that opened it, or that
 * tab's opener when it closed too, else the open tab shown most recently.
 * A popup the app closes (a sign-in window, a share dialog) hands the screen
 * back to the page that opened it, wherever that tab sits in the list.
 */

export class TabHistory<Tab extends object> {
  private readonly openers = new WeakMap<Tab, Tab>();
  private readonly shownAt = new WeakMap<Tab, number>();
  private clock = 0;

  /** Records the tab `tab` was opened from; nothing for a tab a test opened, or one whose opener is not a tab of the attempt. */
  opened(tab: Tab, opener: Tab | undefined): void {
    if (opener !== undefined && opener !== tab) this.openers.set(tab, opener);
  }

  /** Records that `tab` is the one shown now. */
  shown(tab: Tab | undefined): void {
    if (tab === undefined) return;
    this.clock += 1;
    this.shownAt.set(tab, this.clock);
  }

  /** The tab to show once `closed` closed, of the tabs still `open`; undefined when none is. */
  returnTo(closed: Tab, open: readonly Tab[]): Tab | undefined {
    const seen = new Set<Tab>();
    for (let opener = this.openers.get(closed); opener !== undefined && !seen.has(opener); opener = this.openers.get(opener)) {
      if (open.includes(opener)) return opener;
      seen.add(opener);
    }
    // Ties (tabs never shown) go to the one opened first, the attempt's own tab.
    return open.reduce<Tab | undefined>((best, tab) => (best === undefined || (this.shownAt.get(tab) ?? 0) > (this.shownAt.get(best) ?? 0) ? tab : best), undefined);
  }
}
