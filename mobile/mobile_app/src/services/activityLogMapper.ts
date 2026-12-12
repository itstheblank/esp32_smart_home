import {
  DEFAULT_DEVICE_IDS,
  MQTT_TOPICS,
  type CommandableDevice,
  type DoorState,
  type LightState,
  type LogCategory,
  type LogLevel,
  type MqttLogPayload,
} from '@repo/contracts';
import { RfidLogDataSchema } from '@repo/validators';
import type { TranslationKey } from '../constants/translations';

export interface ActivityLogDraft {
  category: LogCategory;
  level: LogLevel;
  translationKey: TranslationKey;
  params: Record<string, string | number>;
  rawTopic?: string;
  rawPayload?: string;
}

/**
 * Pure mapper translating a validated `smarthome/logs` payload (contract v2.0.0)
 * into a key-based structured log entry for ActivityLogScreen.
 * Returns null (fail-closed) for unknown devices, foreign hardware IDs, or invalid RFID data.
 */
export function mapMqttLogToActivityLog(
  log: MqttLogPayload,
  rawPayload?: string
): ActivityLogDraft | null {
  switch (log.device) {
    case 'SYSTEM':
      if (log.action === 'ONLINE') {
        return {
          category: 'SYSTEM',
          level: 'SUCCESS',
          translationKey: 'LOG_ESP_ONLINE',
          params: {},
          rawTopic: MQTT_TOPICS.LOGS,
          rawPayload,
        };
      }
      if (log.action === 'OFFLINE') {
        return {
          category: 'SYSTEM',
          level: 'WARN',
          translationKey: 'LOG_ESP_OFFLINE',
          params: {},
          rawTopic: MQTT_TOPICS.LOGS,
          rawPayload,
        };
      }
      return null;

    case 'LIGHT':
      if (log.id !== DEFAULT_DEVICE_IDS.LIGHT) return null;
      if (!log.success) {
        return {
          category: 'LIGHT',
          level: 'WARN',
          translationKey: 'LOG_CMD_REJECTED',
          params: { device: 'LIGHT', action: log.action },
          rawTopic: MQTT_TOPICS.LOGS,
          rawPayload,
        };
      }
      if (log.action === 'ON' || log.action === 'OFF') {
        return {
          category: 'LIGHT',
          level: 'INFO',
          translationKey: 'LOG_LIGHT_STATE',
          params: { state: log.action },
          rawTopic: MQTT_TOPICS.LOGS,
          rawPayload,
        };
      }
      return null;

    case 'DOOR':
      if (log.id !== DEFAULT_DEVICE_IDS.DOOR) return null;
      if (!log.success) {
        return {
          category: 'DOOR',
          level: 'WARN',
          translationKey: 'LOG_CMD_REJECTED',
          params: { device: 'DOOR', action: log.action },
          rawTopic: MQTT_TOPICS.LOGS,
          rawPayload,
        };
      }
      if (log.action === 'OPEN') {
        return {
          category: 'DOOR',
          level: 'INFO',
          translationKey: 'LOG_DOOR_STATE',
          params: { state: 'OPEN' },
          rawTopic: MQTT_TOPICS.LOGS,
          rawPayload,
        };
      }
      if (log.action === 'CLOSE' || log.action === 'CLOSED') {
        return {
          category: 'DOOR',
          level: 'INFO',
          translationKey: 'LOG_DOOR_STATE',
          params: { state: 'CLOSED' },
          rawTopic: MQTT_TOPICS.LOGS,
          rawPayload,
        };
      }
      return null;

    case 'MOTION_SENSOR':
      if (log.id !== DEFAULT_DEVICE_IDS.MOTION_SENSOR) return null;
      if (log.action === 'MOTION_DETECTED') {
        return {
          category: 'MOTION',
          level: 'WARN',
          translationKey: 'LOG_PIR_MOTION',
          params: {},
          rawTopic: MQTT_TOPICS.LOGS,
          rawPayload,
        };
      }
      if (log.action === 'MOTION_CLEAR') {
        return {
          category: 'MOTION',
          level: 'INFO',
          translationKey: 'LOG_PIR_CLEAR',
          params: {},
          rawTopic: MQTT_TOPICS.LOGS,
          rawPayload,
        };
      }
      return null;

    case 'RFID_READER': {
      if (log.id !== DEFAULT_DEVICE_IDS.RFID_READER) return null;
      if (log.action !== 'RFID_TAG_DETECTED') return null;
      const parsed = RfidLogDataSchema.safeParse(log.data);
      if (!parsed.success) return null;
      const result = log.success ? 'GRANTED' : 'DENIED';
      return {
        category: 'SECURITY',
        level: log.success ? 'SUCCESS' : 'ERROR',
        translationKey: 'LOG_RFID_SCAN',
        params: { uid: parsed.data.tagId, res: result },
        rawTopic: MQTT_TOPICS.LOGS,
        rawPayload,
      };
    }

    default:
      return null;
  }
}

