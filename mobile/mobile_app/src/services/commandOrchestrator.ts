import {
  ASYNC_CONFIG,
  DEFAULT_DEVICE_IDS,
  MQTT_TOPICS,
  canTransitionDoor,
  canTransitionLight,
  type CommandableDevice,
  type DoorCommand,
  type DoorFsmState,
  type DoorState,
  type LightCommand,
  type LightFsmState,
  type LightState,
} from '@repo/contracts';
import { parseMqttCommandPayload } from '@repo/validators';
import type { DeviceAction, DeviceStateModel } from './deviceStateMachine';
import { buildCommandPayload, mapLogToActions, parseLogPayload } from './mqttLogAdapter';
import {
  createBrokerStatusLog,
  createColdJoinSyncLog,
  createCommandBlockedLog,
  createCommandSentLog,
  createDoorJamLog,
  createExternalOverrideLog,
  createLightRetryLog,
  createLightRollbackLog,
  mapMqttLogToActivityLog,
  type ActivityLogDraft,
} from './activityLogMapper';
import type { ColdJoinSnapshot } from './coldJoinHydrator';
import { WatchdogEngine } from './watchdogEngine';

export type PublishFn = (
  topic: string,
  payload: string,
  qos?: 0 | 1 | 2,
  retain?: boolean
) => Promise<void>;

export type CommandBlockedReason =
  | 'BROKER_DOWN'
  | 'ESP32_OFFLINE'
  | 'PENDING_BUSY'
  | 'DOOR_JAMMED'
  | 'ALREADY_IN_STATE'
  | 'INVALID_COMMAND'
  | 'PUBLISH_ERROR'
  /** Phase 5G: rejected before orchestration by the AuthContext unlock gate (DOOR OPEN only). */
  | 'AUTH_REQUIRED';

export interface CommandExecutionResult {
  success: boolean;
  reason?: CommandBlockedReason;
  error?: string;
}

export type ConfirmedOrigin = 'MANUAL_CONFIRMED' | 'EXTERNAL_SYNC' | 'EXTERNAL_OVERRIDE';

export type DeviceDomainEvent =
  | { type: 'CMD_SENT'; device: CommandableDevice; action: string }
  | { type: 'CMD_BLOCKED'; device: CommandableDevice; reason: CommandBlockedReason; error: string }
  | { type: 'LIGHT_CHANGED'; state: LightState; origin: ConfirmedOrigin }
  | { type: 'LIGHT_REJECTED'; action: string; confirmedState: LightState }
  | { type: 'LIGHT_ROLLBACK'; confirmedState: LightState }
  | { type: 'DOOR_CHANGED'; state: DoorState; origin: ConfirmedOrigin }
  | { type: 'DOOR_REJECTED'; action: string; confirmedState: DoorState }
  | { type: 'DOOR_JAMMED' }
  | { type: 'MOTION_DETECTED' }
  | { type: 'RFID_ACCESS'; uid: string; result: 'GRANTED' | 'DENIED' }
  | { type: 'ESP32_STATUS'; online: boolean; isReconnect: boolean }
  | { type: 'BROKER_STATUS'; connected: boolean; isReconnect: boolean };

export type OrchestratorDiagnosticEvent =
  | { type: 'COMMAND_RTT'; device: CommandableDevice; rttMs: number }
  | { type: 'MALFORMED_LOG'; rawLength: number }
  | { type: 'TELEMETRY_RECEIVED'; receivedAtMs: number }
  | { type: 'LIGHT_RETRY'; targetState: LightCommand }
  | { type: 'CONFLICT_OVERRIDE'; device: CommandableDevice; state: string };

export interface CommandOrchestratorDeps {
  getState: () => DeviceStateModel;
  dispatch: (action: DeviceAction) => void;
  publish: PublishFn;
  watchdog?: WatchdogEngine;
  onLog?: (draft: ActivityLogDraft) => void;
  onEvent?: (event: DeviceDomainEvent) => void;
  onDiagnostic?: (diag: OrchestratorDiagnosticEvent) => void;
  now?: () => number;
}

const OFFLINE_LOG_COOLDOWN_MS = 3000;
const LIGHT_AUTO_RETRY_DELAY_MS = 1500;

