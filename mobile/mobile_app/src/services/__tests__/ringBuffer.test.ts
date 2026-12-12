import { describe, it, expect } from 'vitest';
import { ASYNC_CONFIG } from '@repo/contracts';
import { mergeBoundedRecords, pushBoundedRecord } from '../ringBuffer';

describe('Bounded RingBuffer Service (Production Code)', () => {
  it('[RingBuffer][Capacity] caps history at ASYNC_CONFIG.RING_BUFFER_MAX_SIZE (50) and evicts oldest records', () => {
    let items: number[] = [];

    for (let i = 1; i <= 100; i++) {
      items = pushBoundedRecord(items, i, ASYNC_CONFIG.RING_BUFFER_MAX_SIZE);
    }

    expect(items).toHaveLength(50);
    expect(items[0]).toBe(100);
    expect(items[49]).toBe(51);
    expect(items).not.toContain(50);
    expect(items).not.toContain(1);
  });

  it('[RingBuffer][Immutability] does not mutate the caller array', () => {
    const initial = ['evt_1', 'evt_2'];
    const next = pushBoundedRecord(initial, 'evt_3', 2);

    expect(initial).toEqual(['evt_1', 'evt_2']);
    expect(next).toEqual(['evt_3', 'evt_1']);
  });

  it('[RingBuffer][Boundary] handles capacity 1 and non-positive capacity fail-closed', () => {
    expect(pushBoundedRecord(['a'], 'b', 1)).toEqual(['b']);
    expect(pushBoundedRecord(['a'], 'b', 0)).toEqual([]);
    expect(pushBoundedRecord(['a'], 'b', -5)).toEqual([]);
  });

  it('[RingBuffer][MergeHydration] merges live MQTT logs ahead of hydrated cache without losing live events or duplicating IDs', () => {
    const live = [{ id: 'live_2' }, { id: 'live_1' }];
    const cached = [{ id: 'live_1' }, { id: 'old_2' }, { id: 'old_1' }];

    const merged = mergeBoundedRecords(live, cached, 3, (item) => item.id);
    expect(merged.map((x) => x.id)).toEqual(['live_2', 'live_1', 'old_2']);
  });
});
