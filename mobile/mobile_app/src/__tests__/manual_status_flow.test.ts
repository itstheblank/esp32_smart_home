import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ASYNC_CONFIG, MQTT_TOPICS } from '@repo/contracts';
import {
  INITIAL_DEVICE_STATE,
  createSyncDeviceDispatch,
  deviceStateReducer,
  type DeviceAction,
  type DeviceStateModel,
} from '../services/deviceStateMachine';
import { CommandOrchestrator, type PublishFn } from '../services/commandOrchestrator';
import { mapDeviceEventToFeedback } from '../services/deviceEventFeedback';
import {
  ToastQueueEngine,
  shouldEmitToastForPolicy,
  type ActiveToast,
} from '../services/toastQueue';
import {
  FeedbackEngine,
  type HapticPattern,
  type SoundCue,
} from '../services/feedbackEngine';
import { DoorOpenMonitor } from '../services/doorOpenMonitor';
import {
  DEFAULT_NOTIFICATION_CONFIG,
  DEFAULT_SENSORY_CONFIG,
} from '../services/appStorage';
import {
  translations,
  formatTranslation,
  type TranslationKey,
} from '../constants/translations';
import type { ActivityLogDraft } from '../services/activityLogMapper';

const t = (key: TranslationKey, params?: Record<string, string | number>) =>
  formatTranslation(translations.vi[key], params);

/**
 * Full manual Light ON/OFF and Door OPEN/CLOSE status reporting harness:
 * Combines CommandOrchestrator + createSyncDeviceDispatch + mapDeviceEventToFeedback
 * + ToastQueueEngine + FeedbackEngine + DoorOpenMonitor + ActivityLog emission,
 * with a delayed React commit (16ms) and 0ms localhost fake_esp32 echo!
 */
function createFullManualStatusRig() {
  let now = 2000; // past boot grace unless explicitly re-entered
  const stateRef = {
    current: {
      ...INITIAL_DEVICE_STATE,
      brokerConnected: true,
      esp32Online: true,
      canSendCommands: true,
      systemAuditScore: 100,
    } as DeviceStateModel,
  };

  // Simulate React 19 batched useReducer: committedState updates 16ms later
  let committedState = stateRef.current;
  const reactDispatch = (action: DeviceAction) => {
    setTimeout(() => {
      committedState = deviceStateReducer(committedState, action);
    }, 16);
  };

  const syncDispatch = createSyncDeviceDispatch(stateRef, reactDispatch);

  const toastQueue = new ToastQueueEngine({ maxPending: 3 });
  const toastHistory: ActiveToast[] = [];
  const haptics: HapticPattern[] = [];
  const sounds: SoundCue[] = [];
  const logs: ActivityLogDraft[] = [];

  const feedbackEngine = new FeedbackEngine({
    getConfig: () => DEFAULT_SENSORY_CONFIG,
    haptics: { trigger: (p) => { haptics.push(p); } },
    sound: { play: (c) => { sounds.push(c); }, unlock: () => {} },
    now: () => now,
    bootGraceMs: 1500,
  });

  const doorMonitor = new DoorOpenMonitor({
    now: () => now,
    onAlert: (sec) => {
      feedbackEngine.trigger('door_left_open');
      const toast = toastQueue.enqueue({
        type: 'warning',
        priority: 2,
        title: t('notifPopupDoorOpenTitle'),
        description: t('notifPopupDoorOpenDynamicDesc', { sec }),
        dedupeKey: 'door-left-open',
        actionTab: 'home',
      });
      toastHistory.push(toast);
    },
  });

  let replyMode: 'instant_ok' | 'reject' | 'timeout' = 'instant_ok';

  const publish: PublishFn = async (_topic, payload) => {
    if (replyMode === 'timeout') return;
    const cmd = JSON.parse(payload);
    // Simulate 0ms localhost fake_esp32 reply arriving BEFORE React's 16ms render commit!
    orchestrator.handleIncomingLog(
      JSON.stringify({
        device: cmd.device,
        id: cmd.id,
        action: cmd.action,
        success: replyMode === 'instant_ok',
        data: {},
      })
    );
  };

  const orchestrator = new CommandOrchestrator({
    getState: () => stateRef.current,
    dispatch: syncDispatch,
    publish,
    now: () => now,
    onLog: (draft) => logs.push(draft),
    onEvent: (event) => {
      const mapped = mapDeviceEventToFeedback(event, {
        t,
        motionAlertEnabled: DEFAULT_NOTIFICATION_CONFIG.motionAlert,
      });
      if (mapped.enterSyncGrace) {
        feedbackEngine.enterSyncGrace();
      }
      if (mapped.cue) {
        feedbackEngine.trigger(mapped.cue);
      }
      if (mapped.toast && shouldEmitToastForPolicy(mapped.policyKey, DEFAULT_NOTIFICATION_CONFIG)) {
        const active = toastQueue.enqueue(mapped.toast);
        toastHistory.push(active);
      }
    },
  });

  return {
    orchestrator,
    toastQueue,
    toastHistory,
    haptics,
    sounds,
    logs,
    doorMonitor,
    getState: () => stateRef.current,
    getCommittedState: () => committedState,
    setReplyMode: (mode: 'instant_ok' | 'reject' | 'timeout') => {
      replyMode = mode;
    },
    advance: (ms: number) => {
      now += ms;
      vi.advanceTimersByTime(ms);
    },
    dispose: () => {
      orchestrator.dispose();
      doorMonitor.dispose();
    },
  };
}