/**
 * Coordinates optimistic device commands, shared watchdog timers, bounded safe
 * LIGHT 1x QoS-0 retry, multi-user pending action isolation, Cold-Join snapshot
 * hydration, incoming `smarthome/logs` confirmations, and structured events/logs.
 */
export class CommandOrchestrator {
  private readonly getState: () => DeviceStateModel;
  private readonly dispatch: (action: DeviceAction) => void;
  private readonly publish: PublishFn;
  private readonly watchdog: WatchdogEngine;
  private readonly onLog?: (draft: ActivityLogDraft) => void;
  private readonly onEvent?: (event: DeviceDomainEvent) => void;
  private readonly onDiagnostic?: (diag: OrchestratorDiagnosticEvent) => void;
  private readonly now: () => number;

  private lastBrokerConnected: boolean | null = null;
  private hasSeenBrokerDisconnect = false;
  private lastEsp32Online: boolean | null = null;
  private hasSeenEsp32Offline = false;
  private lastOfflineBlockLogAt = -Infinity;

  // Multi-user isolation: track exact command & initiator ('SELF' vs 'REMOTE' observed
  // on smarthome/cmd) so observer tabs mirror PENDING/JAMMED without amplifying retries.
  private pendingLightAction: LightCommand | null = null;
  private pendingLightInitiator: 'SELF' | 'REMOTE' | null = null;
  private pendingLightSentAtMs: number | null = null;
  private pendingDoorAction: DoorCommand | null = null;
  private pendingDoorInitiator: 'SELF' | 'REMOTE' | null = null;
  private pendingDoorSentAtMs: number | null = null;
  private hasAuthoritativeView = false;
  private hasHydratedSnapshotSinceConnect = false;
  private liveSeenSinceConnect = {
    esp32: false,
    light: false,
    door: false,
    motion: false,
    rfid: false,
  };

  constructor(deps: CommandOrchestratorDeps) {
    this.getState = deps.getState;
    this.dispatch = deps.dispatch;
    this.publish = deps.publish;
    this.watchdog = deps.watchdog ?? new WatchdogEngine();
    this.onLog = deps.onLog;
    this.onEvent = deps.onEvent;
    this.onDiagnostic = deps.onDiagnostic;
    this.now = deps.now ?? (() => Date.now());
  }

