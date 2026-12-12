import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DoorOpenMonitor, formatOpenDuration } from '../doorOpenMonitor';

describe('DoorOpenMonitor (Configurable 30s / 60s / 120s Left-Open Alert)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('[DoorMonitor] fires exactly once when door remains open for configured threshold and cancels if closed early', () => {
    const alerts: number[] = [];
    const monitor = new DoorOpenMonitor({ onAlert: (sec) => alerts.push(sec) });

    // Door opens with 60s threshold, closes at 45s -> NO alert
    monitor.sync(true, 60);
    vi.advanceTimersByTime(45_000);
    monitor.sync(false, 60);
    vi.advanceTimersByTime(60_000);
    expect(alerts).toEqual([]);

    // Next open cycle reaches 60s -> fires ONCE
    monitor.sync(true, 60);
    vi.advanceTimersByTime(59_999);
    expect(alerts).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(alerts).toEqual([60]);

    // Staying open longer does NOT spam duplicate alerts
    vi.advanceTimersByTime(120_000);
    expect(alerts).toEqual([60]);

    // Closing and opening again re-arms for a fresh cycle
    monitor.sync(false, 30);
    monitor.sync(true, 30);
    vi.advanceTimersByTime(30_000);
    expect(alerts).toEqual([60, 30]);

    monitor.dispose();
  });

  it('[DoorMonitor] dynamically reschedules remaining time when user changes threshold while door is open', () => {
    const alerts: number[] = [];
    const monitor = new DoorOpenMonitor({ onAlert: (sec) => alerts.push(sec) });

    // Open with 60s threshold; after 20s user switches threshold to 30s -> 10s left
    monitor.sync(true, 60);
    vi.advanceTimersByTime(20_000);
    monitor.sync(true, 30);
    vi.advanceTimersByTime(9_999);
    expect(alerts).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(alerts).toEqual([30]);

    // Reset and open with 30s; after 20s user extends to 120s -> must NOT fire at 30s, fires at 120s
    monitor.sync(false, 120);
    monitor.sync(true, 30);
    vi.advanceTimersByTime(20_000);
    monitor.sync(true, 120);
    vi.advanceTimersByTime(20_000); // total 40s
    expect(alerts).toEqual([30]);
    vi.advanceTimersByTime(80_000); // total 120s
    expect(alerts).toEqual([30, 120]);

    monitor.dispose();
  });

  it('[DoorMonitor] formats elapsed open duration cleanly as MM:SS', () => {
    expect(formatOpenDuration(0)).toBe('00:00');
    expect(formatOpenDuration(-500)).toBe('00:00');
    expect(formatOpenDuration(9_400)).toBe('00:09');
    expect(formatOpenDuration(65_000)).toBe('01:05');
    expect(formatOpenDuration(754_000)).toBe('12:34');
  });
});
