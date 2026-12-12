import {
  LightState,
  DoorState,
  MotionState,
  LightFsmState,
  DoorFsmState,
  AccessEventPayload,
  canTransitionLight,
  canTransitionDoor,
} from '@repo/contracts';

export type StateTransitionOrigin =
  | 'INIT'
  | 'MANUAL_CONFIRMED'
  | 'EXTERNAL_SYNC'
  | 'EXTERNAL_OVERRIDE'
  | 'ROLLBACK'
  | 'JAMMED'
  | 'JAM_RESET';

export interface DeviceStateModel {
  brokerConnected: boolean;
  esp32Online: boolean;
  canSendCommands: boolean;

  lightState: LightState;
  doorState: DoorState;
  motionState: MotionState;

  lightFsm: LightFsmState;
  doorFsm: DoorFsmState;

  lastLightOrigin: StateTransitionOrigin;
  lastLightChangedAt: number | null;
  lastDoorOrigin: StateTransitionOrigin;
  lastDoorChangedAt: number | null;
  doorOpenedAt: number | null;

  isSecurityAlert: boolean;
  lastAccessEvent: AccessEventPayload | null;
  systemAuditScore: number; // 0 - 100
}

export const INITIAL_DEVICE_STATE: DeviceStateModel = {
  brokerConnected: false,
  esp32Online: false,
  canSendCommands: false,

  lightState: 'OFF',
  doorState: 'CLOSED',
  motionState: 'CLEAR',

  lightFsm: 'OFF',
  doorFsm: 'CLOSED',

  lastLightOrigin: 'INIT',
  lastLightChangedAt: null,
  lastDoorOrigin: 'INIT',
  lastDoorChangedAt: null,
  doorOpenedAt: null,

  isSecurityAlert: false,
  lastAccessEvent: null,
  systemAuditScore: 0,
};

export type DeviceAction =
  | { type: 'BROKER_STATUS_CHANGED'; connected: boolean }
  | { type: 'ESP32_ONLINE_CHANGED'; online: boolean }
  | { type: 'LIGHT_CMD_SENT'; targetState: 'ON' | 'OFF' }
  | { type: 'LIGHT_STATE_RECEIVED'; state: LightState; timestampMs?: number; initiator?: 'SELF' | 'REMOTE' }
  | { type: 'LIGHT_ROLLBACK'; timestampMs?: number }
  | { type: 'DOOR_CMD_SENT'; targetState: 'OPEN' | 'CLOSE' }
  | { type: 'DOOR_STATE_RECEIVED'; state: DoorState; timestampMs?: number; initiator?: 'SELF' | 'REMOTE' }
  | { type: 'DOOR_ROLLBACK'; timestampMs?: number }
  | { type: 'DOOR_JAMMED'; timestampMs?: number; force?: boolean }
  | { type: 'DOOR_JAM_RESET'; timestampMs?: number }
  | { type: 'MOTION_STATE_RECEIVED'; state: MotionState }
  | { type: 'ACCESS_EVENT_RECEIVED'; event: AccessEventPayload }
  | { type: 'RESOLVE_SECURITY_ALERT' };