  async sendLightCommand(targetCmd: LightCommand): Promise<CommandExecutionResult> {
    const state = this.getState();

    if (!state.canSendCommands) {
      const reason: CommandBlockedReason = !state.brokerConnected ? 'BROKER_DOWN' : 'ESP32_OFFLINE';
      const error = !state.brokerConnected
        ? 'Chưa kết nối MQTT Broker! Không thể gửi lệnh điều khiển.'
        : 'Không thể điều khiển: Hệ thống hoặc ESP32 đang ngoại tuyến!';
      this.emitBlocked('LIGHT', reason, error);
      return { success: false, reason, error };
    }

    if (state.lightFsm === 'PENDING_ON' || state.lightFsm === 'PENDING_OFF') {
      const error = 'Lệnh đang được xử lý, vui lòng chờ phản hồi từ thiết bị...';
      this.onEvent?.({ type: 'CMD_BLOCKED', device: 'LIGHT', reason: 'PENDING_BUSY', error });
      return { success: false, reason: 'PENDING_BUSY', error };
    }

    const nextFsm: LightFsmState = targetCmd === 'ON' ? 'PENDING_ON' : 'PENDING_OFF';
    if (!canTransitionLight(state.lightFsm, nextFsm)) {
      const error = `Đèn đã ở trạng thái ${targetCmd}.`;
      this.onEvent?.({ type: 'CMD_BLOCKED', device: 'LIGHT', reason: 'ALREADY_IN_STATE', error });
      return { success: false, reason: 'ALREADY_IN_STATE', error };
    }

    let payload: string;
    try {
      payload = buildCommandPayload('LIGHT', targetCmd, DEFAULT_DEVICE_IDS.LIGHT);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.onEvent?.({
        type: 'CMD_BLOCKED',
        device: 'LIGHT',
        reason: 'INVALID_COMMAND',
        error: message,
      });
      return { success: false, reason: 'INVALID_COMMAND', error: message };
    }

    try {
      this.pendingLightAction = targetCmd;
      this.pendingLightInitiator = 'SELF';
      this.pendingLightSentAtMs = this.now();
      this.dispatch({ type: 'LIGHT_CMD_SENT', targetState: targetCmd });
      this.onEvent?.({ type: 'CMD_SENT', device: 'LIGHT', action: targetCmd });

      // Idempotent LIGHT 1x auto-retry at 1500ms if QoS 0 packet was dropped over Wi-Fi (Decision 2A)
      this.watchdog.arm('light_retry', {
        timeoutMs: LIGHT_AUTO_RETRY_DELAY_MS,
        onTimeout: () => {
          const cur = this.getState();
          const stillPendingSame =
            cur.canSendCommands &&
            ((targetCmd === 'ON' && cur.lightFsm === 'PENDING_ON') ||
              (targetCmd === 'OFF' && cur.lightFsm === 'PENDING_OFF'));
          if (!stillPendingSame) return;

          this.onLog?.(createLightRetryLog(targetCmd));
          this.onDiagnostic?.({ type: 'LIGHT_RETRY', targetState: targetCmd });
          void this.publish(MQTT_TOPICS.CMD, payload, 0, false).catch(() => {
            // Final 3000ms watchdog handles rollback cleanly if retry publish fails
          });
        },
      });

      this.watchdog.arm('light', {
        timeoutMs: ASYNC_CONFIG.WATCHDOG_LIGHT_MS,
        onTimeout: () => {
          this.watchdog.disarm('light_retry');
          this.pendingLightAction = null;
          this.pendingLightInitiator = null;
          this.pendingLightSentAtMs = null;
          const confirmed = this.getState().lightState;
          this.dispatch({ type: 'LIGHT_ROLLBACK', timestampMs: this.now() });
          this.onLog?.(createLightRollbackLog(confirmed));
          this.onEvent?.({ type: 'LIGHT_ROLLBACK', confirmedState: confirmed });
        },
      });

      await this.publish(MQTT_TOPICS.CMD, payload, 0, false);
      this.onLog?.(createCommandSentLog('LIGHT', targetCmd, payload));
      return { success: true };
    } catch (err: unknown) {
      this.clearLightPending();
      const confirmed = this.getState().lightState;
      this.dispatch({ type: 'LIGHT_ROLLBACK', timestampMs: this.now() });
      const message = err instanceof Error ? err.message : String(err);
      this.onEvent?.({
        type: 'CMD_BLOCKED',
        device: 'LIGHT',
        reason: 'PUBLISH_ERROR',
        error: message,
      });
      this.onEvent?.({ type: 'LIGHT_ROLLBACK', confirmedState: confirmed });
      return { success: false, reason: 'PUBLISH_ERROR', error: message };
    }
  }

