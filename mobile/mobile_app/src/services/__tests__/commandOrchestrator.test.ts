import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ASYNC_CONFIG, MQTT_TOPICS } from '@repo/contracts';
import {
  deviceStateReducer,
  INITIAL_DEVICE_STATE,
  type DeviceAction,
  type DeviceStateModel,
} from '../deviceStateMachine';
import { WatchdogEngine } from '../watchdogEngine';
import {
  CommandOrchestrator,
  type DeviceDomainEvent,
  type PublishFn,
} from '../commandOrchestrator';
import type { ActivityLogDraft } from '../activityLogMapper';

function createHarness(options?: {
  initialState?: Partial<DeviceStateModel>;
  publishImpl?: PublishFn;
}) {
  let state: DeviceStateModel = {
    ...INITIAL_DEVICE_STATE,
    brokerConnected: true,
    esp32Online: true,
    canSendCommands: true,
    systemAuditScore: 100,
    ...options?.initialState,
  };

  const published: Array<{ topic: string; payload: string; qos: number; retain: boolean }> = [];
  const emittedLogs: ActivityLogDraft[] = [];
  const emittedEvents: DeviceDomainEvent[] = [];
  const publish: PublishFn =
    options?.publishImpl ??
    (async (topic, payload, qos = 0, retain = false) => {
      published.push({ topic, payload, qos, retain });
    });

  const watchdog = new WatchdogEngine();
  const dispatch = (action: DeviceAction) => {
    state = deviceStateReducer(state, action);
  };

  const orchestrator = new CommandOrchestrator({
    getState: () => state,
    dispatch,
    publish,
    watchdog,
    onLog: (draft) => emittedLogs.push(draft),
    onEvent: (event) => emittedEvents.push(event),
  });

  return {
    orchestrator,
    watchdog,
    published,
    emittedLogs,
    emittedEvents,
    getState: () => state,
  };
}