describe('Manual Light & Door Status Reporting E2E Pipeline (0ms RTT + Toast + Sensory + Watchdog)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('[ManualStatus][Light] reports ON and OFF with MANUAL_CONFIRMED success toasts, directional chimes, and Activity Logs even at 0ms RTT', async () => {
    const rig = createFullManualStatusRig();
    rig.advance(2000);

    // Manual Light ON
    const onRes = await rig.orchestrator.sendLightCommand('ON');
    expect(onRes.success).toBe(true);
    expect(rig.getState().lightState).toBe('ON');
    expect(rig.getState().lastLightOrigin).toBe('MANUAL_CONFIRMED');
    expect(rig.toastQueue.getCurrent()?.type).toBe('success');
    expect(rig.toastQueue.getCurrent()?.title).toBe('Đèn Chiếu Sáng: Đã BẬT (ON)');
    expect(rig.sounds).toEqual(['switchTap', 'lightOn']);

    // Manual Light OFF
    rig.advance(250);
    const offRes = await rig.orchestrator.sendLightCommand('OFF');
    expect(offRes.success).toBe(true);
    expect(rig.getState().lightState).toBe('OFF');
    expect(rig.getState().lastLightOrigin).toBe('MANUAL_CONFIRMED');
    expect(rig.toastQueue.getCurrent()?.type).toBe('success');
    expect(rig.toastQueue.getCurrent()?.title).toBe('Đèn Chiếu Sáng: Đã TẮT (OFF)');
    expect(rig.sounds).toEqual(['switchTap', 'lightOn', 'switchTap', 'lightOff']);

    expect(rig.logs.map((l) => [l.translationKey, l.params])).toEqual([
      ['LOG_LIGHT_STATE', { state: 'ON' }],
      ['LOG_LIGHT_CMD', { state: 'ON' }],
      ['LOG_LIGHT_STATE', { state: 'OFF' }],
      ['LOG_LIGHT_CMD', { state: 'OFF' }],
    ]);
    rig.dispose();
  });

  it('[ManualStatus][Door] reports OPEN, 30s Left-Open warning, and CLOSE with accurate toasts, chimes, and timer cleanup', async () => {
    const rig = createFullManualStatusRig();
    rig.advance(2000);

    // Manual Door OPEN
    const openRes = await rig.orchestrator.sendDoorCommand('OPEN');
    expect(openRes.success).toBe(true);
    expect(rig.getState().doorState).toBe('OPEN');
    expect(rig.getState().lastDoorOrigin).toBe('MANUAL_CONFIRMED');
    expect(rig.getState().doorOpenedAt).not.toBeNull();
    expect(rig.toastQueue.getCurrent()?.type).toBe('success');
    expect(rig.toastQueue.getCurrent()?.title).toBe('Cửa Đã Mở Thành Công (OPEN)');
    expect(rig.sounds).toEqual(['doorActuate', 'doorOpen']);

    // Sync DoorOpenMonitor with 30s threshold -> fires warning at 30s
    rig.doorMonitor.sync(true, 30);
    rig.advance(30_000);
    expect(rig.toastQueue.getCurrent()?.type).toBe('warning');
    expect(rig.toastQueue.getCurrent()?.title).toBe('Cửa Chưa Đóng Quá Lâu');
    expect(rig.toastQueue.getCurrent()?.description).toContain('30');
    expect(rig.sounds).toContain('reminderDouble');

    // Manual Door CLOSE -> clears timer & reports secure closure
    rig.advance(500);
    const closeRes = await rig.orchestrator.sendDoorCommand('CLOSE');
    expect(closeRes.success).toBe(true);
    expect(rig.getState().doorState).toBe('CLOSED');
    expect(rig.getState().lastDoorOrigin).toBe('MANUAL_CONFIRMED');
    expect(rig.getState().doorOpenedAt).toBeNull();
    rig.doorMonitor.sync(false, 30);

    // Dismissing warning promotes/replaces cleanly; verify Door Closed toast was emitted
    expect(rig.toastHistory.some((item) => item.title === 'Cửa Đã Đóng An Toàn (CLOSED)')).toBe(true);
    expect(rig.sounds[rig.sounds.length - 1]).toBe('doorClose');
    rig.dispose();
  });

  it('[ManualStatus][Failures] reports Light 3s rollback, Door 4s JAMMED critical alert, hardware reject, and offline blocked warning', async () => {
    const rig = createFullManualStatusRig();
    rig.advance(2000);

    // 1. Hardware rejects LIGHT ON (success: false)
    rig.setReplyMode('reject');
    await rig.orchestrator.sendLightCommand('ON');
    expect(rig.getState().lightFsm).toBe('OFF');
    expect(rig.toastQueue.getCurrent()?.title).toBe('Thiết Bị Từ Chối Lệnh');

    // 2. Light 3s timeout -> Rollback warning toast + rollback sound
    rig.setReplyMode('timeout');
    rig.advance(500);
    await rig.orchestrator.sendLightCommand('ON');
    expect(rig.getState().lightFsm).toBe('PENDING_ON');
    rig.advance(ASYNC_CONFIG.WATCHDOG_LIGHT_MS);
    expect(rig.getState().lightFsm).toBe('OFF');
    expect(rig.toastQueue.getCurrent()?.title).toBe('Rollback Đèn Chiếu Sáng');
    expect(rig.sounds).toContain('rollback');

    // 3. Door 4s timeout -> JAMMED critical toast + criticalAlert sound
    rig.advance(1000);
    await rig.orchestrator.sendDoorCommand('OPEN');
    expect(rig.getState().doorFsm).toBe('PENDING_OPEN');
    rig.advance(ASYNC_CONFIG.WATCHDOG_DOOR_MS);
    expect(rig.getState().doorFsm).toBe('JAMMED');
    expect(rig.toastQueue.getCurrent()?.type).toBe('error');
    expect(rig.toastQueue.getCurrent()?.title).toBe('Cảnh Báo Kẹt Chốt Cửa');
    expect(rig.sounds).toContain('criticalAlert');

    // 4. ESP32 goes offline -> manual tap reports ESP32 OFFLINE with Settings shortcut
    rig.orchestrator.handleIncomingLog(
      JSON.stringify({ device: 'SYSTEM', id: 0, action: 'OFFLINE', success: true, data: {} })
    );
    rig.toastQueue.clear();
    rig.advance(1000);
    const blocked = await rig.orchestrator.sendLightCommand('ON');
    expect(blocked.success).toBe(false);
    expect(blocked.reason).toBe('ESP32_OFFLINE');
    expect(rig.toastQueue.getCurrent()?.title).toBe('Thiết Bị Ngoại Tuyến');
    expect(rig.toastQueue.getCurrent()?.actionTab).toBe('settings');
    expect(rig.sounds[rig.sounds.length - 1]).toBe('blocked');
    rig.dispose();
  });
});
