import { describe, it, expect } from 'vitest';
import { StructuredLogEvent } from '@repo/contracts';
import {
  mapServerLogEntry,
  mergeServerHistory,
  eventDedupeKey,
  SERVER_COMBINED_LOG_CAP,
  SERVER_HISTORY_FETCH_LIMIT,
} from '../serverLogMapper';
import { ServerLogEntry } from '../serverApiClient';

function serverEntry(overrides: Partial<ServerLogEntry> = {}): ServerLogEntry {
  return {
    time: '12:00:00',
    ts: 1765000000,
    topic: 'smarthome/logs',
    device: 'LIGHT',
    id: 1,
    action: 'ON',
    success: true,
    data: {},
    raw: '{"device":"LIGHT","id":1,"action":"ON"}',
    ...overrides,
  };
}

function liveEvent(overrides: Partial<StructuredLogEvent> = {}): StructuredLogEvent {
  return {
    id: 'evt_live_1',
    timestamp: '2026-12-05T12:00:00.000Z',
    timeFormatted: '12:00:00',
    category: 'LIGHT',
    level: 'INFO',
    translationKey: 'LOG_LIGHT_STATE',
    params: { state: 'ON' },
    ...overrides,
  };
}

describe('mapServerLogEntry', () => {
  it('maps LIGHT ON/OFF to LOG_LIGHT_STATE with state param', () => {
    const on = mapServerLogEntry(serverEntry({ action: 'ON' }));
    expect(on.category).toBe('LIGHT');
    expect(on.translationKey).toBe('LOG_LIGHT_STATE');
    expect(on.params).toEqual({ state: 'ON' });
    expect(on.timeFormatted).toBe('12:00:00');

    const off = mapServerLogEntry(serverEntry({ action: 'OFF' }));
    expect(off.params).toEqual({ state: 'OFF' });
  });

  it('maps DOOR OPEN/CLOSE/CLOSED to LOG_DOOR_STATE', () => {
    const opened = mapServerLogEntry(serverEntry({ device: 'DOOR', action: 'OPEN' }));
    expect(opened.category).toBe('DOOR');
    expect(opened.translationKey).toBe('LOG_DOOR_STATE');
    expect(opened.params).toEqual({ state: 'OPEN' });

    const closed = mapServerLogEntry(serverEntry({ device: 'DOOR', action: 'CLOSED' }));
    expect(closed.params).toEqual({ state: 'CLOSED' });
  });

  it('maps failed DOOR commands to LOG_DOOR_SERVO_JAM with ERROR level', () => {
    const jam = mapServerLogEntry(serverEntry({ device: 'DOOR', action: 'CLOSE', success: false }));
    expect(jam.category).toBe('DOOR');
    expect(jam.level).toBe('ERROR');
    expect(jam.translationKey).toBe('LOG_DOOR_SERVO_JAM');
  });

  it('maps MOTION_SENSOR detected/clear events', () => {
    const detected = mapServerLogEntry(
      serverEntry({ device: 'MOTION_SENSOR', action: 'MOTION_DETECTED' })
    );
    expect(detected.category).toBe('MOTION');
    expect(detected.translationKey).toBe('LOG_PIR_MOTION');

    const clear = mapServerLogEntry(
      serverEntry({ device: 'MOTION_SENSOR', action: 'MOTION_CLEAR' })
    );
    expect(clear.translationKey).toBe('LOG_PIR_CLEAR');
  });

  it('maps RFID_TAG_DETECTED to LOG_RFID_SCAN with uid and result', () => {
    const granted = mapServerLogEntry(
      serverEntry({
        device: 'RFID_READER',
        action: 'RFID_TAG_DETECTED',
        success: true,
        data: { tagId: 'c44e0307', result: 'GRANTED' },
      })
    );
    expect(granted.category).toBe('SECURITY');
    expect(granted.level).toBe('INFO');
    expect(granted.translationKey).toBe('LOG_RFID_SCAN');
    expect(granted.params).toEqual({ uid: 'C44E0307', res: 'GRANTED' });

    const denied = mapServerLogEntry(
      serverEntry({
        device: 'RFID_READER',
        action: 'RFID_TAG_DETECTED',
        success: false,
        data: { tagId: 'DEADBEEF', result: 'DENIED' },
      })
    );
    expect(denied.level).toBe('ERROR');
    expect(denied.params).toEqual({ uid: 'DEADBEEF', res: 'DENIED' });
  });

  it('derives the RFID result from success when data.result is absent', () => {
    const event = mapServerLogEntry(
      serverEntry({
        device: 'RFID_READER',
        action: 'RFID_TAG_DETECTED',
        success: false,
        data: { tagId: 'AABBCCDD' },
      })
    );
    expect(event.params).toEqual({ uid: 'AABBCCDD', res: 'DENIED' });
  });

  it('maps SYSTEM ONLINE/OFFLINE', () => {
    const online = mapServerLogEntry(serverEntry({ device: 'SYSTEM', action: 'ONLINE' }));
    expect(online.category).toBe('SYSTEM');
    expect(online.level).toBe('INFO');
    expect(online.translationKey).toBe('LOG_ESP_ONLINE');

    const offline = mapServerLogEntry(
      serverEntry({ device: 'SYSTEM', action: 'OFFLINE', success: false })
    );
    expect(offline.level).toBe('WARN');
    expect(offline.translationKey).toBe('LOG_ESP_OFFLINE');
  });

  it('maps rule notifications (smarthome/rules) to LOG_RULE_FIRED', () => {
    const event = mapServerLogEntry(
      serverEntry({
        device: 'SYSTEM',
        id: '',
        action: 'RULE_FIRED',
        topic: 'smarthome/rules',
        success: true,
        data: { rule: 'Motion light', message: 'Light turned on' },
        raw: '[RULE] Motion light: Light turned on',
      })
    );
    expect(event.category).toBe('SYSTEM');
    expect(event.translationKey).toBe('LOG_RULE_FIRED');
    expect(event.params).toEqual({ rule: 'Motion light', message: 'Light turned on' });
  });

  it('falls back to a generic SYSTEM event for unknown devices without crashing', () => {
    const event = mapServerLogEntry(
      serverEntry({ device: 'TOASTER', action: 'EXPLODE', raw: 'weird payload' })
    );
    expect(event.category).toBe('SYSTEM');
    expect(event.translationKey).toBe('LOG_SERVER_EVENT');
    expect(event.params).toEqual({ raw: 'weird payload' });
  });

  it('handles malformed entries (missing fields, null success) without crashing', () => {
    const empty = mapServerLogEntry({});
    expect(empty.category).toBe('SYSTEM');
    expect(empty.translationKey).toBe('LOG_SERVER_EVENT');

    const nullSuccess = mapServerLogEntry(
      serverEntry({ device: 'DOOR', action: 'OPEN', success: null })
    );
    expect(nullSuccess.translationKey).toBe('LOG_DOOR_STATE');
  });

  it('derives timeFormatted from ts when the time field is missing', () => {
    const ts = Date.UTC(2026, 11, 5, 12, 30, 45) / 1000;
    const event = mapServerLogEntry(serverEntry({ time: undefined, ts }));
    expect(event.timestamp).toBe(new Date(ts * 1000).toISOString());
    expect(event.timeFormatted).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  });

  it('truncates oversized raw payloads in the fallback params', () => {
    const event = mapServerLogEntry(serverEntry({ device: 'X', raw: 'a'.repeat(500) }));
    const raw = event.params.raw as string;
    expect(raw.length).toBeLessThan(200);
  });

  it('exposes the server topic for the MQTT sub-label', () => {
    const event = mapServerLogEntry(serverEntry());
    expect(event.rawTopic).toBe('smarthome/logs');
    expect(event.rawPayload).toContain('LIGHT');
  });
});

