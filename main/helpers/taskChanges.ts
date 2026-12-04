type Listener = () => void;

/** Subscribers only wake for changes to the task they are waiting on. */
export class TaskChanges {
  private listeners = new Map<string, Set<Listener>>();

  subscribe(id: string, listener: Listener): () => void {
    let listeners = this.listeners.get(id);
    if (!listeners) this.listeners.set(id, (listeners = new Set()));
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && this.listeners.get(id) === listeners)
        this.listeners.delete(id);
    };
  }

  notify(id: string): void {
    this.listeners.get(id)?.forEach((listener) => listener());
  }
}

export const projectChanges = new TaskChanges();

export function waitForTaskChange<T>(options: {
  subscribe: (listener: Listener) => () => void;
  read: () => T | undefined;
  signal?: AbortSignal;
  timeout?: { ms: number; read: () => T };
}): Promise<T> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      unsubscribe();
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
    };
    const read = (get: () => T | undefined) => {
      try {
        const value = get();
        if (value === undefined) return;
        cleanup();
        resolve(value);
      } catch (error) {
        cleanup();
        reject(error);
      }
    };
    const abort = () => {
      cleanup();
      reject(options.signal?.reason ?? new Error('REQUEST_ABORTED'));
    };
    const unsubscribe = options.subscribe(() => read(options.read));
    if (options.signal?.aborted) {
      abort();
      return;
    }
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.timeout) {
      const timeout = options.timeout;
      if (timeout.ms <= 0) {
        read(timeout.read);
        return;
      }
      timer = setTimeout(() => read(timeout.read), timeout.ms);
    }
    read(options.read);
  });
}