  async sendDoorCommand(targetCmd: DoorCommand): Promise<CommandExecutionResult> {
    const state = this.getState();

    if (!state.canSendCommands) {
      const reason: CommandBlockedReason = !state.brokerConnected ? 'BROKER_DOWN' : 'ESP32_OFFLINE';
      const error = !state.brokerConnected
        ? 'Chưa kết nối MQTT Broker! Không thể gửi lệnh điều khiển.'
        : 'Không thể điều khiển: Hệ thống hoặc ESP32 đang ngoại tuyến!';
      this.emitBlocked('DOOR', reason, error);
      return { success: false, reason, error };
    }

    if (state.doorFsm === 'JAMMED') {
      const error = 'Cửa đang trong trạng thái KẸT CƠ KHÍ. Hãy xử lý vật lý trước!';
      this.onEvent?.({ type: 'CMD_BLOCKED', device: 'DOOR', reason: 'DOOR_JAMMED', error });
      return { success: false, reason: 'DOOR_JAMMED', error };
    }

    if (state.doorFsm === 'PENDING_OPEN' || state.doorFsm === 'PENDING_CLOSE') {
      const error = 'Cửa đang chuyển động, vui lòng chờ...';
      this.onEvent?.({ type: 'CMD_BLOCKED', device: 'DOOR', reason: 'PENDING_BUSY', error });
      return { success: false, reason: 'PENDING_BUSY', error };
    }

    const nextFsm: DoorFsmState = targetCmd === 'OPEN' ? 'PENDING_OPEN' : 'PENDING_CLOSE';
    if (!canTransitionDoor(state.doorFsm, nextFsm)) {
      const error = `Cửa đã ở trạng thái ${targetCmd === 'CLOSE' ? 'CLOSED' : 'OPEN'}.`;
      this.onEvent?.({ type: 'CMD_BLOCKED', device: 'DOOR', reason: 'ALREADY_IN_STATE', error });
      return { success: false, reason: 'ALREADY_IN_STATE', error };
    }

    let payload: string;
    try {
      payload = buildCommandPayload('DOOR', targetCmd, DEFAULT_DEVICE_IDS.DOOR);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.onEvent?.({
        type: 'CMD_BLOCKED',
        device: 'DOOR',
        reason: 'INVALID_COMMAND',
        error: message,
      });
      return { success: false, reason: 'INVALID_COMMAND', error: message };
    }

    try {
      this.pendingDoorAction = targetCmd;
      this.pendingDoorInitiator = 'SELF';
      this.pendingDoorSentAtMs = this.now();
      this.dispatch({ type: 'DOOR_CMD_SENT', targetState: targetCmd });
      this.onEvent?.({ type: 'CMD_SENT', device: 'DOOR', action: targetCmd });
      // Physical security & servo safety (Decision 2A): strictly 0 silent auto-retries for DOOR
      this.watchdog.arm('door', {
        timeoutMs: ASYNC_CONFIG.WATCHDOG_DOOR_MS,
        onTimeout: () => {
          this.pendingDoorAction = null;
          this.pendingDoorInitiator = null;
          this.pendingDoorSentAtMs = null;
          this.dispatch({ type: 'DOOR_JAMMED', timestampMs: this.now() });
          this.onLog?.(createDoorJamLog());
          this.onEvent?.({ type: 'DOOR_JAMMED' });
        },
      });

      await this.publish(MQTT_TOPICS.CMD, payload, 0, false);
      this.onLog?.(createCommandSentLog('DOOR', targetCmd, payload));
      return { success: true };
    } catch (err: unknown) {
      this.clearDoorPending();
      this.dispatch({ type: 'DOOR_ROLLBACK', timestampMs: this.now() });
      const message = err instanceof Error ? err.message : String(err);
      this.onEvent?.({
        type: 'CMD_BLOCKED',
        device: 'DOOR',
        reason: 'PUBLISH_ERROR',
        error: message,
      });
      return { success: false, reason: 'PUBLISH_ERROR', error: message };
    }
  }

  /**
   * Returns true once this tab has observed live MQTT telemetry or hydrated an authoritative
   * snapshot, allowing it to answer same-browser sibling peer sync requests.
   */
  hasAuthoritativeState(): boolean {
    return this.hasAuthoritativeView;
  }

  /**
   * Mirrors an active `DOOR_JAMMED` alert from a same-browser sibling tab (e.g. when this
   * tab reconnected mid-flight while another tab's 4s door watchdog was already ticking).
   */
  syncRemoteDoorJam(): boolean {
    const state = this.getState();
    if (!state.canSendCommands || state.doorFsm === 'JAMMED') return false;
    this.clearDoorPending();
    this.dispatch({ type: 'DOOR_JAMMED', timestampMs: this.now(), force: true });
    this.onLog?.(createDoorJamLog());
    this.onEvent?.({ type: 'DOOR_JAMMED' });
    return true;
  }