export function deviceStateReducer(
  state: DeviceStateModel,
  action: DeviceAction
): DeviceStateModel {
  switch (action.type) {
    case 'BROKER_STATUS_CHANGED': {
      const brokerConnected = action.connected;
      const canSend = brokerConnected && state.esp32Online;
      const lightFsm: LightFsmState =
        !brokerConnected && (state.lightFsm === 'PENDING_ON' || state.lightFsm === 'PENDING_OFF')
          ? state.lightState
          : state.lightFsm;
      const doorFsm: DoorFsmState =
        !brokerConnected && (state.doorFsm === 'PENDING_OPEN' || state.doorFsm === 'PENDING_CLOSE')
          ? state.doorState
          : state.doorFsm;
      return {
        ...state,
        brokerConnected,
        canSendCommands: canSend,
        lightFsm,
        doorFsm,
        doorOpenedAt: brokerConnected ? state.doorOpenedAt : null,
        systemAuditScore: calculateAuditScore(
          brokerConnected,
          state.esp32Online,
          state.isSecurityAlert
        ),
      };
    }

    case 'ESP32_ONLINE_CHANGED': {
      const esp32Online = action.online;
      const canSend = state.brokerConnected && esp32Online;
      const lightFsm: LightFsmState =
        !esp32Online && (state.lightFsm === 'PENDING_ON' || state.lightFsm === 'PENDING_OFF')
          ? state.lightState
          : state.lightFsm;
      const doorFsm: DoorFsmState =
        !esp32Online && (state.doorFsm === 'PENDING_OPEN' || state.doorFsm === 'PENDING_CLOSE')
          ? state.doorState
          : state.doorFsm;
      return {
        ...state,
        esp32Online,
        canSendCommands: canSend,
        lightFsm,
        doorFsm,
        doorOpenedAt: esp32Online ? state.doorOpenedAt : null,
        systemAuditScore: calculateAuditScore(
          state.brokerConnected,
          esp32Online,
          state.isSecurityAlert
        ),
      };
    }

    case 'LIGHT_CMD_SENT': {
      if (!state.canSendCommands) return state; // Device Guard
      const nextFsm: LightFsmState = action.targetState === 'ON' ? 'PENDING_ON' : 'PENDING_OFF';
      if (!canTransitionLight(state.lightFsm, nextFsm)) return state;
      return { ...state, lightFsm: nextFsm };
    }

    case 'LIGHT_STATE_RECEIVED': {
      const nextFsm: LightFsmState = action.state === 'ON' ? 'ON' : 'OFF';
      const nowMs = action.timestampMs ?? Date.now();
      const wasPendingOn = state.lightFsm === 'PENDING_ON';
      const wasPendingOff = state.lightFsm === 'PENDING_OFF';

      let lastLightOrigin = state.lastLightOrigin;
      let lastLightChangedAt = state.lastLightChangedAt;

      if ((wasPendingOn && action.state === 'ON') || (wasPendingOff && action.state === 'OFF')) {
        lastLightOrigin = action.initiator === 'REMOTE' ? 'EXTERNAL_SYNC' : 'MANUAL_CONFIRMED';
        lastLightChangedAt = nowMs;
      } else if (wasPendingOn || wasPendingOff) {
        lastLightOrigin = action.initiator === 'REMOTE' ? 'EXTERNAL_SYNC' : 'EXTERNAL_OVERRIDE';
        lastLightChangedAt = nowMs;
      } else if (state.lightState !== action.state) {
        lastLightOrigin = 'EXTERNAL_SYNC';
        lastLightChangedAt = nowMs;
      }

      return {
        ...state,
        lightState: action.state,
        lightFsm: nextFsm,
        lastLightOrigin,
        lastLightChangedAt,
      };
    }

    case 'LIGHT_ROLLBACK': {
      // Rollback to last verified state
      const rollbackFsm: LightFsmState = state.lightState === 'ON' ? 'ON' : 'OFF';
      return {
        ...state,
        lightFsm: rollbackFsm,
        lastLightOrigin: 'ROLLBACK',
        lastLightChangedAt: action.timestampMs ?? Date.now(),
      };
    }

    case 'DOOR_CMD_SENT': {
      if (!state.canSendCommands) return state; // Device Guard
      const nextFsm: DoorFsmState =
        action.targetState === 'OPEN' ? 'PENDING_OPEN' : 'PENDING_CLOSE';
      if (!canTransitionDoor(state.doorFsm, nextFsm)) return state;
      return { ...state, doorFsm: nextFsm };
    }

    case 'DOOR_STATE_RECEIVED': {
      const nextFsm: DoorFsmState = action.state === 'OPEN' ? 'OPEN' : 'CLOSED';
      const nowMs = action.timestampMs ?? Date.now();
      const wasPendingOpen = state.doorFsm === 'PENDING_OPEN';
      const wasPendingClose = state.doorFsm === 'PENDING_CLOSE';

      let lastDoorOrigin = state.lastDoorOrigin;
      let lastDoorChangedAt = state.lastDoorChangedAt;

      if (
        (wasPendingOpen && action.state === 'OPEN') ||
        (wasPendingClose && action.state === 'CLOSED')
      ) {
        lastDoorOrigin = action.initiator === 'REMOTE' ? 'EXTERNAL_SYNC' : 'MANUAL_CONFIRMED';
        lastDoorChangedAt = nowMs;
      } else if (wasPendingOpen || wasPendingClose) {
        lastDoorOrigin = action.initiator === 'REMOTE' ? 'EXTERNAL_SYNC' : 'EXTERNAL_OVERRIDE';
        lastDoorChangedAt = nowMs;
      } else if (state.doorState !== action.state) {
        lastDoorOrigin = 'EXTERNAL_SYNC';
        lastDoorChangedAt = nowMs;
      }

      const doorOpenedAt =
        action.state === 'OPEN' ? (state.doorOpenedAt ?? nowMs) : null;

      return {
        ...state,
        doorState: action.state,
        doorFsm: nextFsm,
        lastDoorOrigin,
        lastDoorChangedAt,
        doorOpenedAt,
      };
    }

    case 'DOOR_ROLLBACK': {
      // Roll back ONLY pending door commands; never clear a physical JAMMED state implicitly.
      if (state.doorFsm !== 'PENDING_OPEN' && state.doorFsm !== 'PENDING_CLOSE') return state;
      return {
        ...state,
        doorFsm: state.doorState,
        lastDoorOrigin: 'ROLLBACK',
        lastDoorChangedAt: action.timestampMs ?? Date.now(),
      };
    }

    case 'DOOR_JAMMED': {
      // Watchdog only means "jammed" if the door is still waiting for confirmation;
      // a late timer after the ESP32 already confirmed OPEN/CLOSED is ignored.
      // Cold-Join / cross-tab peer hydration passes `force: true` to reflect an active jam.
      if (!action.force && state.doorFsm !== 'PENDING_OPEN' && state.doorFsm !== 'PENDING_CLOSE') {
        return state;
      }
      return {
        ...state,
        doorFsm: 'JAMMED',
        lastDoorOrigin: 'JAMMED',
        lastDoorChangedAt: action.timestampMs ?? Date.now(),
      };
    }

    case 'DOOR_JAM_RESET': {
      const resetFsm: DoorFsmState = state.doorState === 'OPEN' ? 'OPEN' : 'CLOSED';
      return {
        ...state,
        doorFsm: resetFsm,
        lastDoorOrigin: 'JAM_RESET',
        lastDoorChangedAt: action.timestampMs ?? Date.now(),
      };
    }

    case 'MOTION_STATE_RECEIVED': {
      return { ...state, motionState: action.state };
    }

    case 'ACCESS_EVENT_RECEIVED': {
      const isDenied = action.event.result === 'DENIED';
      const isAlert = state.isSecurityAlert || isDenied;
      return {
        ...state,
        lastAccessEvent: action.event,
        isSecurityAlert: isAlert,
        systemAuditScore: calculateAuditScore(state.brokerConnected, state.esp32Online, isAlert),
      };
    }

    case 'RESOLVE_SECURITY_ALERT': {
      return {
        ...state,
        isSecurityAlert: false,
        systemAuditScore: calculateAuditScore(state.brokerConnected, state.esp32Online, false),
      };
    }

    default:
      return state;
  }
}

function calculateAuditScore(broker: boolean, esp32: boolean, alert: boolean): number {
  if (!broker || !esp32) return 0;
  if (alert) return 40;
  return 100;
}

/**
 * Keeps a mutable `stateRef.current` synchronously synchronized with `deviceStateReducer`
 * before React flushes batched `useReducer` renders, preventing fast localhost MQTT replies
 * (< 5ms) from misclassifying `PENDING_*` manual commands as `EXTERNAL_SYNC`.
 */
export function createSyncDeviceDispatch(
  stateRef: { current: DeviceStateModel },
  reactDispatch: (action: DeviceAction) => void
): (action: DeviceAction) => void {
  return (action: DeviceAction) => {
    stateRef.current = deviceStateReducer(stateRef.current, action);
    reactDispatch(action);
  };
}
