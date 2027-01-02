export class WatchedPromise<T> extends Promise<T> {
  private onAwaited: (() => void) | undefined;

  static override get [Symbol.species](): PromiseConstructor {
    return Promise;
  }

  static of<T>(running: Promise<T>, onAwaited: () => void): WatchedPromise<T> {
    const watched = new WatchedPromise<T>((resolve) => resolve(running));
    watched.catch(() => undefined);
    watched.onAwaited = onAwaited;
    return watched;
  }

  // oxlint-disable-next-line unicorn/no-thenable -- a promise only learns that it is awaited through its then
  override then<Value = T, Failure = never>(
    onFulfilled?: ((value: T) => Value | PromiseLike<Value>) | null,
    onRejected?: ((reason: unknown) => Failure | PromiseLike<Failure>) | null,
  ): Promise<Value | Failure> {
    if (typeof onFulfilled === 'function') {
      this.onAwaited?.();
      return super.then(onFulfilled, onRejected);
    }
    const next = super.then<Value, Failure>(onFulfilled, onRejected);
    return this.onAwaited === undefined ? next : WatchedPromise.of(next, this.onAwaited);
  }
}
