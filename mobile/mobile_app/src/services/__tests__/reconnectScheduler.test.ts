import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ReconnectScheduler } from '../reconnectScheduler';

describe('ReconnectScheduler (Exponential Backoff without Stale Closure)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('[Reconnect][Progression] increments attempt monotonically across consecutive failures (1s -> 2s -> 4s)', () => {
    const firedAtAttempts: number[] = [];
    const scheduler = new ReconnectScheduler({ randomFn: () => 0 });

    // Failure 1 -> attempt 0 -> waits 1000ms
    const delay0 = scheduler.schedule((attempt) => firedAtAttempts.push(attempt));
    expect(delay0).toBe(1000);
    expect(scheduler.getAttempt()).toBe(1);

    vi.advanceTimersByTime(999);
    expect(firedAtAttempts).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(firedAtAttempts).toEqual([0]);

    // Failure 2 -> attempt 1 -> waits 2000ms
    const delay1 = scheduler.schedule((attempt) => firedAtAttempts.push(attempt));
    expect(delay1).toBe(2000);
    expect(scheduler.getAttempt()).toBe(2);

    vi.advanceTimersByTime(2000);
    expect(firedAtAttempts).toEqual([0, 1]);

    // Failure 3 -> attempt 2 -> waits 4000ms
    const delay2 = scheduler.schedule((attempt) => firedAtAttempts.push(attempt));
    expect(delay2).toBe(4000);
    expect(scheduler.getAttempt()).toBe(3);

    vi.advanceTimersByTime(4000);
    expect(firedAtAttempts).toEqual([0, 1, 2]);
  });

  it('[Reconnect][Reset] resets attempt counter to 0 after successful connection', () => {
    const scheduler = new ReconnectScheduler({ randomFn: () => 0 });
    scheduler.schedule(() => {});
    scheduler.schedule(() => {});
    expect(scheduler.getAttempt()).toBe(2);

    scheduler.reset();
    expect(scheduler.getAttempt()).toBe(0);
    expect(scheduler.hasPendingTimer()).toBe(false);

    const nextDelay = scheduler.schedule(() => {});
    expect(nextDelay).toBe(1000);
  });

  it('[Reconnect][ManualDisconnect] cancels pending timers and blocks further retries until re-enabled', () => {
    const callback = vi.fn();
    const scheduler = new ReconnectScheduler({ randomFn: () => 0 });

    scheduler.schedule(callback);
    expect(scheduler.hasPendingTimer()).toBe(true);

    scheduler.markManualDisconnect();
    expect(scheduler.hasPendingTimer()).toBe(false);

    vi.advanceTimersByTime(10000);
    expect(callback).not.toHaveBeenCalled();

    // Subsequent schedule calls while manually disconnected must be ignored
    expect(scheduler.schedule(callback)).toBeNull();

    // Explicit allowReconnect re-enables scheduling
    scheduler.allowReconnect();
    expect(scheduler.schedule(callback)).toBe(2000);
  });

  it('[Reconnect][Coalesce] replaces prior pending timer when schedule() is called twice', () => {
    const first = vi.fn();
    const second = vi.fn();
    const scheduler = new ReconnectScheduler({ randomFn: () => 0 });

    scheduler.schedule(first);
    scheduler.schedule(second);

    vi.advanceTimersByTime(5000);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('[Reconnect][OsOffline] pauses timer on OS offline and resumes immediately with attempt=0 when network returns', () => {
    let now = 10_000;
    const onReconnect = vi.fn();
    const scheduler = new ReconnectScheduler({ randomFn: () => 0, now: () => now });

    // Schedule attempt 0 (1s) and attempt 1 (2s)
    scheduler.schedule(onReconnect);
    const delay1 = scheduler.schedule(onReconnect);
    expect(delay1).toBe(2000);
    expect(scheduler.getNextRetryAtMs()).toBe(12_000);

    // OS goes offline -> cancels timer, clears nextRetryAtMs, blocks new schedules
    scheduler.setNetworkOnline(false);
    expect(scheduler.isPausedOffline()).toBe(true);
    expect(scheduler.hasPendingTimer()).toBe(false);
    expect(scheduler.getNextRetryAtMs()).toBeNull();
    expect(scheduler.schedule(onReconnect)).toBeNull();

    vi.advanceTimersByTime(10_000);
    expect(onReconnect).not.toHaveBeenCalled();

    // OS comes back online -> resets attempt to 0 and signals immediate reconnect allowed
    now += 10_000;
    const shouldReconnectNow = scheduler.setNetworkOnline(true);
    expect(shouldReconnectNow).toBe(true);
    expect(scheduler.isPausedOffline()).toBe(false);
    expect(scheduler.getAttempt()).toBe(0);

    // Next scheduled failure starts fresh at 1000ms
    expect(scheduler.schedule(onReconnect)).toBe(1000);
  });

  it('[Reconnect][ManualOverridesOnline] manual disconnect stays disconnected even when OS network returns', () => {
    const scheduler = new ReconnectScheduler({ randomFn: () => 0 });
    scheduler.markManualDisconnect();
    scheduler.setNetworkOnline(false);

    // OS comes back online while user intentionally disconnected -> must NOT auto-reconnect
    expect(scheduler.setNetworkOnline(true)).toBe(false);
    expect(scheduler.schedule(() => {})).toBeNull();
  });
});