  /**
   * Applies an optional Cold-Join or same-browser peer snapshot on connect/reconnect.
   * Respects per-domain live flags so fresher live MQTT logs never get overwritten,
   * while still syncing all other domains (Light, Door/JAMMED, Motion, RFID) that changed
   * while this client was offline.
   */
  applyColdJoinSnapshot(snapshot: ColdJoinSnapshot | null): boolean {
    if (!snapshot || this.hasHydratedSnapshotSinceConnect) return false;
    const state = this.getState();
    if (!state.brokerConnected) return false;

    const nowMs = this.now();
    let changed = false;

    if (
      !this.liveSeenSinceConnect.esp32 &&
      snapshot.esp32Online !== null &&
      state.esp32Online !== snapshot.esp32Online
    ) {
      this.lastEsp32Online = snapshot.esp32Online;
      if (!snapshot.esp32Online) {
        this.hasSeenEsp32Offline = true;
      }
      this.dispatch({ type: 'ESP32_ONLINE_CHANGED', online: snapshot.esp32Online });
      changed = true;
    }

    if (
      !this.liveSeenSinceConnect.light &&
      snapshot.lightState !== null &&
      state.lightState !== snapshot.lightState
    ) {
      this.dispatch({
        type: 'LIGHT_STATE_RECEIVED',
        state: snapshot.lightState,
        timestampMs: nowMs,
      });
      changed = true;
    }

    if (!this.liveSeenSinceConnect.door) {
      const curDoor = this.getState();
      if (
        snapshot.doorState !== null &&
        (curDoor.doorState !== snapshot.doorState ||
          (curDoor.doorFsm === 'JAMMED' && snapshot.doorJammed === false))
      ) {
        this.dispatch({
          type: 'DOOR_STATE_RECEIVED',
          state: snapshot.doorState,
          timestampMs: nowMs,
        });
        changed = true;
      }

      const afterDoor = this.getState();
      if (snapshot.doorJammed === true && afterDoor.doorFsm !== 'JAMMED') {
        this.dispatch({ type: 'DOOR_JAMMED', timestampMs: nowMs, force: true });
        changed = true;
      } else if (snapshot.doorJammed === false && afterDoor.doorFsm === 'JAMMED') {
        this.dispatch({ type: 'DOOR_JAM_RESET', timestampMs: nowMs });
        changed = true;
      }
    }

    if (
      !this.liveSeenSinceConnect.motion &&
      snapshot.motionState !== null &&
      state.motionState !== snapshot.motionState
    ) {
      this.dispatch({ type: 'MOTION_STATE_RECEIVED', state: snapshot.motionState });
      changed = true;
    }

    if (!this.liveSeenSinceConnect.rfid) {
      const curRfid = this.getState();
      if (
        snapshot.lastAccessEvent !== null &&
        (curRfid.lastAccessEvent === null ||
          curRfid.lastAccessEvent.uid !== snapshot.lastAccessEvent.uid ||
          curRfid.lastAccessEvent.result !== snapshot.lastAccessEvent.result)
      ) {
        this.dispatch({ type: 'ACCESS_EVENT_RECEIVED', event: snapshot.lastAccessEvent });
        changed = true;
      }
      if (snapshot.isSecurityAlert === false && this.getState().isSecurityAlert) {
        this.dispatch({ type: 'RESOLVE_SECURITY_ALERT' });
        changed = true;
      }
    }

    this.hasHydratedSnapshotSinceConnect = true;
    this.hasAuthoritativeView = true;

    if (changed) {
      const next = this.getState();
      this.onLog?.(createColdJoinSyncLog(next.esp32Online, next.lightState, next.doorState));
    }

    return changed;
  }

