/**
 * In-process mutual exclusion per key.
 *
 * `run(key, fn)` waits for every earlier `run` with the same key to settle,
 * then runs `fn`. Different keys never wait for each other. The gateway runs
 * as a single process per workspace, so this is enough to serialize work on
 * one session without database locks.
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  /** True while a `run` for this key is running or queued. */
  isLocked(key: string): boolean {
    return this.tails.has(key);
  }

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let unlock!: () => void;
    const mine = new Promise<void>(resolve => { unlock = resolve; });
    const tail = previous.then(() => mine);
    this.tails.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      unlock();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
