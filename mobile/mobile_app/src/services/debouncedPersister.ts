/**
 * Trailing debounced writer that coalesces burst AsyncStorage/localStorage updates
 * (e.g. high-frequency MQTT log storms) into a single write while supporting deterministic
 * `flush()` on unmount and `cancel()` on explicit clear.
 */
export class DebouncedPersister<T> {
  private readonly writeFn: (value: T) => void | Promise<unknown>;
  private readonly delayMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pendingValue: T | null = null;
  private hasPending = false;

  constructor(writeFn: (value: T) => void | Promise<unknown>, delayMs: number = 400) {
    this.writeFn = writeFn;
    this.delayMs = Math.max(0, delayMs);
  }

  schedule(value: T): void {
    this.pendingValue = value;
    this.hasPending = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.commit();
    }, this.delayMs);
  }

  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.commit();
  }

  cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pendingValue = null;
    this.hasPending = false;
  }

  private commit(): void {
    if (!this.hasPending) return;
    const value = this.pendingValue as T;
    this.pendingValue = null;
    this.hasPending = false;
    try {
      const result = this.writeFn(value);
      if (result && typeof (result as Promise<unknown>).catch === 'function') {
        (result as Promise<unknown>).catch(() => {});
      }
    } catch {
      // Storage errors are tracked inside appStorage.ts
    }
  }
}