  /**
   * Read-only observer for `smarthome/cmd` (contract v2.0.0) so sibling tabs / other users
   * see in-flight `PENDING_*` transitions and detect `DOOR_JAMMED` (4s timeout) simultaneously
   * without duplicating commands or amplifying LIGHT auto-retries.
   */
  handleIncomingCommand(rawPayload: string): void {
    const parsed = parseMqttCommandPayload(rawPayload);
    if (!parsed.success || !parsed.data) return;

    const state = this.getState();
    if (!state.canSendCommands) return;

    const cmd = parsed.data;
    if (cmd.device === 'LIGHT' && cmd.id === DEFAULT_DEVICE_IDS.LIGHT) {
      const targetCmd: LightCommand = cmd.action === 'ON' ? 'ON' : 'OFF';
      const nextFsm: LightFsmState = targetCmd === 'ON' ? 'PENDING_ON' : 'PENDING_OFF';
      // Own echo or duplicate in-flight command -> no-op (preserve SELF initiator & timers)
      if (state.lightFsm === nextFsm) return;
      if (!canTransitionLight(state.lightFsm, nextFsm)) return;

      this.pendingLightAction = targetCmd;
      this.pendingLightInitiator = 'REMOTE';
      this.pendingLightSentAtMs = null;
      this.dispatch({ type: 'LIGHT_CMD_SENT', targetState: targetCmd });

      // Observer arms ONLY the final 3s rollback watchdog — NEVER retries another client's command!
      this.watchdog.arm('light', {
        timeoutMs: ASYNC_CONFIG.WATCHDOG_LIGHT_MS,
        onTimeout: () => {
          this.pendingLightAction = null;
          this.pendingLightInitiator = null;
          this.pendingLightSentAtMs = null;
          const confirmed = this.getState().lightState;
          this.dispatch({ type: 'LIGHT_ROLLBACK', timestampMs: this.now() });
          this.onLog?.(createLightRollbackLog(confirmed));
          this.onEvent?.({ type: 'LIGHT_ROLLBACK', confirmedState: confirmed });
        },
      });
      return;
    }

    if (cmd.device === 'DOOR' && cmd.id === DEFAULT_DEVICE_IDS.DOOR) {
      const targetCmd: DoorCommand = cmd.action === 'OPEN' ? 'OPEN' : 'CLOSE';
      const nextFsm: DoorFsmState = targetCmd === 'OPEN' ? 'PENDING_OPEN' : 'PENDING_CLOSE';
      // Own echo or duplicate in-flight command -> no-op (preserve SELF initiator & 4s timer)
      if (state.doorFsm === nextFsm) return;
      if (!canTransitionDoor(state.doorFsm, nextFsm)) return;

      this.pendingDoorAction = targetCmd;
      this.pendingDoorInitiator = 'REMOTE';
      this.pendingDoorSentAtMs = null;
      this.dispatch({ type: 'DOOR_CMD_SENT', targetState: targetCmd });

      this.watchdog.arm('door', {
        timeoutMs: ASYNC_CONFIG.WATCHDOG_DOOR_MS,
        onTimeout: () => {
          this.pendingDoorAction = null;
          this.pendingDoorInitiator = null;
          this.pendingDoorSentAtMs = null;
          this.dispatch({ type: 'DOOR_JAMMED', timestampMs: this.now() });
          this.onLog?.(createDoorJamLog());
          this.onEvent?.({ type: 'DOOR_JAMMED' });
        },
      });
    }
  }

