import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DebouncedPersister } from '../debouncedPersister';

describe('DebouncedPersister (Flood-Safe AsyncStorage Coalescing)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('[Persister][Coalesce] collapses 20 rapid log appends into a single trailing write with latest snapshot', () => {
    const writes: number[][] = [];
    const persister = new DebouncedPersister<number[]>((val) => {
      writes.push(val);
    }, 400);

    for (let i = 1; i <= 20; i++) {
      persister.schedule([i]);
      vi.advanceTimersByTime(10);
    }

    expect(writes).toEqual([]);
    vi.advanceTimersByTime(400);
    expect(writes).toEqual([[20]]);
  });

  it('[Persister][FlushAndCancel] flushes immediately on unmount and cancels pending writes on clear()', () => {
    const writes: string[] = [];
    const persister = new DebouncedPersister<string>((val) => {
      writes.push(val);
    }, 400);

    persister.schedule('pending_a');
    persister.flush();
    expect(writes).toEqual(['pending_a']);

    persister.schedule('stale_before_clear');
    persister.cancel();
    vi.advanceTimersByTime(1000);
    expect(writes).toEqual(['pending_a']);
  });
});
