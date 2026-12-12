import { describe, it, expect } from 'vitest';
import { MQTT_TOPICS, type MqttLogPayload } from '@repo/contracts';
import { translations, formatTranslation } from '../../constants/translations';
import {
  mapMqttLogToActivityLog,
  createCommandSentLog,
  createLightRollbackLog,
  createDoorJamLog,
  createDoorJamResetLog,
  createSecurityAckLog,
  createBrokerStatusLog,
} from '../activityLogMapper';

const makeLog = (overrides: Partial<MqttLogPayload>): MqttLogPayload => ({
  device: 'LIGHT',
  id: 1,
  action: 'ON',
  success: true,
  data: {},
  ...overrides,
});

describe('ActivityLogMapper — MQTT v2 & Lifecycle Events to Key-Based Structured Logs', () => {
  it('[LogMap][Light] maps confirmed ON/OFF and rejected LIGHT logs with valid VI/EN templates', () => {
    const onRaw = JSON.stringify(makeLog({ device: 'LIGHT', action: 'ON' }));
    const onDraft = mapMqttLogToActivityLog(makeLog({ device: 'LIGHT', action: 'ON' }), onRaw);
    expect(onDraft).toEqual({
      category: 'LIGHT',
      level: 'INFO',
      translationKey: 'LOG_LIGHT_STATE',
      params: { state: 'ON' },
      rawTopic: MQTT_TOPICS.LOGS,
      rawPayload: onRaw,
    });
    expect(formatTranslation(translations.vi[onDraft!.translationKey], onDraft!.params)).toBe(
      'Trạng thái đèn xác nhận: ON'
    );
    expect(formatTranslation(translations.en[onDraft!.translationKey], onDraft!.params)).toBe(
      'Lighting state confirmed: ON'
    );

    const offDraft = mapMqttLogToActivityLog(makeLog({ device: 'LIGHT', action: 'OFF' }));
    expect(offDraft?.category).toBe('LIGHT');
    expect(offDraft?.translationKey).toBe('LOG_LIGHT_STATE');
    expect(offDraft?.params).toEqual({ state: 'OFF' });

    const rejected = mapMqttLogToActivityLog(
      makeLog({ device: 'LIGHT', action: 'TOGGLE', success: false })
    );
    expect(rejected).toEqual({
      category: 'LIGHT',
      level: 'WARN',
      translationKey: 'LOG_CMD_REJECTED',
      params: { device: 'LIGHT', action: 'TOGGLE' },
      rawTopic: MQTT_TOPICS.LOGS,
      rawPayload: undefined,
    });
  });

  it('[LogMap][Door] maps OPEN/CLOSE (-> CLOSED) and rejected DOOR logs without clobbering JAMMED copy', () => {
    const openDraft = mapMqttLogToActivityLog(makeLog({ device: 'DOOR', action: 'OPEN' }));
    expect(openDraft?.category).toBe('DOOR');
    expect(openDraft?.level).toBe('INFO');
    expect(openDraft?.translationKey).toBe('LOG_DOOR_STATE');
    expect(openDraft?.params).toEqual({ state: 'OPEN' });

    const closeDraft = mapMqttLogToActivityLog(makeLog({ device: 'DOOR', action: 'CLOSE' }));
    expect(closeDraft?.category).toBe('DOOR');
    expect(closeDraft?.translationKey).toBe('LOG_DOOR_STATE');
    expect(closeDraft?.params).toEqual({ state: 'CLOSED' });

    const rejected = mapMqttLogToActivityLog(
      makeLog({ device: 'DOOR', action: 'CLOSED', success: false })
    );
    expect(rejected?.category).toBe('DOOR');
    expect(rejected?.level).toBe('WARN');
    expect(rejected?.translationKey).toBe('LOG_CMD_REJECTED');
    expect(rejected?.params).toEqual({ device: 'DOOR', action: 'CLOSED' });
  });

  it('[LogMap][Motion] maps MOTION_DETECTED (WARN) and MOTION_CLEAR (INFO)', () => {
    const detected = mapMqttLogToActivityLog(
      makeLog({ device: 'MOTION_SENSOR', action: 'MOTION_DETECTED' })
    );
    expect(detected).toEqual({
      category: 'MOTION',
      level: 'WARN',
      translationKey: 'LOG_PIR_MOTION',
      params: {},
      rawTopic: MQTT_TOPICS.LOGS,
      rawPayload: undefined,
    });

    const cleared = mapMqttLogToActivityLog(
      makeLog({ device: 'MOTION_SENSOR', action: 'MOTION_CLEAR' })
    );
    expect(cleared).toEqual({
      category: 'MOTION',
      level: 'INFO',
      translationKey: 'LOG_PIR_CLEAR',
      params: {},
      rawTopic: MQTT_TOPICS.LOGS,
      rawPayload: undefined,
    });
  });

  it('[LogMap][RFID] maps BOTH GRANTED (SUCCESS) and DENIED (ERROR) scans and rejects invalid tagLen', () => {
    const granted = mapMqttLogToActivityLog(
      makeLog({
        device: 'RFID_READER',
        action: 'RFID_TAG_DETECTED',
        success: true,
        data: { tagId: 'c44e0307', tagLen: 4 },
      })
    );
    expect(granted).toEqual({
      category: 'SECURITY',
      level: 'SUCCESS',
      translationKey: 'LOG_RFID_SCAN',
      params: { uid: 'C44E0307', res: 'GRANTED' },
      rawTopic: MQTT_TOPICS.LOGS,
      rawPayload: undefined,
    });

    const denied = mapMqttLogToActivityLog(
      makeLog({
        device: 'RFID_READER',
        action: 'RFID_TAG_DETECTED',
        success: false,
        data: { tagId: '04a1b2c3d4e5f6', tagLen: 7 },
      })
    );
    expect(denied).toEqual({
      category: 'SECURITY',
      level: 'ERROR',
      translationKey: 'LOG_RFID_SCAN',
      params: { uid: '04A1B2C3D4E5F6', res: 'DENIED' },
      rawTopic: MQTT_TOPICS.LOGS,
      rawPayload: undefined,
    });

    // Mismatched tagLen (8 instead of 4 bytes) fails closed -> null
    expect(
      mapMqttLogToActivityLog(
        makeLog({
          device: 'RFID_READER',
          action: 'RFID_TAG_DETECTED',
          data: { tagId: 'C44E0307', tagLen: 8 },
        })
      )
    ).toBeNull();
  });

  it('[LogMap][System] maps ONLINE/OFFLINE and fails closed on foreign device IDs or UNKNOWN device', () => {
    expect(
      mapMqttLogToActivityLog(makeLog({ device: 'SYSTEM', id: 0, action: 'ONLINE' }))
    ).toMatchObject({
      category: 'SYSTEM',
      level: 'SUCCESS',
      translationKey: 'LOG_ESP_ONLINE',
    });

    expect(
      mapMqttLogToActivityLog(makeLog({ device: 'SYSTEM', id: 0, action: 'OFFLINE' }))
    ).toMatchObject({
      category: 'SYSTEM',
      level: 'WARN',
      translationKey: 'LOG_ESP_OFFLINE',
    });

    expect(mapMqttLogToActivityLog(makeLog({ device: 'LIGHT', id: 2, action: 'ON' }))).toBeNull();
    expect(mapMqttLogToActivityLog(makeLog({ device: 'DOOR', id: 3, action: 'OPEN' }))).toBeNull();
    expect(
      mapMqttLogToActivityLog(makeLog({ device: 'UNKNOWN', id: 0, action: 'INVALID_JSON', success: false }))
    ).toBeNull();
  });

  it('[LogMap][Lifecycle] builds bilingual-safe drafts for commands, watchdog rollback/jam, ack, and broker events', () => {
    const drafts = [
      createCommandSentLog('LIGHT', 'ON', '{"device":"LIGHT","id":1,"action":"ON","data":{}}'),
      createCommandSentLog('DOOR', 'CLOSE', '{"device":"DOOR","id":1,"action":"CLOSE","data":{}}'),
      createLightRollbackLog('OFF'),
      createDoorJamLog(),
      createDoorJamResetLog('CLOSED'),
      createSecurityAckLog(),
      createBrokerStatusLog(true),
      createBrokerStatusLog(false),
    ];

    for (const draft of drafts) {
      expect(translations.vi[draft.translationKey]).toBeTypeOf('string');
      expect(translations.en[draft.translationKey]).toBeTypeOf('string');
      expect(formatTranslation(translations.vi[draft.translationKey], draft.params)).not.toContain('{');
      expect(formatTranslation(translations.en[draft.translationKey], draft.params)).not.toContain('{');
    }

    expect(drafts[0].rawTopic).toBe(MQTT_TOPICS.CMD);
    expect(drafts[1].rawTopic).toBe(MQTT_TOPICS.CMD);
    expect(drafts[3].level).toBe('ERROR');
    expect(drafts[5].category).toBe('SECURITY');
  });
});
