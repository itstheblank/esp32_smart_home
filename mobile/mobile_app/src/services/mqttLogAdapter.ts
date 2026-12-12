/**
 * MQTT Log Adapter — contract v2.0.0 (docs/contracts/mqtt-contract.md)
 *
 * Bridges firmware checkpoint 1 wire JSON and the mobile device state machine:
 *   - buildCommandPayload(): builds & validates JSON command for `smarthome/cmd`
 *   - parseLogPayload():     fail-closed JSON parser delegating to `@repo/validators`
 *   - mapLogToActions():     maps 1 validated log into DeviceAction[] for reducer
 *
 * Pure TypeScript module (no React/MQTT I/O) testable directly in Vitest Node.
 */
import {
  DEFAULT_DEVICE_IDS,
  type LightState,
  type DoorState,
  type MotionState,
  type AccessEventPayload,
  type CommandableDevice,
  type MqttCommandPayload,
  type MqttLogPayload,
} from '@repo/contracts';
import {
  parseMqttCommandPayload,
  parseMqttLogPayload,
  RfidLogDataSchema,
} from '@repo/validators';

export type LogDerivedAction =
  | { type: 'ESP32_ONLINE_CHANGED'; online: boolean }
  | { type: 'LIGHT_STATE_RECEIVED'; state: LightState }
  | { type: 'LIGHT_ROLLBACK' }
  | { type: 'DOOR_STATE_RECEIVED'; state: DoorState }
  | { type: 'DOOR_ROLLBACK' }
  | { type: 'DOOR_JAM_RESET' }
  | { type: 'MOTION_STATE_RECEIVED'; state: MotionState }
  | { type: 'ACCESS_EVENT_RECEIVED'; event: AccessEventPayload };

const KNOWN_HARDWARE_DEVICES = new Set(['LIGHT', 'DOOR', 'MOTION_SENSOR', 'RFID_READER']);

/** JSON command for `smarthome/cmd`, validated fail-closed via `@repo/validators`. */
export function buildCommandPayload(
  device: CommandableDevice,
  action: string,
  id: number = DEFAULT_DEVICE_IDS[device],
  data: Record<string, unknown> = {}
): string {
  const payload: MqttCommandPayload = { device, id, action, data };
  const serialized = JSON.stringify(payload);
  const validation = parseMqttCommandPayload(serialized);
  if (!validation.success) {
    throw new Error(`Invalid MQTT command payload: ${validation.error}`);
  }
  return serialized;
}

/** Parse + validate a `smarthome/logs` message fail-closed via `@repo/validators`. */
export function parseLogPayload(raw: string): MqttLogPayload | null {
  const result = parseMqttLogPayload(raw);
  return result.success && result.data ? result.data : null;
}

/** Translate one firmware log into reducer actions (empty for unknown/off-unit logs). */
export function mapLogToActions(log: MqttLogPayload): LogDerivedAction[] {
  if (log.device === 'SYSTEM') {
    if (log.action === 'ONLINE') return [{ type: 'ESP32_ONLINE_CHANGED', online: true }];
    if (log.action === 'OFFLINE') return [{ type: 'ESP32_ONLINE_CHANGED', online: false }];
    return [];
  }

  // `ONLINE` is not retained: any known hardware log proves the ESP32 is alive.
  const actions: LogDerivedAction[] = [];
  if (KNOWN_HARDWARE_DEVICES.has(log.device)) {
    actions.push({ type: 'ESP32_ONLINE_CHANGED', online: true });
  }

  switch (log.device) {
    case 'LIGHT':
      if (log.id !== DEFAULT_DEVICE_IDS.LIGHT) break;
      if (!log.success) {
        actions.push({ type: 'LIGHT_ROLLBACK' });
      } else if (log.action === 'ON' || log.action === 'OFF') {
        actions.push({ type: 'LIGHT_STATE_RECEIVED', state: log.action });
      }
      break;

    case 'DOOR':
      if (log.id !== DEFAULT_DEVICE_IDS.DOOR) break;
      if (!log.success) {
        actions.push({ type: 'DOOR_ROLLBACK' });
      } else if (log.action === 'OPEN') {
        actions.push({ type: 'DOOR_STATE_RECEIVED', state: 'OPEN' });
      } else if (log.action === 'CLOSE' || log.action === 'CLOSED') {
        actions.push({ type: 'DOOR_STATE_RECEIVED', state: 'CLOSED' });
      }
      break;

    case 'MOTION_SENSOR':
      if (log.id !== DEFAULT_DEVICE_IDS.MOTION_SENSOR) break;
      if (log.action === 'MOTION_DETECTED') {
        actions.push({ type: 'MOTION_STATE_RECEIVED', state: 'DETECTED' });
      } else if (log.action === 'MOTION_CLEAR') {
        actions.push({ type: 'MOTION_STATE_RECEIVED', state: 'CLEAR' });
      }
      break;

    case 'RFID_READER': {
      if (log.id !== DEFAULT_DEVICE_IDS.RFID_READER) break;
      if (log.action !== 'RFID_TAG_DETECTED') break;
      const rfidParsed = RfidLogDataSchema.safeParse(log.data);
      if (rfidParsed.success) {
        actions.push({
          type: 'ACCESS_EVENT_RECEIVED',
          event: {
            uid: rfidParsed.data.tagId,
            result: log.success ? 'GRANTED' : 'DENIED',
          },
        });
      }
      break;
    }

    default:
      break;
  }
  return actions;
}
