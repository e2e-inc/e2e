export type Urgency =
  | 'now'
  | 'soon'
  | 'carried';

const lingerMs = 25;
const gatherMs = 3;
const batchBytes = 8 * 1024 * 1024;
const softBytes = 32 * 1024 * 1024;
const hardBytes = 256 * 1024 * 1024;

export class Log {
  private lines: string[] = [];
  private base = 0;
  private bytes = 0;
  private dropped = 0;
  private readonly wakes = new Set<() => void>();
  private linger: NodeJS.Timeout | undefined;
  private gather: NodeJS.Timeout | undefined;
  closed = false;

  push(line: string, urgency: Urgency, droppable = false) {
    if (this.closed) return true;
    if (droppable && this.bytes + line.length > softBytes) {
      this.dropped += 1;
      return true;
    }
    this.lines.push(line);
    this.bytes += line.length;
    if (urgency === 'now') this.gather ??= setTimeout(() => this.wake(), gatherMs).unref();
    else if (urgency === 'soon') this.linger ??= setTimeout(() => this.wake(), lingerMs).unref();
    return this.bytes <= hardBytes;
  }

  ack(n: number) {
    const count = Math.min(n - this.base, this.lines.length);
    if (count <= 0) return;
    for (const line of this.lines.splice(0, count)) this.bytes -= line.length;
    this.base += count;
  }

  takeDropped() {
    if (this.bytes > softBytes / 2) return 0;
    const count = this.dropped;
    this.dropped = 0;
    return count;
  }

  read() {
    let size = 0;
    let count = 0;
    for (const line of this.lines) {
      if (count && size + line.length > batchBytes) break;
      size += line.length;
      count += 1;
    }
    if (count < this.lines.length) this.wake();
    return { from: this.base, body: this.lines.slice(0, count).join('') };
  }

  async wait(ms: number, gone: AbortSignal) {
    if (this.lines.length || this.closed || gone.aborted) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wakes.delete(done);
        gone.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakes.add(done);
      gone.addEventListener('abort', done, { once: true });
    });
  }

  close() {
    this.closed = true;
    this.wake();
  }

  private wake() {
    clearTimeout(this.linger);
    clearTimeout(this.gather);
    this.linger = undefined;
    this.gather = undefined;
    for (const wake of this.wakes) wake();
  }
}
