import type { EngineScreen } from './index.ts';

/** Decide which screens a trigger can take while other callers are opening tabs. */
export class ScreenOpenings {
  private readonly waits = new Set<Set<string>>();
  private readonly seen = new Map<string, number>();
  private readonly awaitingId = new Set<number>();
  private readonly opening = new Set<string>();
  private sequence = 0;

  /** Remember the full listing, even if a matcher or a status check returns just one screen. */
  listed(screens: readonly EngineScreen[]): void {
    if (this.waits.size === 0) return;
    for (const { id } of screens) {
      if (!this.seen.has(id)) this.seen.set(id, this.sequence);
    }
  }

  /** Limit the history to overlapping trigger waits. */
  watch<T>(excluded: Set<string>, wait: () => Promise<T>): Promise<T> {
    this.waits.add(excluded);
    return wait().finally(() => {
      this.waits.delete(excluded);
      if (this.waits.size === 0) this.seen.clear();
    });
  }

  /** A screen listed before every outstanding open cannot belong to any of them. */
  available(id: string): boolean {
    if (this.opening.has(id)) return false;
    const first = this.awaitingId.values().next().value;
    return first === undefined || (this.seen.get(id) ?? Infinity) < first;
  }

  /** A driver may list a new tab before reporting its id to the caller. */
  async open(start: () => Promise<EngineScreen>): Promise<EngineScreen> {
    const order = ++this.sequence;
    this.awaitingId.add(order);
    try {
      const screen = await start();
      this.opening.add(screen.id);
      return screen;
    } finally {
      this.awaitingId.delete(order);
    }
  }

  /** The caller can use this tab even if a different open is still pending. */
  returned(id: string): void {
    this.opening.delete(id);
    if (this.waits.size > 0) this.seen.set(id, 0);
  }

  /** A failed tab can remain listed if the engine refuses to close it. */
  failed(id: string): void {
    this.opening.delete(id);
    for (const excluded of this.waits) excluded.add(id);
  }
}
