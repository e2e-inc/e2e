/** How soon a waiting poll must hear about a frame. */
export type Urgency =
  /** Someone is blocked on it, such as a callback. */
  | 'now'
  /** Worth a poll of its own, but only after a pause that lets its neighbours join it. */
  | 'soon'
  /** The reply to an open operation request is about to take it. */
  | 'carried';

const lingerMs = 25;
/** Callbacks come in bursts, and one that misses a response waits a round trip for the next. */
const gatherMs = 3;
const batchBytes = 8 * 1024 * 1024;
/** Past this, frames nobody waits for are dropped. */
const softBytes = 32 * 1024 * 1024;
/** Past this, the lease ends: a dropped reply would hang the runner. */
const hardBytes = 256 * 1024 * 1024;

/**
 * Numbered host-to-runner frames, kept until the runner says it has them.
 * Frame `n` is lost only with the lease: a runner that missed a response asks
 * again from the last number it processed.
 */
export class Log {
  private lines: string[] = [];
  /** How many frames were acknowledged and let go, so `lines[0]` is frame `base + 1`. */
  private base = 0;
  private bytes = 0;
  private dropped = 0;
  private readonly wakes = new Set<() => void>();
  private linger: NodeJS.Timeout | undefined;
  private gather: NodeJS.Timeout | undefined;
  closed = false;

  /** Append one encoded frame. Returns false when the lease can no longer be kept whole. */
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

  /** Let go of everything up to frame `n`. */
  ack(n: number) {
    const count = Math.min(n - this.base, this.lines.length);
    if (count <= 0) return;
    for (const line of this.lines.splice(0, count)) this.bytes -= line.length;
    this.base += count;
  }

  /** How many droppable frames were lost since the last call. */
  takeDropped() {
    if (this.bytes > softBytes / 2) return 0;
    const count = this.dropped;
    this.dropped = 0;
    return count;
  }

  /** The frames the runner has not acknowledged, as many as fit one response. */
  read() {
    let size = 0;
    let count = 0;
    for (const line of this.lines) {
      if (count && size + line.length > batchBytes) break;
      size += line.length;
      count += 1;
    }
    // A held poll slept through `carried` frames, so tell it about the ones left behind.
    if (count < this.lines.length) this.wake();
    return { from: this.base, body: this.lines.slice(0, count).join('') };
  }

  /** Resolve once a frame past the last acknowledged one is worth a response, or after `ms`. */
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

  /** Answer every held request and refuse new frames. */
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
