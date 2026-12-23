/**
 * Process-local per-user mutex (single-instance deployment assumption).
 *
 * `run` is deliberately non-reentrant: callers that already hold the lock for
 * a user must not call `run` for the same user again, or they deadlock.
 */
export class UserLockRegistry {
  private readonly locks = new Map<string, Promise<void>>();

  async run<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(userId) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const current = previous.then(async () => {
      try {
        return await fn();
      } finally {
        release?.();
      }
    });
    this.locks.set(userId, gate);
    try {
      return await current;
    } finally {
      if (this.locks.get(userId) === gate) this.locks.delete(userId);
    }
  }
}

export const sharedUserLock = new UserLockRegistry();

/** Process-local serial mutex for retention cleanup + artifact coordination. */
export class ProcessMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tail = previous.then(() => gate);
    await previous;
    try {
      return await fn();
    } finally {
      release?.();
    }
  }
}

export const sharedRetentionMutex = new ProcessMutex();