  handleIncomingLog(rawPayload: string): void {
    const log = parseLogPayload(rawPayload);
    if (!log) {
      this.onDiagnostic?.({ type: 'MALFORMED_LOG', rawLength: rawPayload.length });
      return;
    }

    const nowMs = this.now();
    this.hasAuthoritativeView = true;
    this.onDiagnostic?.({ type: 'TELEMETRY_RECEIVED', receivedAtMs: nowMs });

    const actions = mapLogToActions(log);

    for (const action of actions) {
      const prev = this.getState();

      if (action.type === 'ESP32_ONLINE_CHANGED') {
        this.liveSeenSinceConnect.esp32 = true;
        if (!action.online) {
          this.clearLightPending();
          this.clearDoorPending();
        }
        this.dispatch(action);
        if (this.lastEsp32Online !== action.online) {
          const isReconnect = action.online && this.hasSeenEsp32Offline;
          if (!action.online) {
            this.hasSeenEsp32Offline = true;
          }
          this.lastEsp32Online = action.online;
          this.onEvent?.({ type: 'ESP32_STATUS', online: action.online, isReconnect });
        }
        continue;
      }

      if (action.type === 'LIGHT_STATE_RECEIVED') {
        this.liveSeenSinceConnect.light = true;
        const initiator = this.pendingLightInitiator ?? 'REMOTE';
        const origin = this.classifyLightOrigin(prev, action.state, initiator);
        if (origin === 'MANUAL_CONFIRMED' && this.pendingLightSentAtMs !== null) {
          this.onDiagnostic?.({
            type: 'COMMAND_RTT',
            device: 'LIGHT',
            rttMs: Math.max(0, nowMs - this.pendingLightSentAtMs),
          });
        }
        this.clearLightPending();
        this.dispatch({ ...action, timestampMs: nowMs, initiator });
        if (origin === 'EXTERNAL_OVERRIDE') {
          this.onLog?.(createExternalOverrideLog('LIGHT', action.state));
          this.onDiagnostic?.({ type: 'CONFLICT_OVERRIDE', device: 'LIGHT', state: action.state });
        }
        if (origin !== null) {
          this.onEvent?.({ type: 'LIGHT_CHANGED', state: action.state, origin });
        }
        continue;
      }

      if (action.type === 'LIGHT_ROLLBACK') {
        // Multi-user isolation: ignore another user's invalid command rejection (e.g. LIGHT TOGGLE)
        // when this client is awaiting a different valid pending action (e.g. LIGHT ON).
        const isForeignRejection =
          this.pendingLightAction !== null &&
          log.action !== this.pendingLightAction &&
          log.action !== 'INVALID_JSON';
        if (isForeignRejection) {
          continue;
        }
        this.clearLightPending();
        this.dispatch({ ...action, timestampMs: nowMs });
        this.onEvent?.({
          type: 'LIGHT_REJECTED',
          action: log.action,
          confirmedState: prev.lightState,
        });
        continue;
      }

      if (action.type === 'DOOR_STATE_RECEIVED') {
        this.liveSeenSinceConnect.door = true;
        const initiator = this.pendingDoorInitiator ?? 'REMOTE';
        const origin = this.classifyDoorOrigin(prev, action.state, initiator);
        if (origin === 'MANUAL_CONFIRMED' && this.pendingDoorSentAtMs !== null) {
          this.onDiagnostic?.({
            type: 'COMMAND_RTT',
            device: 'DOOR',
            rttMs: Math.max(0, nowMs - this.pendingDoorSentAtMs),
          });
        }
        this.clearDoorPending();
        this.dispatch({ ...action, timestampMs: nowMs, initiator });
        if (origin === 'EXTERNAL_OVERRIDE') {
          this.onLog?.(createExternalOverrideLog('DOOR', action.state));
          this.onDiagnostic?.({ type: 'CONFLICT_OVERRIDE', device: 'DOOR', state: action.state });
        }
        if (origin !== null) {
          this.onEvent?.({ type: 'DOOR_CHANGED', state: action.state, origin });
        }
        continue;
      }

      if (action.type === 'DOOR_ROLLBACK') {
        const isForeignRejection =
          this.pendingDoorAction !== null &&
          log.action !== this.pendingDoorAction &&
          log.action !== 'INVALID_JSON';
        if (isForeignRejection) {
          continue;
        }
        this.clearDoorPending();
        this.dispatch({ ...action, timestampMs: nowMs });
        if (prev.doorFsm !== 'JAMMED') {
          this.onEvent?.({
            type: 'DOOR_REJECTED',
            action: log.action,
            confirmedState: prev.doorState,
          });
        }
        continue;
      }

      if (action.type === 'DOOR_JAM_RESET') {
        this.clearDoorPending();
        this.dispatch({ ...action, timestampMs: nowMs });
        continue;
      }

      if (action.type === 'MOTION_STATE_RECEIVED') {
        this.liveSeenSinceConnect.motion = true;
        this.dispatch(action);
        if (action.state === 'DETECTED') {
          this.onEvent?.({ type: 'MOTION_DETECTED' });
        }
        continue;
      }

      if (action.type === 'ACCESS_EVENT_RECEIVED') {
        this.liveSeenSinceConnect.rfid = true;
        this.dispatch(action);
        this.onEvent?.({
          type: 'RFID_ACCESS',
          uid: action.event.uid,
          result: action.event.result,
        });
        continue;
      }

      this.dispatch(action);
    }

    const activityDraft = mapMqttLogToActivityLog(log, rawPayload);
    if (activityDraft) {
      this.onLog?.(activityDraft);
    }
  }

