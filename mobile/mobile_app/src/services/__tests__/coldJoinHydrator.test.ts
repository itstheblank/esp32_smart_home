import { describe, it, expect, vi } from 'vitest';
import {
  deriveColdJoinSnapshot,
  fetchServerColdJoinSnapshot,
} from '../coldJoinHydrator';

describe('ColdJoinHydrator (2nd-User State Recovery via Server /api/logs — Decision 1A)', () => {
  it('[ColdJoin][Derive] reconstructs latest ESP32/Light/Door/Motion/RFID snapshot from newest-first /api/logs while ignoring smarthome/cmd', () => {
    // Newest-first order matching server/services/log_store.py:get_logs()
    const serverLogs = [
      // Command entries MUST be ignored (only smarthome/logs proves hardware truth)
      {
        topic: 'smarthome/cmd',
        raw: JSON.stringify({ device: 'LIGHT', id: 1, action: 'OFF', data: {} }),
      },
      // Newest confirmed LIGHT is ON
      {
        topic: 'smarthome/logs',
        raw: JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', success: true, data: {} }),
      },
      // Newest confirmed DOOR is OPEN
      {
        topic: 'smarthome/logs',
        raw: JSON.stringify({ device: 'DOOR', id: 1, action: 'OPEN', success: true, data: {} }),
      },
      // Older LIGHT OFF should NOT override newer LIGHT ON
      {
        topic: 'smarthome/logs',
        raw: JSON.stringify({ device: 'LIGHT', id: 1, action: 'OFF', success: true, data: {} }),
      },
      // RFID scan event
      {
        topic: 'smarthome/logs',
        raw: JSON.stringify({
          device: 'RFID_READER',
          id: 1,
          action: 'RFID_TAG_DETECTED',
          success: true,
          data: { tagId: 'C44E0307', tagLen: 4 },
        }),
      },
      // Older SYSTEM ONLINE
      {
        topic: 'smarthome/logs',
        raw: JSON.stringify({ device: 'SYSTEM', id: 0, action: 'ONLINE', success: true, data: {} }),
      },
    ];

    const snap = deriveColdJoinSnapshot(serverLogs);
    expect(snap).toEqual({
      esp32Online: true,
      lightState: 'ON',
      doorState: 'OPEN',
      doorJammed: false,
      motionState: null,
      lastAccessEvent: { uid: 'C44E0307', result: 'GRANTED' },
    });
  });

  it('[ColdJoin][DoorJamAndSensors] detects unanswered DOOR cmd >= 4s as doorJammed, ignores in-flight < 4s, and extracts Motion + RFID DENIED', () => {
    const nowMs = 1_700_000_010_000;

    // 1. Unanswered DOOR OPEN sent 5s ago while confirmed door was CLOSED -> doorJammed = true
    const jammedLogs = [
      {
        topic: 'smarthome/cmd',
        ts_ms: nowMs - 5000,
        raw: JSON.stringify({ device: 'DOOR', id: 1, action: 'OPEN', data: {} }),
      },
      {
        topic: 'smarthome/logs',
        ts_ms: nowMs - 8000,
        raw: JSON.stringify({ device: 'MOTION_SENSOR', id: 1, action: 'MOTION_DETECTED', success: true, data: {} }),
      },
      {
        topic: 'smarthome/logs',
        ts_ms: nowMs - 9000,
        raw: JSON.stringify({
          device: 'RFID_READER',
          id: 1,
          action: 'RFID_TAG_DETECTED',
          success: false,
          data: { tagId: 'DEADBEEF', tagLen: 4 },
        }),
      },
      {
        topic: 'smarthome/logs',
        ts_ms: nowMs - 12000,
        raw: JSON.stringify({ device: 'DOOR', id: 1, action: 'CLOSED', success: true, data: {} }),
      },
    ];

    const jammedSnap = deriveColdJoinSnapshot(jammedLogs, nowMs);
    expect(jammedSnap).toEqual({
      esp32Online: true,
      lightState: null,
      doorState: 'CLOSED',
      doorJammed: true,
      motionState: 'DETECTED',
      lastAccessEvent: { uid: 'DEADBEEF', result: 'DENIED' },
    });

    // 2. Unanswered DOOR OPEN sent only 1.5s ago (still moving) -> NOT falsely marked jammed
    const inFlightLogs = [
      {
        topic: 'smarthome/cmd',
        ts_ms: nowMs - 1500,
        raw: JSON.stringify({ device: 'DOOR', id: 1, action: 'OPEN', data: {} }),
      },
      {
        topic: 'smarthome/logs',
        ts_ms: nowMs - 5000,
        raw: JSON.stringify({ device: 'DOOR', id: 1, action: 'CLOSED', success: true, data: {} }),
      },
    ];
    const inFlightSnap = deriveColdJoinSnapshot(inFlightLogs, nowMs);
    expect(inFlightSnap?.doorJammed).toBeNull();

    // 3. ESP32 went OFFLINE after unanswered DOOR cmd -> NOT falsely marked jammed
    const offlineLogs = [
      {
        topic: 'smarthome/logs',
        ts_ms: nowMs - 1000,
        raw: JSON.stringify({ device: 'SYSTEM', id: 0, action: 'OFFLINE', success: true, data: {} }),
      },
      {
        topic: 'smarthome/cmd',
        ts_ms: nowMs - 6000,
        raw: JSON.stringify({ device: 'DOOR', id: 1, action: 'OPEN', data: {} }),
      },
    ];
    const offlineSnap = deriveColdJoinSnapshot(offlineLogs, nowMs);
    expect(offlineSnap?.esp32Online).toBe(false);
    expect(offlineSnap?.doorJammed).toBe(false);
  });

  it('[ColdJoin][OfflineTruth] respects SYSTEM/OFFLINE as newest event even if older hardware logs exist', () => {
    const serverLogs = [
      {
        topic: 'smarthome/logs',
        raw: JSON.stringify({ device: 'SYSTEM', id: 0, action: 'OFFLINE', success: true, data: {} }),
      },
      {
        topic: 'smarthome/logs',
        raw: JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', success: true, data: {} }),
      },
    ];

    const snap = deriveColdJoinSnapshot(serverLogs);
    expect(snap?.esp32Online).toBe(false);
    expect(snap?.lightState).toBe('ON');
  });

  it('[ColdJoin][FailOpen] returns null gracefully when server is unreachable, times out, or returns invalid JSON', async () => {
    const failingFetch = vi.fn().mockRejectedValue(new Error('Connection refused'));
    expect(
      await fetchServerColdJoinSnapshot('127.0.0.1', { fetchImpl: failingFetch as unknown as typeof fetch })
    ).toBeNull();

    const badStatusFetch = vi.fn().mockResolvedValue({ ok: false, status: 503 });
    expect(
      await fetchServerColdJoinSnapshot('127.0.0.1', { fetchImpl: badStatusFetch as unknown as typeof fetch })
    ).toBeNull();

    const emptyFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [],
    });
    expect(
      await fetchServerColdJoinSnapshot('127.0.0.1', { fetchImpl: emptyFetch as unknown as typeof fetch })
    ).toBeNull();
  });
});
