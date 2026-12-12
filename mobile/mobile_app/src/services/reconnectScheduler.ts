import {
  calculateBackoffWithJitter,
  DEFAULT_BACKOFF_CONFIG,
  type BackoffConfig,
} from './backoffPolicy';

export interface ReconnectSchedulerOptions {
  config?: BackoffConfig;
  randomFn?: () => number;
  now?: () => number;
}

/**
 * Stateful exponential-backoff scheduler kept outside React closures so
 * consecutive MQTT reconnect attempts progress reliably (1s -> 2s -> 4s ...),
 * pause cleanly when OS network is offline, and resume immediately upon recovery.
 */
export class ReconnectScheduler {
  private readonly config: BackoffConfig;
  private readonly randomFn: () => number;
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private nextRetryAtMs: number | null = null;
  private attempt = 0;
  private manuallyDisconnected = false;
  private networkOffline = false;

  constructor(options: ReconnectSchedulerOptions = {}) {
    this.config = options.config ?? DEFAULT_BACKOFF_CONFIG;
    this.randomFn = options.randomFn ?? Math.random;
    this.now = options.now ?? (() => Date.now());
  }

  getAttempt(): number {
    return this.attempt;
  }

  getNextRetryAtMs(): number | null {
    return this.nextRetryAtMs;
  }

  hasPendingTimer(): boolean {
    return this.timer !== null;
  }

  isPausedOffline(): boolean {
    return this.networkOffline;
  }

  isManuallyDisconnected(): boolean {
    return this.manuallyDisconnected;
  }

  allowReconnect(): void {
    this.manuallyDisconnected = false;
  }

  markManualDisconnect(): void {
    this.manuallyDisconnected = true;
    this.cancelTimer();
  }

  /**
   * Updates OS network availability.
   * - When offline: cancels any pending backoff timer to save battery & stop error spam.
   * - When returning online: resets attempt counter to 0 and returns `true` if caller
   *   should trigger an immediate reconnect (unless user manually disconnected).
   */
  setNetworkOnline(online: boolean): boolean {
    if (!online) {
      this.networkOffline = true;
      this.cancelTimer();
      return false;
    }

    const wasOffline = this.networkOffline;
    this.networkOffline = false;
    if (wasOffline) {
      this.attempt = 0;
    }
    return wasOffline && !this.manuallyDisconnected;
  }

  reset(): void {
    this.cancelTimer();
    this.attempt = 0;
  }

  cancelTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextRetryAtMs = null;
  }

  schedule(onFire: (attemptIndex: number) => void): number | null {
    if (this.manuallyDisconnected || this.networkOffline) {
      return null;
    }

    this.cancelTimer();
    const currentAttempt = this.attempt;
    const waitMs = calculateBackoffWithJitter(currentAttempt, this.config, this.randomFn);
    this.attempt = currentAttempt + 1;
    this.nextRetryAtMs = this.now() + waitMs;

    this.timer = setTimeout(() => {
      this.timer = null;
      this.nextRetryAtMs = null;
      onFire(currentAttempt);
    }, waitMs);

    return waitMs;
  }
}