  handleBrokerStatus(connected: boolean): void {
    if (!connected) {
      this.clearLightPending();
      this.clearDoorPending();
      this.watchdog.clearAll();
    } else if (this.lastBrokerConnected === false) {
      // Fresh reconnect: allow cold-join / peer snapshot hydration across all domains
      this.hasHydratedSnapshotSinceConnect = false;
      this.liveSeenSinceConnect = {
        esp32: false,
        light: false,
        door: false,
        motion: false,
        rfid: false,
      };
    }

    this.dispatch({ type: 'BROKER_STATUS_CHANGED', connected });

    if (connected && this.lastBrokerConnected !== true) {
      this.onLog?.(createBrokerStatusLog(true));
      this.onEvent?.({
        type: 'BROKER_STATUS',
        connected: true,
        isReconnect: this.hasSeenBrokerDisconnect,
      });
    } else if (!connected && this.lastBrokerConnected === true) {
      this.hasSeenBrokerDisconnect = true;
      this.onLog?.(createBrokerStatusLog(false));
      this.onEvent?.({
        type: 'BROKER_STATUS',
        connected: false,
        isReconnect: false,
      });
    }
    this.lastBrokerConnected = connected;
  }

  confirmLightState(): void {
    this.clearLightPending();
  }

  confirmDoorState(): void {
    this.clearDoorPending();
  }

  dispose(): void {
    this.clearLightPending();
    this.clearDoorPending();
    this.watchdog.clearAll();
  }

  private clearLightPending(): void {
    this.watchdog.disarm('light');
    this.watchdog.disarm('light_retry');
    this.pendingLightAction = null;
    this.pendingLightInitiator = null;
    this.pendingLightSentAtMs = null;
  }

  private clearDoorPending(): void {
    this.watchdog.disarm('door');
    this.pendingDoorAction = null;
    this.pendingDoorInitiator = null;
    this.pendingDoorSentAtMs = null;
  }

  private emitBlocked(
    device: CommandableDevice,
    reason: 'BROKER_DOWN' | 'ESP32_OFFLINE',
    error: string
  ): void {
    this.onEvent?.({ type: 'CMD_BLOCKED', device, reason, error });
    const nowMs = this.now();
    if (nowMs - this.lastOfflineBlockLogAt >= OFFLINE_LOG_COOLDOWN_MS) {
      this.lastOfflineBlockLogAt = nowMs;
      this.onLog?.(createCommandBlockedLog(device, reason));
    }
  }

  private classifyLightOrigin(
    prev: DeviceStateModel,
    nextState: LightState,
    initiator: 'SELF' | 'REMOTE'
  ): ConfirmedOrigin | null {
    if (
      (prev.lightFsm === 'PENDING_ON' && nextState === 'ON') ||
      (prev.lightFsm === 'PENDING_OFF' && nextState === 'OFF')
    ) {
      return initiator === 'REMOTE' ? 'EXTERNAL_SYNC' : 'MANUAL_CONFIRMED';
    }
    if (prev.lightFsm === 'PENDING_ON' || prev.lightFsm === 'PENDING_OFF') {
      return initiator === 'REMOTE' ? 'EXTERNAL_SYNC' : 'EXTERNAL_OVERRIDE';
    }
    if (prev.lightState !== nextState) {
      return 'EXTERNAL_SYNC';
    }
    return null;
  }

  private classifyDoorOrigin(
    prev: DeviceStateModel,
    nextState: DoorState,
    initiator: 'SELF' | 'REMOTE'
  ): ConfirmedOrigin | null {
    if (
      (prev.doorFsm === 'PENDING_OPEN' && nextState === 'OPEN') ||
      (prev.doorFsm === 'PENDING_CLOSE' && nextState === 'CLOSED')
    ) {
      return initiator === 'REMOTE' ? 'EXTERNAL_SYNC' : 'MANUAL_CONFIRMED';
    }
    if (prev.doorFsm === 'PENDING_OPEN' || prev.doorFsm === 'PENDING_CLOSE') {
      return initiator === 'REMOTE' ? 'EXTERNAL_SYNC' : 'EXTERNAL_OVERRIDE';
    }
    if (prev.doorState !== nextState) {
      return 'EXTERNAL_SYNC';
    }
    return null;
  }
}
