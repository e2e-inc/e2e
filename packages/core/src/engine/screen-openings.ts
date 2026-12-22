import type { EngineScreen } from './index.ts';

export class ScreenOpenings {
  private readonly waits = new Set<Set<string>>();
  private readonly seen = new Map<string, number>();
  private readonly awaitingId = new Set<number>();
  private readonly opening = new Set<string>();
  private sequence = 0;

  listed(screens: readonly EngineScreen[]): void {
    if (this.waits.size === 0) return;
    for (const { id } of screens) {
      if (!this.seen.has(id)) this.seen.set(id, this.sequence);
    }
  }

  watch<T>(excluded: Set<string>, wait: () => Promise<T>): Promise<T> {
    this.waits.add(excluded);
    return wait().finally(() => {
      this.waits.delete(excluded);
      if (this.waits.size === 0) this.seen.clear();
    });
  }

  available(id: string): boolean {
    if (this.opening.has(id)) return false;
    const first = this.awaitingId.values().next().value;
    return first === undefined || (this.seen.get(id) ?? Infinity) < first;
  }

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

  returned(id: string): void {
    this.opening.delete(id);
    if (this.waits.size > 0) this.seen.set(id, 0);
  }

  failed(id: string): void {
    this.opening.delete(id);
    for (const excluded of this.waits) excluded.add(id);
  }
}
