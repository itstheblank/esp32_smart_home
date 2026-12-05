/**
 * Server Log Mapper — maps `GET /api/logs` dicts (server/services/mqtt_service.py
 * shape: { time, ts?, topic, device, id, action, success, data, raw }) into
 * `StructuredLogEvent` records and merges them with the local ring buffer.
 *
 * Pure module (type-only imports of the client) so it is testable in Vitest
 * without React or network access.
 */
import { LogCategory, LogLevel, StructuredLogEvent } from '@repo/contracts';
import { ServerLogEntry } from './serverApiClient';

/** In-memory combined display cap (local AsyncStorage cache stays at 50). */
export const SERVER_COMBINED_LOG_CAP = 200;
/** Default page size for the startup history fetch (`GET /api/logs?limit=`). */
export const SERVER_HISTORY_FETCH_LIMIT = 150;
const MAX_RAW_PARAM_LENGTH = 120;
const TIME_FORMAT_PATTERN = /^\d{2}:\d{2}:\d{2}$/;

function truncate(value: string): string {
  return value.length > MAX_RAW_PARAM_LENGTH ? `${value.slice(0, MAX_RAW_PARAM_LENGTH)}…` : value;
}

function resolveTimeFormatted(entry: ServerLogEntry): string {
  if (entry.time && TIME_FORMAT_PATTERN.test(entry.time)) return entry.time;
  if (typeof entry.ts === 'number' && Number.isFinite(entry.ts)) {
    return new Date(entry.ts * 1000).toTimeString().split(' ')[0] ?? '00:00:00';
  }
  return new Date().toTimeString().split(' ')[0] ?? '00:00:00';
}

function resolveTimestamp(entry: ServerLogEntry): string {
  if (typeof entry.ts === 'number' && Number.isFinite(entry.ts)) {
    return new Date(entry.ts * 1000).toISOString();
  }
  return new Date().toISOString();
}

function resolveDataString(entry: ServerLogEntry, key: string): string {
  const value = entry.data?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Stable dedupe fingerprint shared by live logs and server history entries:
 * device + translationKey + HH:mm:ss time + first param value.
 */
export function eventDedupeKey(event: StructuredLogEvent): string {
  const firstParam = Object.values(event.params ?? {})[0];
  return [event.category, event.translationKey, event.timeFormatted, firstParam ?? ''].join('|');
}

/**
 * Maps one server log dict into a `StructuredLogEvent`. Unknown devices /
 * actions (including rule notifications on `smarthome/rules`) fall back to a
 * generic SYSTEM event instead of crashing.
 */
export function mapServerLogEntry(entry: ServerLogEntry, index = 0): StructuredLogEvent {
  const device = String(entry.device ?? '')
    .trim()
    .toUpperCase();
  const action = String(entry.action ?? '')
    .trim()
    .toUpperCase();
  const success = entry.success !== false;

  let category: LogCategory = 'SYSTEM';
  let level: LogLevel = 'INFO';
  let translationKey = 'LOG_SERVER_EVENT';
  let params: Record<string, string | number> = {};

  switch (device) {
    case 'LIGHT':
      if (action === 'ON' || action === 'OFF') {
        category = 'LIGHT';
        translationKey = 'LOG_LIGHT_STATE';
        params = { state: action };
      }
      break;

    case 'DOOR':
      category = 'DOOR';
      if (!success) {
        level = 'ERROR';
        translationKey = 'LOG_DOOR_SERVO_JAM';
      } else if (action === 'OPEN') {
        translationKey = 'LOG_DOOR_STATE';
        params = { state: 'OPEN' };
      } else if (action === 'CLOSE' || action === 'CLOSED') {
        translationKey = 'LOG_DOOR_STATE';
        params = { state: 'CLOSED' };
      }
      break;

    case 'MOTION_SENSOR':
      category = 'MOTION';
      if (action === 'MOTION_DETECTED') {
        translationKey = 'LOG_PIR_MOTION';
      } else if (action === 'MOTION_CLEAR') {
        translationKey = 'LOG_PIR_CLEAR';
      }
      break;

    case 'RFID_READER':
      if (action === 'RFID_TAG_DETECTED') {
        category = 'SECURITY';
        const uid = resolveDataString(entry, 'tagId').toUpperCase();
        const result = resolveDataString(entry, 'result').toUpperCase();
        const granted = result ? result === 'GRANTED' : success;
        level = granted ? 'INFO' : 'ERROR';
        translationKey = 'LOG_RFID_SCAN';
        params = { uid: uid || '--------', res: granted ? 'GRANTED' : 'DENIED' };
      }
      break;

    case 'SYSTEM':
      if (action === 'ONLINE') {
        translationKey = 'LOG_ESP_ONLINE';
      } else if (action === 'OFFLINE') {
        level = 'WARN';
        translationKey = 'LOG_ESP_OFFLINE';
      } else if (action === 'RULE_FIRED' || entry.topic === 'smarthome/rules') {
        translationKey = 'LOG_RULE_FIRED';
        params = {
          rule: resolveDataString(entry, 'rule'),
          message: truncate(resolveDataString(entry, 'message')),
        };
      }
      break;

    default:
      break;
  }

  if (translationKey === 'LOG_SERVER_EVENT') {
    const fallbackRaw =
      entry.raw && entry.raw.trim() ? entry.raw : `${device || 'UNKNOWN'} ${action}`.trim();
    params = { raw: truncate(fallbackRaw) };
  }

  const timeFormatted = resolveTimeFormatted(entry);
  return {
    id: `srv_${timeFormatted}_${device}_${action}_${index}`,
    timestamp: resolveTimestamp(entry),
    timeFormatted,
    category,
    level,
    translationKey,
    params,
    rawTopic: entry.topic,
    rawPayload: entry.raw,
  };
}

/**
 * Merges fetched server history into the existing (newest-first) local log
 * list: dedupes against live entries via {@link eventDedupeKey}, keeps the
 * newest-first ordering (local live logs first, then server history), and
 * caps the combined in-memory list at {@link SERVER_COMBINED_LOG_CAP}.
 */
export function mergeServerHistory(
  serverEntries: ServerLogEntry[],
  existingLogs: StructuredLogEvent[],
  cap: number = SERVER_COMBINED_LOG_CAP
): StructuredLogEvent[] {
  const seen = new Set<string>();
  const merged: StructuredLogEvent[] = [];

  const pushUnique = (event: StructuredLogEvent) => {
    const key = eventDedupeKey(event);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(event);
  };

  existingLogs.forEach(pushUnique);
  serverEntries.forEach((entry, index) => pushUnique(mapServerLogEntry(entry, index)));

  if (merged.length > cap) merged.length = cap;
  return merged;
}
