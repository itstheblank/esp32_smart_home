import { describe, it, expect, vi } from 'vitest';
import {
  deriveColdJoinSnapshot,
  fetchServerColdJoinSnapshot,
} from '../coldJoinHydrator';
import { ServerApiClient, ServerApiError } from '../serverApiClient';

/** Valid smarthome/logs entries (newest-first) proving ESP32 online + LIGHT ON. */
const ONLINE_LIGHT_ON_LOGS = [
  {
    topic: 'smarthome/logs',
    raw: JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', success: true, data: {} }),
  },
  {
    topic: 'smarthome/logs',
    raw: JSON.stringify({ device: 'SYSTEM', id: 0, action: 'ONLINE', success: true, data: {} }),
  },
];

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

  it('[ColdJoin][NoUnauthFallback] never performs an unauthenticated raw fetch when no client is available', async () => {
    const fetchSpy = vi.fn();
    const globalAny = globalThis as unknown as { fetch?: unknown };
    const prevFetch = globalAny.fetch;
    globalAny.fetch = fetchSpy;
    try {
      expect(await fetchServerColdJoinSnapshot({})).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalAny.fetch = prevFetch;
    }
  });
});

describe('ColdJoinHydrator via shared ServerApiClient (Phase 5F — Task F3)', () => {
  it('[ColdJoin][Client] hydrates through the injected ServerApiClient (auth + timeout come for free)', async () => {
    const requests: { path: string; init?: RequestInit }[] = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ path: String(input), init });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(ONLINE_LIGHT_ON_LOGS),
      } as unknown as Response;
    });
    const client = new ServerApiClient({
      baseUrl: 'https://192.168.1.15:5000',
      authTokenProvider: async () => 'bearer-tok',
      fetchFn,
    });

    const snapshot = await fetchServerColdJoinSnapshot({ client });

    expect(snapshot).toEqual({
      esp32Online: true,
      lightState: 'ON',
      doorState: null,
      doorJammed: null,
      motionState: null,
      lastAccessEvent: null,
    });
    // Went through the client: /api/logs on the configured base URL (bounded
    // hydration) with the Bearer header attached.
    expect(requests).toHaveLength(1);
    expect(requests[0].path).toBe('https://192.168.1.15:5000/api/logs?limit=50');
    expect(requests[0].init?.headers).toMatchObject({ Authorization: 'Bearer bearer-tok' });
  });

  it('[ColdJoin][401] surfaces an explicit auth-required callback instead of silently empty data', async () => {
    const fetchFn = vi.fn(async () =>
      ({
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ message: 'Unauthorized' }),
      }) as unknown as Response
    );
    const client = new ServerApiClient({ baseUrl: 'https://h:5000', fetchFn });
    const onAuthRequired = vi.fn();

    const snapshot = await fetchServerColdJoinSnapshot({ client, onAuthRequired });

    expect(snapshot).toBeNull();
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
  });

  it('[ColdJoin][NetworkFailOpen] transient network errors stay fail-open and never trigger the auth callback', async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const client = new ServerApiClient({ baseUrl: 'https://h:5000', fetchFn });
    const onAuthRequired = vi.fn();

    const snapshot = await fetchServerColdJoinSnapshot({ client, onAuthRequired });

    expect(snapshot).toBeNull();
    expect(onAuthRequired).not.toHaveBeenCalled();
  });

  it('[ColdJoin][OtherStatus] non-401 HTTP failures stay fail-open without the auth callback', async () => {
    const fetchFn = vi.fn(async () =>
      ({
        ok: false,
        status: 503,
        text: async () => JSON.stringify({ message: 'Service Unavailable' }),
      }) as unknown as Response
    );
    const client = new ServerApiClient({ baseUrl: 'https://h:5000', fetchFn });
    const onAuthRequired = vi.fn();

    expect(await fetchServerColdJoinSnapshot({ client, onAuthRequired })).toBeNull();
    expect(onAuthRequired).not.toHaveBeenCalled();
  });

  it('[ColdJoin][NoClient] returns null when no client is provided (no unauthenticated fallback)', async () => {
    expect(await fetchServerColdJoinSnapshot({})).toBeNull();
  });
});
