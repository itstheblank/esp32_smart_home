import { describe, it, expect } from 'vitest';
import { deviceStateReducer, INITIAL_DEVICE_STATE, DeviceStateModel } from '../deviceStateMachine';

const onlineState = (overrides: Partial<DeviceStateModel> = {}): DeviceStateModel => ({
  ...INITIAL_DEVICE_STATE,
  brokerConnected: true,
  esp32Online: true,
  canSendCommands: true,
  systemAuditScore: 100,
  ...overrides,
});

describe('Device State Machine & Dual-Layer Guard Reducer', () => {
  it('[FSM][Guard] blocks commands until BOTH broker and ESP32 are online', () => {
    let state = INITIAL_DEVICE_STATE;
    expect(state.canSendCommands).toBe(false);

    state = deviceStateReducer(state, { type: 'LIGHT_CMD_SENT', targetState: 'ON' });
    expect(state.lightFsm).toBe('OFF');

    state = deviceStateReducer(state, { type: 'BROKER_STATUS_CHANGED', connected: true });
    expect(state.canSendCommands).toBe(false);
    state = deviceStateReducer(state, { type: 'LIGHT_CMD_SENT', targetState: 'ON' });
    expect(state.lightFsm).toBe('OFF');

    state = deviceStateReducer(state, { type: 'ESP32_ONLINE_CHANGED', online: true });
    expect(state.canSendCommands).toBe(true);
    expect(state.systemAuditScore).toBe(100);

    state = deviceStateReducer(state, { type: 'LIGHT_CMD_SENT', targetState: 'ON' });
    expect(state.lightFsm).toBe('PENDING_ON');
  });

  it('[FSM][Light] completes full ON/OFF lifecycle and rolls back on timeout/rejection', () => {
    let state = onlineState();

    state = deviceStateReducer(state, { type: 'LIGHT_CMD_SENT', targetState: 'ON' });
    expect(state.lightFsm).toBe('PENDING_ON');

    state = deviceStateReducer(state, { type: 'LIGHT_ROLLBACK' });
    expect(state.lightFsm).toBe('OFF');
    expect(state.lightState).toBe('OFF');

    state = deviceStateReducer(state, { type: 'LIGHT_CMD_SENT', targetState: 'ON' });
    state = deviceStateReducer(state, { type: 'LIGHT_STATE_RECEIVED', state: 'ON' });
    expect(state.lightFsm).toBe('ON');
    expect(state.lightState).toBe('ON');

    state = deviceStateReducer(state, { type: 'LIGHT_CMD_SENT', targetState: 'OFF' });
    expect(state.lightFsm).toBe('PENDING_OFF');

    state = deviceStateReducer(state, { type: 'LIGHT_ROLLBACK' });
    expect(state.lightFsm).toBe('ON');
    expect(state.lightState).toBe('ON');
  });

  it('[FSM][Door] distinguishes DOOR_ROLLBACK from explicit DOOR_JAM_RESET (jam preserved on rejection)', () => {
    // 1. Pending command rolls back cleanly on DOOR_ROLLBACK
    let state = onlineState({ doorState: 'CLOSED', doorFsm: 'PENDING_OPEN' });
    state = deviceStateReducer(state, { type: 'DOOR_ROLLBACK' });
    expect(state.doorFsm).toBe('CLOSED');
    expect(state.doorState).toBe('CLOSED');

    // 2. Pending -> JAMMED on timeout; DOOR_ROLLBACK MUST NOT clear JAMMED
    state = onlineState({ doorState: 'CLOSED', doorFsm: 'PENDING_OPEN' });
    state = deviceStateReducer(state, { type: 'DOOR_JAMMED' });
    expect(state.doorFsm).toBe('JAMMED');

    state = deviceStateReducer(state, { type: 'DOOR_ROLLBACK' });
    expect(state.doorFsm).toBe('JAMMED');

    // 3. Only explicit DOOR_JAM_RESET restores verified state
    state = deviceStateReducer(state, { type: 'DOOR_JAM_RESET' });
    expect(state.doorFsm).toBe('CLOSED');
  });

  it('[FSM][Door] ignores late DOOR_JAMMED once door state is already confirmed', () => {
    const confirmedOpen = onlineState({ doorState: 'OPEN', doorFsm: 'OPEN' });
    expect(deviceStateReducer(confirmedOpen, { type: 'DOOR_JAMMED' }).doorFsm).toBe('OPEN');
  });

  it('[FSM][Disconnect] Broker disconnect disables commands and rolls back pending FSM states without clearing JAMMED', () => {
    const pendingBoth = onlineState({
      lightState: 'OFF',
      lightFsm: 'PENDING_ON',
      doorState: 'OPEN',
      doorFsm: 'PENDING_CLOSE',
    });

    const disconnected = deviceStateReducer(pendingBoth, {
      type: 'BROKER_STATUS_CHANGED',
      connected: false,
    });
    expect(disconnected.brokerConnected).toBe(false);
    expect(disconnected.canSendCommands).toBe(false);
    expect(disconnected.lightFsm).toBe('OFF');
    expect(disconnected.doorFsm).toBe('OPEN');
    expect(disconnected.systemAuditScore).toBe(0);

    // Physical JAMMED state survives broker disconnect until manually reset
    const jammed = onlineState({ doorState: 'CLOSED', doorFsm: 'JAMMED' });
    const jammedOffline = deviceStateReducer(jammed, {
      type: 'BROKER_STATUS_CHANGED',
      connected: false,
    });
    expect(jammedOffline.doorFsm).toBe('JAMMED');
  });

  it('[FSM][Security] triggers Security Alert on DENIED RFID scan and restores score when resolved', () => {
    let state = onlineState();

    state = deviceStateReducer(state, {
      type: 'ACCESS_EVENT_RECEIVED',
      event: { uid: 'C44E0307', result: 'GRANTED' },
    });
    expect(state.isSecurityAlert).toBe(false);
    expect(state.systemAuditScore).toBe(100);

    state = deviceStateReducer(state, {
      type: 'ACCESS_EVENT_RECEIVED',
      event: { uid: '99AABBCC', result: 'DENIED' },
    });
    expect(state.isSecurityAlert).toBe(true);
    expect(state.systemAuditScore).toBe(40);

    state = deviceStateReducer(state, { type: 'RESOLVE_SECURITY_ALERT' });
    expect(state.isSecurityAlert).toBe(false);
    expect(state.systemAuditScore).toBe(100);
  });

  it('[FSM][Origin] distinguishes MANUAL_CONFIRMED, EXTERNAL_SYNC, EXTERNAL_OVERRIDE, and silent NOOP', () => {
    let state = onlineState({ lightState: 'OFF', lightFsm: 'OFF' });

    // 1. Duplicate idle telemetry (OFF -> OFF) is a NOOP and keeps INIT origin
    state = deviceStateReducer(state, { type: 'LIGHT_STATE_RECEIVED', state: 'OFF', timestampMs: 1000 });
    expect(state.lastLightOrigin).toBe('INIT');
    expect(state.lastLightChangedAt).toBeNull();

    // 2. External rule turns light ON while idle -> EXTERNAL_SYNC
    state = deviceStateReducer(state, { type: 'LIGHT_STATE_RECEIVED', state: 'ON', timestampMs: 2000 });
    expect(state.lastLightOrigin).toBe('EXTERNAL_SYNC');
    expect(state.lastLightChangedAt).toBe(2000);

    // 3. Manual OFF confirmed -> MANUAL_CONFIRMED
    state = deviceStateReducer(state, { type: 'LIGHT_CMD_SENT', targetState: 'OFF' });
    state = deviceStateReducer(state, { type: 'LIGHT_STATE_RECEIVED', state: 'OFF', timestampMs: 3000 });
    expect(state.lastLightOrigin).toBe('MANUAL_CONFIRMED');
    expect(state.lastLightChangedAt).toBe(3000);

    // 4. Manual ON overridden by opposite OFF telemetry -> EXTERNAL_OVERRIDE
    state = deviceStateReducer(state, { type: 'LIGHT_CMD_SENT', targetState: 'ON' });
    state = deviceStateReducer(state, { type: 'LIGHT_STATE_RECEIVED', state: 'OFF', timestampMs: 4000 });
    expect(state.lightFsm).toBe('OFF');
    expect(state.lastLightOrigin).toBe('EXTERNAL_OVERRIDE');
    expect(state.lastLightChangedAt).toBe(4000);
  });

  it('[FSM][DoorOpenTimer] sets doorOpenedAt on OPEN, preserves it on duplicate OPEN, and clears on CLOSED or offline', () => {
    let state = onlineState({ doorState: 'CLOSED', doorFsm: 'CLOSED' });
    expect(state.doorOpenedAt).toBeNull();

    state = deviceStateReducer(state, { type: 'DOOR_STATE_RECEIVED', state: 'OPEN', timestampMs: 10_000 });
    expect(state.doorOpenedAt).toBe(10_000);

    // Duplicate OPEN telemetry must NOT reset doorOpenedAt
    state = deviceStateReducer(state, { type: 'DOOR_STATE_RECEIVED', state: 'OPEN', timestampMs: 25_000 });
    expect(state.doorOpenedAt).toBe(10_000);

    // Closing clears doorOpenedAt
    state = deviceStateReducer(state, { type: 'DOOR_STATE_RECEIVED', state: 'CLOSED', timestampMs: 30_000 });
    expect(state.doorOpenedAt).toBeNull();

    // Going offline while open clears doorOpenedAt to avoid false stale alerts
    state = deviceStateReducer(state, { type: 'DOOR_STATE_RECEIVED', state: 'OPEN', timestampMs: 40_000 });
    state = deviceStateReducer(state, { type: 'ESP32_ONLINE_CHANGED', online: false });
    expect(state.doorOpenedAt).toBeNull();
  });
});