describe('CommandOrchestrator (FSM + Shared Watchdog + MQTT Contract v2)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('[Orch][Light] sends valid JSON command, arms 3s watchdog, and disarms immediately on confirmation log', async () => {
    const h = createHarness();

    const res = await h.orchestrator.sendLightCommand('ON');
    expect(res).toEqual({ success: true });
    expect(h.getState().lightFsm).toBe('PENDING_ON');
    expect(h.watchdog.hasActiveTimer('light')).toBe(true);
    expect(h.published).toEqual([
      {
        topic: MQTT_TOPICS.CMD,
        payload: JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', data: {} }),
        qos: 0,
        retain: false,
      },
    ]);

    // ESP32 confirms ON after 400ms
    vi.advanceTimersByTime(400);
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', success: true, data: {} })
    );

    expect(h.getState().lightState).toBe('ON');
    expect(h.getState().lightFsm).toBe('ON');
    expect(h.watchdog.hasActiveTimer('light')).toBe(false);

    // Advancing past original 3000ms must NOT fire a stale rollback
    vi.advanceTimersByTime(ASYNC_CONFIG.WATCHDOG_LIGHT_MS);
    expect(h.getState().lightFsm).toBe('ON');
  });

  it('[Orch][Light] rolls back to confirmed state if ESP32 does not respond within 3000ms', async () => {
    const h = createHarness({ initialState: { lightState: 'OFF', lightFsm: 'OFF' } });

    await h.orchestrator.sendLightCommand('ON');
    expect(h.getState().lightFsm).toBe('PENDING_ON');

    vi.advanceTimersByTime(ASYNC_CONFIG.WATCHDOG_LIGHT_MS);
    expect(h.getState().lightFsm).toBe('OFF');
    expect(h.getState().lightState).toBe('OFF');
  });

  it('[Orch][Door] disarms 4s watchdog on confirmation and never triggers false JAMMED', async () => {
    const h = createHarness({ initialState: { doorState: 'CLOSED', doorFsm: 'CLOSED' } });

    const res = await h.orchestrator.sendDoorCommand('OPEN');
    expect(res).toEqual({ success: true });
    expect(h.getState().doorFsm).toBe('PENDING_OPEN');
    expect(h.watchdog.hasActiveTimer('door')).toBe(true);
    expect(h.published[0]?.payload).toBe(
      JSON.stringify({ device: 'DOOR', id: 1, action: 'OPEN', data: {} })
    );

    vi.advanceTimersByTime(500);
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'DOOR', id: 1, action: 'OPEN', success: true, data: {} })
    );

    expect(h.getState().doorState).toBe('OPEN');
    expect(h.getState().doorFsm).toBe('OPEN');
    expect(h.watchdog.hasActiveTimer('door')).toBe(false);

    vi.advanceTimersByTime(ASYNC_CONFIG.WATCHDOG_DOOR_MS);
    expect(h.getState().doorFsm).toBe('OPEN');
  });

  it('[Orch][Door] rolls back doorFsm immediately when publish() throws (never stuck in PENDING)', async () => {
    const h = createHarness({
      initialState: { doorState: 'CLOSED', doorFsm: 'CLOSED' },
      publishImpl: async () => {
        throw new Error('Broker socket closed');
      },
    });

    const res = await h.orchestrator.sendDoorCommand('OPEN');
    expect(res.success).toBe(false);
    expect(res.error).toContain('Broker socket closed');
    expect(h.getState().doorFsm).toBe('CLOSED');
    expect(h.watchdog.hasActiveTimer('door')).toBe(false);
  });

  it('[Orch][Door] transitions to JAMMED after 4000ms timeout and ignores subsequent rejected-command rollback', async () => {
    const h = createHarness({ initialState: { doorState: 'CLOSED', doorFsm: 'CLOSED' } });

    await h.orchestrator.sendDoorCommand('OPEN');
    vi.advanceTimersByTime(ASYNC_CONFIG.WATCHDOG_DOOR_MS);
    expect(h.getState().doorFsm).toBe('JAMMED');

    // Sending another door command while JAMMED must be blocked
    const blocked = await h.orchestrator.sendDoorCommand('CLOSE');
    expect(blocked.success).toBe(false);
    expect(h.published).toHaveLength(1);

    // An unrelated DOOR success:false log must NOT clear JAMMED
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'DOOR', id: 1, action: 'OPEN', success: false, data: {} })
    );
    expect(h.getState().doorFsm).toBe('JAMMED');
  });

  it('[Orch][Guards] blocks rapid duplicate clicks, offline commands, and redundant no-op commands', async () => {
    const h = createHarness({ initialState: { lightState: 'OFF', lightFsm: 'OFF' } });

    // Redundant OFF when already OFF must not publish or arm timer
    const noop = await h.orchestrator.sendLightCommand('OFF');
    expect(noop.success).toBe(false);
    expect(h.published).toHaveLength(0);
    expect(h.watchdog.hasActiveTimer('light')).toBe(false);

    // Valid ON succeeds; second click while PENDING_ON is blocked
    expect((await h.orchestrator.sendLightCommand('ON')).success).toBe(true);
    expect((await h.orchestrator.sendLightCommand('OFF')).success).toBe(false);
    expect(h.published).toHaveLength(1);

    // Broker disconnect clears active timers and rolls back pending state
    h.orchestrator.handleBrokerStatus(false);
    expect(h.watchdog.hasActiveTimer('light')).toBe(false);
    expect(h.getState().lightFsm).toBe('OFF');
    expect(h.getState().canSendCommands).toBe(false);

    // Commands blocked while offline
    expect((await h.orchestrator.sendLightCommand('ON')).success).toBe(false);
  });

  it('[Orch][Cleanup] dispose() clears all active watchdog timers on unmount', async () => {
    const h = createHarness();
    await h.orchestrator.sendLightCommand('ON');
    await h.orchestrator.sendDoorCommand('OPEN');

    expect(h.watchdog.hasActiveTimer('light')).toBe(true);
    expect(h.watchdog.hasActiveTimer('door')).toBe(true);

    h.orchestrator.dispose();
    expect(h.watchdog.hasActiveTimer('light')).toBe(false);
    expect(h.watchdog.hasActiveTimer('door')).toBe(false);
  });

  it('[Orch][ActivityLog] logs LIGHT, DOOR, MOTION, and consecutive RFID scans without dropping repeated events', async () => {
    const h = createHarness();

    // 1. Light command + firmware confirmation
    await h.orchestrator.sendLightCommand('ON');
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', success: true, data: {} })
    );

    // 2. Door command + firmware confirmation (CLOSE -> CLOSED)
    await h.orchestrator.sendDoorCommand('OPEN');
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'DOOR', id: 1, action: 'OPEN', success: true, data: {} })
    );

    // 3. PIR Motion DETECTED & CLEAR
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'MOTION_SENSOR', id: 1, action: 'MOTION_DETECTED', success: true, data: {} })
    );
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'MOTION_SENSOR', id: 1, action: 'MOTION_CLEAR', success: true, data: {} })
    );

    // 4. Two consecutive DENIED RFID scans (must BOTH be logged, unlike state-diff useEffect!)
    const deniedRaw = JSON.stringify({
      device: 'RFID_READER',
      id: 1,
      action: 'RFID_TAG_DETECTED',
      success: false,
      data: { tagId: 'DEADBEEF', tagLen: 4 },
    });
    h.orchestrator.handleIncomingLog(deniedRaw);
    h.orchestrator.handleIncomingLog(deniedRaw);

    // 5. GRANTED RFID scan
    h.orchestrator.handleIncomingLog(
      JSON.stringify({
        device: 'RFID_READER',
        id: 1,
        action: 'RFID_TAG_DETECTED',
        success: true,
        data: { tagId: 'C44E0307', tagLen: 4 },
      })
    );

    expect(
      h.emittedLogs.map((l) => [l.category, l.level, l.translationKey, l.params])
    ).toEqual([
      ['LIGHT', 'INFO', 'LOG_LIGHT_CMD', { state: 'ON' }],
      ['LIGHT', 'INFO', 'LOG_LIGHT_STATE', { state: 'ON' }],
      ['DOOR', 'INFO', 'LOG_DOOR_CMD', { state: 'OPEN' }],
      ['DOOR', 'INFO', 'LOG_DOOR_STATE', { state: 'OPEN' }],
      ['MOTION', 'WARN', 'LOG_PIR_MOTION', {}],
      ['MOTION', 'INFO', 'LOG_PIR_CLEAR', {}],
      ['SECURITY', 'ERROR', 'LOG_RFID_SCAN', { uid: 'DEADBEEF', res: 'DENIED' }],
      ['SECURITY', 'ERROR', 'LOG_RFID_SCAN', { uid: 'DEADBEEF', res: 'DENIED' }],
      ['SECURITY', 'SUCCESS', 'LOG_RFID_SCAN', { uid: 'C44E0307', res: 'GRANTED' }],
    ]);
  });

  it('[Orch][ActivityLog] logs watchdog rollback/jam and only emits broker disconnect after prior connect', async () => {
    const h = createHarness({
      initialState: { brokerConnected: false, esp32Online: false, canSendCommands: false },
    });

    // Cold boot broker=false must not spam a disconnect log
    h.orchestrator.handleBrokerStatus(false);
    expect(h.emittedLogs).toHaveLength(0);

    // Connect -> log CONNECTED, then ESP32 ONLINE, then timeout light + door
    h.orchestrator.handleBrokerStatus(true);
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'SYSTEM', id: 0, action: 'ONLINE', success: true, data: {} })
    );

    await h.orchestrator.sendLightCommand('ON');
    vi.advanceTimersByTime(ASYNC_CONFIG.WATCHDOG_LIGHT_MS);

    await h.orchestrator.sendDoorCommand('OPEN');
    vi.advanceTimersByTime(ASYNC_CONFIG.WATCHDOG_DOOR_MS);

    // Disconnect after connect -> log DISCONNECTED
    h.orchestrator.handleBrokerStatus(false);

    expect(h.emittedLogs.map((l) => l.translationKey)).toEqual([
      'LOG_BROKER_CONNECTED',
      'LOG_ESP_ONLINE',
      'LOG_LIGHT_CMD',
      'LOG_LIGHT_RETRY',
      'LOG_LIGHT_ROLLBACK',
      'LOG_DOOR_CMD',
      'LOG_DOOR_SERVO_JAM',
      'LOG_BROKER_DISCONNECTED',
    ]);
  });

  it('[Orch][Events] differentiates MANUAL_CONFIRMED vs EXTERNAL_SYNC vs silent NOOP and emits structured blocked reasons', async () => {
    const h = createHarness({
      initialState: { brokerConnected: false, esp32Online: false, canSendCommands: false },
    });

    // 1. Blocked because broker is down -> emits CMD_BLOCKED + rate-limited log
    const blockedBroker1 = await h.orchestrator.sendLightCommand('ON');
    expect(blockedBroker1.success).toBe(false);
    expect(blockedBroker1.reason).toBe('BROKER_DOWN');
    const blockedBroker2 = await h.orchestrator.sendLightCommand('ON');
    expect(blockedBroker2.reason).toBe('BROKER_DOWN');
    expect(h.emittedLogs.filter((l) => l.translationKey === 'LOG_CMD_BLOCKED_OFFLINE')).toHaveLength(1);

    // 2. Broker connects, ESP32 still offline -> reason = ESP32_OFFLINE
    h.orchestrator.handleBrokerStatus(true);
    vi.advanceTimersByTime(3500);
    const blockedEsp = await h.orchestrator.sendDoorCommand('OPEN');
    expect(blockedEsp.reason).toBe('ESP32_OFFLINE');
    expect(h.emittedLogs.filter((l) => l.translationKey === 'LOG_CMD_BLOCKED_OFFLINE')).toHaveLength(2);

    // 3. ESP32 comes online -> external rule turns LIGHT ON (EXTERNAL_SYNC), duplicate OFF/ON NOOP stays silent
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'SYSTEM', id: 0, action: 'ONLINE', success: true, data: {} })
    );
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', success: true, data: {} })
    );
    // Duplicate ON telemetry -> must NOT emit another LIGHT_CHANGED event
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', success: true, data: {} })
    );

    // 4. Manual OFF confirmed -> emits MANUAL_CONFIRMED
    await h.orchestrator.sendLightCommand('OFF');
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'LIGHT', id: 1, action: 'OFF', success: true, data: {} })
    );

    // 5. Manual DOOR OPEN rejected by hardware -> emits DOOR_REJECTED
    await h.orchestrator.sendDoorCommand('OPEN');
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'DOOR', id: 1, action: 'OPEN', success: false, data: {} })
    );

    const lightAndDoorEvents = h.emittedEvents.filter(
      (e) =>
        e.type === 'LIGHT_CHANGED' ||
        e.type === 'DOOR_REJECTED' ||
        e.type === 'CMD_BLOCKED'
    );

    expect(lightAndDoorEvents).toEqual([
      expect.objectContaining({ type: 'CMD_BLOCKED', device: 'LIGHT', reason: 'BROKER_DOWN' }),
      expect.objectContaining({ type: 'CMD_BLOCKED', device: 'LIGHT', reason: 'BROKER_DOWN' }),
      expect.objectContaining({ type: 'CMD_BLOCKED', device: 'DOOR', reason: 'ESP32_OFFLINE' }),
      { type: 'LIGHT_CHANGED', state: 'ON', origin: 'EXTERNAL_SYNC' },
      { type: 'LIGHT_CHANGED', state: 'OFF', origin: 'MANUAL_CONFIRMED' },
      { type: 'DOOR_REJECTED', action: 'OPEN', confirmedState: 'CLOSED' },
    ]);
  });

  it('[Orch][Reconnect] marks ESP32 ONLINE after prior OFFLINE as isReconnect=true', () => {
    const h = createHarness({
      initialState: { brokerConnected: true, esp32Online: false, canSendCommands: false },
    });

    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'SYSTEM', id: 0, action: 'ONLINE', success: true, data: {} })
    );
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'SYSTEM', id: 0, action: 'OFFLINE', success: true, data: {} })
    );
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'SYSTEM', id: 0, action: 'ONLINE', success: true, data: {} })
    );

    const espEvents = h.emittedEvents.filter((e) => e.type === 'ESP32_STATUS');
    expect(espEvents).toEqual([
      { type: 'ESP32_STATUS', online: true, isReconnect: false },
      { type: 'ESP32_STATUS', online: false, isReconnect: false },
      { type: 'ESP32_STATUS', online: true, isReconnect: true },
    ]);
  });

  it('[Orch][MultiUser] ignores unrelated User B rejection (LIGHT TOGGLE fail) while User A awaits LIGHT ON', async () => {
    const h = createHarness({ initialState: { lightState: 'OFF', lightFsm: 'OFF' } });

    await h.orchestrator.sendLightCommand('ON');
    expect(h.getState().lightFsm).toBe('PENDING_ON');

    // User B / MQTTX sends invalid command -> ESP32 logs LIGHT TOGGLE success:false
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'LIGHT', id: 1, action: 'TOGGLE', success: false, data: {} })
    );

    // User A's pending ON command MUST remain PENDING_ON with active watchdog!
    expect(h.getState().lightFsm).toBe('PENDING_ON');
    expect(h.watchdog.hasActiveTimer('light')).toBe(true);

    // Real confirmation for User A arrives 200ms later -> MANUAL_CONFIRMED
    vi.advanceTimersByTime(200);
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', success: true, data: {} })
    );
    expect(h.getState().lightFsm).toBe('ON');
    expect(h.getState().lastLightOrigin).toBe('MANUAL_CONFIRMED');
  });

  it('[Orch][SafeRetry] auto-retries idempotent LIGHT once at 1500ms on lost QoS 0 packet, but NEVER auto-retries DOOR', async () => {
    const h = createHarness({ initialState: { lightState: 'OFF', lightFsm: 'OFF' } });

    // Light sent once at t=0
    await h.orchestrator.sendLightCommand('ON');
    expect(h.published).toHaveLength(1);

    // At 1500ms without reply -> 1x safe auto-retry publishes a 2nd packet & logs LOG_LIGHT_RETRY
    vi.advanceTimersByTime(1500);
    expect(h.published).toHaveLength(2);
    expect(h.emittedLogs.some((l) => l.translationKey === 'LOG_LIGHT_RETRY')).toBe(true);

    // Confirmation arrives at 1800ms -> succeeds before 3000ms rollback!
    vi.advanceTimersByTime(300);
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', success: true, data: {} })
    );
    expect(h.getState().lightState).toBe('ON');
    expect(h.getState().lastLightOrigin).toBe('MANUAL_CONFIRMED');

    // DOOR must NEVER auto-retry (physical security & servo safety): strictly 1 publish across full 4000ms
    const publishedBeforeDoor = h.published.length;
    await h.orchestrator.sendDoorCommand('OPEN');
    vi.advanceTimersByTime(ASYNC_CONFIG.WATCHDOG_DOOR_MS);
    expect(h.published.length - publishedBeforeDoor).toBe(1);
    expect(h.getState().doorFsm).toBe('JAMMED');
  });

  it('[Orch][ColdJoin] applies Cold-Join snapshot when no live hardware log has arrived, and ignores stale snapshot once live MQTT arrives', () => {
    const h = createHarness({
      initialState: {
        brokerConnected: true,
        esp32Online: false,
        canSendCommands: false,
        lightState: 'OFF',
        lightFsm: 'OFF',
        doorState: 'CLOSED',
        doorFsm: 'CLOSED',
      },
    });

    const applied = h.orchestrator.applyColdJoinSnapshot({
      esp32Online: true,
      lightState: 'ON',
      doorState: 'OPEN',
      motionState: 'CLEAR',
      lastAccessEvent: null,
    });
    expect(applied).toBe(true);
    expect(h.getState().esp32Online).toBe(true);
    expect(h.getState().canSendCommands).toBe(true);
    expect(h.getState().lightState).toBe('ON');
    expect(h.getState().doorState).toBe('OPEN');

    // Live MQTT turns light OFF -> subsequent stale snapshot MUST be ignored
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'LIGHT', id: 1, action: 'OFF', success: true, data: {} })
    );
    const appliedAgain = h.orchestrator.applyColdJoinSnapshot({
      esp32Online: true,
      lightState: 'ON',
      doorState: 'CLOSED',
      motionState: null,
      lastAccessEvent: null,
    });
    expect(appliedAgain).toBe(false);
    expect(h.getState().lightState).toBe('OFF');
  });

  it('[Orch][MultiTabJamSync] remote smarthome/cmd puts observer tabs into PENDING and transitions ALL tabs to JAMMED after 4s without amplifying retries', async () => {
    // Tab 1 (initiator) + Tab 2 (observer) both start online & CLOSED/OFF
    const tab1 = createHarness({ initialState: { doorState: 'CLOSED', doorFsm: 'CLOSED', lightState: 'OFF', lightFsm: 'OFF' } });
    const tab2 = createHarness({ initialState: { doorState: 'CLOSED', doorFsm: 'CLOSED', lightState: 'OFF', lightFsm: 'OFF' } });

    // 1. Tab 1 clicks DOOR OPEN -> publishes to smarthome/cmd
    await tab1.orchestrator.sendDoorCommand('OPEN');
    const doorCmdPayload = tab1.published[0]!.payload;

    // EMQX delivers smarthome/cmd echo to BOTH Tab 1 (no-op) and Tab 2 (enters PENDING_OPEN)
    tab1.orchestrator.handleIncomingCommand(doorCmdPayload);
    tab2.orchestrator.handleIncomingCommand(doorCmdPayload);

    expect(tab1.getState().doorFsm).toBe('PENDING_OPEN');
    expect(tab2.getState().doorFsm).toBe('PENDING_OPEN');

    // Tab 2 cannot send a conflicting command while Tab 1's door action is in flight
    const tab2Blocked = await tab2.orchestrator.sendDoorCommand('OPEN');
    expect(tab2Blocked.success).toBe(false);
    expect(tab2Blocked.reason).toBe('PENDING_BUSY');

    // 4s pass with no reply from ESP32 -> BOTH Tab 1 AND Tab 2 transition to JAMMED!
    vi.advanceTimersByTime(ASYNC_CONFIG.WATCHDOG_DOOR_MS);
    expect(tab1.getState().doorFsm).toBe('JAMMED');
    expect(tab2.getState().doorFsm).toBe('JAMMED');
    expect(tab2.emittedEvents.some((e) => e.type === 'DOOR_JAMMED')).toBe(true);

    // 2. For LIGHT: Tab 1 retries ONCE at 1500ms, while observer Tab 2 MUST NEVER publish a retry!
    await tab1.orchestrator.sendLightCommand('ON');
    const lightCmdPayload = tab1.published[1]!.payload;
    tab1.orchestrator.handleIncomingCommand(lightCmdPayload);
    tab2.orchestrator.handleIncomingCommand(lightCmdPayload);

    expect(tab2.getState().lightFsm).toBe('PENDING_ON');
    vi.advanceTimersByTime(1500);
    expect(tab1.published).toHaveLength(3); // 1 door + 1 light + 1 light retry
    expect(tab2.published).toHaveLength(0); // Observer MUST NEVER amplify retries!

    // Confirmation arrives -> Tab 1 sees MANUAL_CONFIRMED, Tab 2 sees EXTERNAL_SYNC!
    const lightOkLog = JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', success: true, data: {} });
    tab1.orchestrator.handleIncomingLog(lightOkLog);
    tab2.orchestrator.handleIncomingLog(lightOkLog);

    expect(tab1.getState().lastLightOrigin).toBe('MANUAL_CONFIRMED');
    expect(tab2.getState().lastLightOrigin).toBe('EXTERNAL_SYNC');
    expect(tab1.emittedEvents).toContainEqual({ type: 'LIGHT_CHANGED', state: 'ON', origin: 'MANUAL_CONFIRMED' });
    expect(tab2.emittedEvents).toContainEqual({ type: 'LIGHT_CHANGED', state: 'ON', origin: 'EXTERNAL_SYNC' });
  });

  it('[Orch][Esp32Drop] aborts in-flight PENDING watchdogs when ESP32 LWT OFFLINE arrives (prevents false DOOR_JAMMED)', async () => {
    const tab1 = createHarness({ initialState: { doorState: 'CLOSED', doorFsm: 'CLOSED', lightState: 'OFF', lightFsm: 'OFF' } });
    const tab2 = createHarness({ initialState: { doorState: 'CLOSED', doorFsm: 'CLOSED', lightState: 'OFF', lightFsm: 'OFF' } });

    await tab1.orchestrator.sendDoorCommand('OPEN');
    tab2.orchestrator.handleIncomingCommand(tab1.published[0]!.payload);
    expect(tab1.getState().doorFsm).toBe('PENDING_OPEN');
    expect(tab2.getState().doorFsm).toBe('PENDING_OPEN');

    // At 1500ms ESP32 drops offline (LWT) before 4000ms door watchdog
    vi.advanceTimersByTime(1500);
    const offlineLog = JSON.stringify({ device: 'SYSTEM', id: 0, action: 'OFFLINE', success: true, data: {} });
    tab1.orchestrator.handleIncomingLog(offlineLog);
    tab2.orchestrator.handleIncomingLog(offlineLog);

    // Pending door states roll back immediately & watchdogs are disarmed
    expect(tab1.getState().doorFsm).toBe('CLOSED');
    expect(tab2.getState().doorFsm).toBe('CLOSED');
    expect(tab1.watchdog.hasActiveTimer('door')).toBe(false);
    expect(tab2.watchdog.hasActiveTimer('door')).toBe(false);

    // Advancing past WATCHDOG_DOOR_MS must NOT fire a false DOOR_JAMMED alert
    vi.advanceTimersByTime(ASYNC_CONFIG.WATCHDOG_DOOR_MS);
    expect(tab1.getState().doorFsm).toBe('CLOSED');
    expect(tab2.getState().doorFsm).toBe('CLOSED');
    expect(tab1.emittedEvents.some((e) => e.type === 'DOOR_JAMMED')).toBe(false);
    expect(tab2.emittedEvents.some((e) => e.type === 'DOOR_JAMMED')).toBe(false);
  });

  it('[Orch][ReconnectColdJoin] hydrates Light, Door/JAMMED, Motion, and NEW RFID on reconnect even when esp32Online was previously true and live Motion ticked first', () => {
    const h = createHarness({
      initialState: {
        brokerConnected: true,
        esp32Online: true,
        canSendCommands: true,
        lightState: 'OFF',
        lightFsm: 'OFF',
        doorState: 'CLOSED',
        doorFsm: 'CLOSED',
        motionState: 'CLEAR',
        lastAccessEvent: { uid: 'C44E0307', result: 'GRANTED' },
        isSecurityAlert: false,
      },
    });

    // Tab disconnects from broker (esp32Online remains cached as true) then reconnects
    h.orchestrator.handleBrokerStatus(false);
    expect(h.getState().brokerConnected).toBe(false);
    h.orchestrator.handleBrokerStatus(true);
    expect(h.getState().brokerConnected).toBe(true);

    // Even if a live MOTION_CLEAR arrives right after reconnect, LIGHT/DOOR/RFID must STILL hydrate!
    h.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'MOTION_SENSOR', id: 1, action: 'MOTION_CLEAR', success: true, data: {} })
    );

    const applied = h.orchestrator.applyColdJoinSnapshot({
      esp32Online: true,
      lightState: 'ON',
      doorState: 'CLOSED',
      doorJammed: true,
      motionState: 'DETECTED', // Stale compared to live MOTION_CLEAR above -> MUST NOT overwrite motionState!
      lastAccessEvent: { uid: 'DEADBEEF', result: 'DENIED' }, // Newer RFID scan while disconnected -> MUST update!
    });

    expect(applied).toBe(true);
    expect(h.getState().lightState).toBe('ON');
    expect(h.getState().lightFsm).toBe('ON');
    expect(h.getState().doorFsm).toBe('JAMMED');
    expect(h.getState().motionState).toBe('CLEAR'); // Preserved fresher live telemetry
    expect(h.getState().lastAccessEvent).toEqual({ uid: 'DEADBEEF', result: 'DENIED' });
    expect(h.getState().isSecurityAlert).toBe(true);

    // Disconnect & reconnect again after peer reset JAMMED + acknowledged security alert + opened door
    h.orchestrator.handleBrokerStatus(false);
    h.orchestrator.handleBrokerStatus(true);
    const appliedRecovery = h.orchestrator.applyColdJoinSnapshot({
      esp32Online: true,
      lightState: 'OFF',
      doorState: 'OPEN',
      doorJammed: false,
      motionState: 'DETECTED',
      lastAccessEvent: { uid: 'DEADBEEF', result: 'DENIED' },
      isSecurityAlert: false,
    });

    expect(appliedRecovery).toBe(true);
    expect(h.getState().lightState).toBe('OFF');
    expect(h.getState().doorState).toBe('OPEN');
    expect(h.getState().doorFsm).toBe('OPEN');
    expect(h.getState().motionState).toBe('DETECTED');
    expect(h.getState().isSecurityAlert).toBe(false);
  });
});
