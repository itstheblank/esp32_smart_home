import { describe, it, expect } from 'vitest';
import { buildCommandPayload, parseLogPayload, mapLogToActions } from '../mqttLogAdapter';

const validLog = (overrides: Record<string, unknown>) =>
  parseLogPayload(JSON.stringify({ id: 1, success: true, data: {}, ...overrides }))!;

describe('MQTT contract v2 adapter (smarthome/cmd + smarthome/logs)', () => {
  describe('buildCommandPayload (App -> smarthome/cmd)', () => {
    it('[Wire][Cmd] builds valid JSON commands for LIGHT and DOOR', () => {
      expect(JSON.parse(buildCommandPayload('LIGHT', 'ON'))).toEqual({
        device: 'LIGHT',
        id: 1,
        action: 'ON',
        data: {},
      });
      expect(JSON.parse(buildCommandPayload('DOOR', 'CLOSE', 1))).toEqual({
        device: 'DOOR',
        id: 1,
        action: 'CLOSE',
        data: {},
      });
    });

    it('[Wire][Cmd] rejects off-contract actions such as CLOSED for DOOR or invalid LIGHT action', () => {
      expect(() => buildCommandPayload('DOOR', 'CLOSED')).toThrow();
      expect(() => buildCommandPayload('LIGHT', 'TOGGLE')).toThrow();
      expect(() => buildCommandPayload('LIGHT', 'ON', 0)).toThrow();
    });

    it('[Wire][Cmd] rejects command payloads exceeding 160 UTF-8 bytes', () => {
      expect(() => buildCommandPayload('LIGHT', 'ON', 1, { pad: 'x'.repeat(140) })).toThrow();
    });
  });

  describe('parseLogPayload (smarthome/logs -> fail-closed via @repo/validators)', () => {
    it.each<[string, string]>([
      ['non-json text', 'not json'],
      ['plain v1 state', 'ON'],
      ['missing success flag', JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', data: {} })],
      ['string device id', JSON.stringify({ device: 'LIGHT', id: '1', action: 'ON', success: true, data: {} })],
      ['array data (must not silently coerce to {})', JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', success: true, data: [1, 2] })],
      ['string data (must not silently coerce to {})', JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', success: true, data: 'oops' })],
      ['null data (must not silently coerce to {})', JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', success: true, data: null })],
      ['payload > 192 bytes', JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', success: true, data: { pad: 'z'.repeat(180) } })],
    ])('[Wire][Log] returns null for invalid payload: %s', (_label, raw) => {
      expect(parseLogPayload(raw)).toBeNull();
    });
  });

  describe('mapLogToActions (Log -> DeviceAction)', () => {
    it('[Domain][System] maps SYSTEM ONLINE / OFFLINE (LWT) to ESP32 online status', () => {
      expect(mapLogToActions(validLog({ device: 'SYSTEM', id: 0, action: 'ONLINE' }))).toEqual([
        { type: 'ESP32_ONLINE_CHANGED', online: true },
      ]);
      expect(mapLogToActions(validLog({ device: 'SYSTEM', id: 0, action: 'OFFLINE' }))).toEqual([
        { type: 'ESP32_ONLINE_CHANGED', online: false },
      ]);
    });

    it('[Domain][Actuators] maps LIGHT and DOOR logs, translating DOOR CLOSE -> CLOSED', () => {
      expect(mapLogToActions(validLog({ device: 'LIGHT', action: 'ON' }))).toEqual([
        { type: 'ESP32_ONLINE_CHANGED', online: true },
        { type: 'LIGHT_STATE_RECEIVED', state: 'ON' },
      ]);
      expect(mapLogToActions(validLog({ device: 'DOOR', action: 'CLOSE' }))).toEqual([
        { type: 'ESP32_ONLINE_CHANGED', online: true },
        { type: 'DOOR_STATE_RECEIVED', state: 'CLOSED' },
      ]);
      expect(mapLogToActions(validLog({ device: 'DOOR', action: 'OPEN' }))).toEqual([
        { type: 'ESP32_ONLINE_CHANGED', online: true },
        { type: 'DOOR_STATE_RECEIVED', state: 'OPEN' },
      ]);
    });

    it('[Domain][Rollback] emits LIGHT_ROLLBACK and DOOR_ROLLBACK (never DOOR_JAM_RESET) when firmware rejects command', () => {
      expect(
        mapLogToActions(validLog({ device: 'LIGHT', action: 'TOGGLE', success: false }))
      ).toContainEqual({ type: 'LIGHT_ROLLBACK' });

      const doorRejectActions = mapLogToActions(
        validLog({ device: 'DOOR', action: 'CLOSED', success: false })
      );
      expect(doorRejectActions).toContainEqual({ type: 'DOOR_ROLLBACK' });
      expect(doorRejectActions).not.toContainEqual({ type: 'DOOR_JAM_RESET' });
    });

    it('[Domain][DeviceId] ignores state updates targeting a different hardware unit id', () => {
      expect(mapLogToActions(validLog({ device: 'LIGHT', id: 2, action: 'ON' }))).toEqual([
        { type: 'ESP32_ONLINE_CHANGED', online: true },
      ]);
      expect(mapLogToActions(validLog({ device: 'DOOR', id: 9, action: 'OPEN' }))).toEqual([
        { type: 'ESP32_ONLINE_CHANGED', online: true },
      ]);
    });

    it('[Domain][Sensors] maps MOTION_SENSOR and validates RFID tagId + tagLen (bytes)', () => {
      expect(
        mapLogToActions(validLog({ device: 'MOTION_SENSOR', action: 'MOTION_DETECTED' }))
      ).toContainEqual({ type: 'MOTION_STATE_RECEIVED', state: 'DETECTED' });

      expect(
        mapLogToActions(
          validLog({
            device: 'RFID_READER',
            action: 'RFID_TAG_DETECTED',
            data: { tagId: 'c44e0307', tagLen: 4 },
          })
        )
      ).toContainEqual({
        type: 'ACCESS_EVENT_RECEIVED',
        event: { uid: 'C44E0307', result: 'GRANTED' },
      });

      expect(
        mapLogToActions(
          validLog({
            device: 'RFID_READER',
            action: 'RFID_TAG_DETECTED',
            success: false,
            data: { tagId: '04a1b2c3d4e5f6', tagLen: 7 },
          })
        )
      ).toContainEqual({
        type: 'ACCESS_EVENT_RECEIVED',
        event: { uid: '04A1B2C3D4E5F6', result: 'DENIED' },
      });

      // Mismatched tagLen (8 instead of 4 bytes) must be rejected fail-closed
      const badTagLenActions = mapLogToActions(
        validLog({
          device: 'RFID_READER',
          action: 'RFID_TAG_DETECTED',
          data: { tagId: 'C44E0307', tagLen: 8 },
        })
      );
      expect(badTagLenActions).toEqual([{ type: 'ESP32_ONLINE_CHANGED', online: true }]);
    });

    it('[Domain][Unknown] ignores UNKNOWN error logs without marking ESP32 state incorrectly', () => {
      expect(
        mapLogToActions(validLog({ device: 'UNKNOWN', id: 0, action: 'INVALID_JSON', success: false }))
      ).toEqual([]);
    });
  });
});