export function createCommandSentLog(
  device: CommandableDevice,
  action: string,
  rawPayload: string
): ActivityLogDraft {
  return {
    category: device,
    level: 'INFO',
    translationKey: device === 'LIGHT' ? 'LOG_LIGHT_CMD' : 'LOG_DOOR_CMD',
    params: { state: action },
    rawTopic: MQTT_TOPICS.CMD,
    rawPayload,
  };
}

export function createLightRollbackLog(confirmedState: LightState): ActivityLogDraft {
  return {
    category: 'LIGHT',
    level: 'WARN',
    translationKey: 'LOG_LIGHT_ROLLBACK',
    params: { state: confirmedState },
  };
}

export function createDoorJamLog(): ActivityLogDraft {
  return {
    category: 'DOOR',
    level: 'ERROR',
    translationKey: 'LOG_DOOR_SERVO_JAM',
    params: {},
  };
}

export function createDoorJamResetLog(confirmedState: DoorState): ActivityLogDraft {
  return {
    category: 'DOOR',
    level: 'INFO',
    translationKey: 'LOG_DOOR_JAM_RESET',
    params: { state: confirmedState },
  };
}

export function createSecurityAckLog(): ActivityLogDraft {
  return {
    category: 'SECURITY',
    level: 'SUCCESS',
    translationKey: 'LOG_SECURITY_ACK',
    params: {},
  };
}

export function createBrokerStatusLog(connected: boolean): ActivityLogDraft {
  return {
    category: 'SYSTEM',
    level: connected ? 'SUCCESS' : 'WARN',
    translationKey: connected ? 'LOG_BROKER_CONNECTED' : 'LOG_BROKER_DISCONNECTED',
    params: {},
  };
}

export function createCommandBlockedLog(
  device: CommandableDevice,
  reason: 'BROKER_DOWN' | 'ESP32_OFFLINE'
): ActivityLogDraft {
  return {
    category: device,
    level: 'WARN',
    translationKey: 'LOG_CMD_BLOCKED_OFFLINE',
    params: { reason: reason === 'BROKER_DOWN' ? 'Broker OFFLINE' : 'ESP32 OFFLINE' },
  };
}

export function createDoorLeftOpenLog(seconds: number): ActivityLogDraft {
  return {
    category: 'DOOR',
    level: 'WARN',
    translationKey: 'LOG_DOOR_LEFT_OPEN',
    params: { sec: seconds },
  };
}

export function createLightRetryLog(targetState: LightState): ActivityLogDraft {
  return {
    category: 'LIGHT',
    level: 'INFO',
    translationKey: 'LOG_LIGHT_RETRY',
    params: { state: targetState },
  };
}

export function createExternalOverrideLog(
  device: CommandableDevice,
  confirmedState: string
): ActivityLogDraft {
  return {
    category: device,
    level: 'WARN',
    translationKey: 'LOG_EXTERNAL_OVERRIDE',
    params: { device, state: confirmedState },
  };
}

export function createColdJoinSyncLog(
  espOnline: boolean,
  lightState: LightState,
  doorState: DoorState
): ActivityLogDraft {
  return {
    category: 'SYSTEM',
    level: 'INFO',
    translationKey: 'LOG_COLD_JOIN_SYNC',
    params: {
      esp: espOnline ? 'ONLINE' : 'OFFLINE',
      light: lightState,
      door: doorState,
    },
  };
}