describe('mergeServerHistory', () => {
  it('combines live logs with server history beyond the 50-item ring buffer', () => {
    const live = Array.from({ length: 3 }, (_, i) =>
      liveEvent({ id: `evt_${i}`, timeFormatted: `12:00:0${i}` })
    );
    const server = Array.from({ length: 60 }, (_, i) =>
      serverEntry({
        time: `11:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`,
        device: 'LIGHT',
        action: 'ON',
      })
    );

    const merged = mergeServerHistory(server, live);
    expect(merged.length).toBe(63);
    // Live entries stay at the top (newest first).
    expect(merged[0].id).toBe('evt_0');
  });

  it('dedupes server entries that already exist as live logs', () => {
    const live = liveEvent({ timeFormatted: '12:00:00' });
    const server = [
      serverEntry({ device: 'LIGHT', action: 'ON', time: '12:00:00' }),
      serverEntry({ device: 'LIGHT', action: 'OFF', time: '11:59:59' }),
    ];
    const merged = mergeServerHistory(server, [live]);
    expect(merged.length).toBe(2);
    expect(merged[0].id).toBe('evt_live_1');
  });

  it('dedupes repeated fetches of the same server history', () => {
    const server = [serverEntry(), serverEntry({ action: 'OFF', time: '11:00:00' })];
    const first = mergeServerHistory(server, []);
    const second = mergeServerHistory(server, first);
    expect(second.length).toBe(first.length);
  });

  it('never exceeds the combined in-memory cap', () => {
    const server = Array.from({ length: 300 }, (_, i) =>
      serverEntry({
        ts: 1765000000 - i,
        time: `10:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`,
      })
    );
    const merged = mergeServerHistory(server, []);
    expect(merged.length).toBe(SERVER_COMBINED_LOG_CAP);
    expect(SERVER_COMBINED_LOG_CAP).toBeGreaterThanOrEqual(SERVER_HISTORY_FETCH_LIMIT);
  });

  it('keeps two same-second RFID scans with different UIDs (no false dedupe)', () => {
    const server = [
      serverEntry({
        device: 'RFID_READER',
        action: 'RFID_TAG_DETECTED',
        time: '12:00:00',
        data: { tagId: 'C44E0307' },
      }),
      serverEntry({
        device: 'RFID_READER',
        action: 'RFID_TAG_DETECTED',
        time: '12:00:00',
        data: { tagId: 'AABBCCDD' },
      }),
    ];
    const merged = mergeServerHistory(server, []);
    expect(merged.length).toBe(2);
  });

  it('produces identical dedupe keys for the same logical event', () => {
    const live = liveEvent({ timeFormatted: '12:00:00', params: { state: 'ON' } });
    const mapped = mapServerLogEntry(
      serverEntry({ device: 'LIGHT', action: 'ON', time: '12:00:00' })
    );
    expect(eventDedupeKey(live)).toBe(eventDedupeKey(mapped));
  });

  it('does not mutate the existing logs array', () => {
    const live = [liveEvent()];
    const snapshot = [...live];
    mergeServerHistory([serverEntry()], live);
    expect(live).toEqual(snapshot);
  });
});
