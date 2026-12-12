import { describe, it, expect } from 'vitest';
import { translations, formatTranslation, type TranslationKey } from '../../constants/translations';
import { mapDeviceEventToFeedback } from '../deviceEventFeedback';
import { TOAST_PRIORITY } from '../toastQueue';

const t = (key: TranslationKey, params?: Record<string, string | number>) =>
  formatTranslation(translations.vi[key], params);

describe('DeviceEventFeedback Mapper (Decision 2A — Clean Manual UX + Sensory Routing)', () => {
  it('[FeedbackMap][ManualPending] emits tap cue ONLY on CMD_SENT (no noisy Executing toast per Decision 2A)', () => {
    const lightSent = mapDeviceEventToFeedback(
      { type: 'CMD_SENT', device: 'LIGHT', action: 'ON' },
      { t, motionAlertEnabled: true }
    );
    expect(lightSent.cue).toBe('light_tap');
    expect(lightSent.toast).toBeNull();

    const doorSent = mapDeviceEventToFeedback(
      { type: 'CMD_SENT', device: 'DOOR', action: 'OPEN' },
      { t, motionAlertEnabled: true }
    );
    expect(doorSent.cue).toBe('door_tap');
    expect(doorSent.toast).toBeNull();
  });

  it('[FeedbackMap][ManualVsExternal] distinguishes MANUAL_CONFIRMED success cue/toast from softer EXTERNAL_SYNC', () => {
    const manualOn = mapDeviceEventToFeedback(
      { type: 'LIGHT_CHANGED', state: 'ON', origin: 'MANUAL_CONFIRMED' },
      { t, motionAlertEnabled: true }
    );
    expect(manualOn.cue).toBe('light_on');
    expect(manualOn.policyKey).toBe('lightToggle');
    expect(manualOn.toast?.type).toBe('success');
    expect(manualOn.toast?.priority).toBe(TOAST_PRIORITY.ACTION);

    const externalOn = mapDeviceEventToFeedback(
      { type: 'LIGHT_CHANGED', state: 'ON', origin: 'EXTERNAL_SYNC' },
      { t, motionAlertEnabled: true }
    );
    expect(externalOn.cue).toBe('external_sync');
    expect(externalOn.toast?.type).toBe('info');
    expect(externalOn.toast?.priority).toBe(TOAST_PRIORITY.INFO);

    const manualClose = mapDeviceEventToFeedback(
      { type: 'DOOR_CHANGED', state: 'CLOSED', origin: 'MANUAL_CONFIRMED' },
      { t, motionAlertEnabled: true }
    );
    expect(manualClose.cue).toBe('door_close');
    expect(manualClose.policyKey).toBe('doorToggle');
    expect(manualClose.toast?.type).toBe('success');
  });

  it('[FeedbackMap][Blocked] routes offline taps to Settings shortcut with mandatory always-visible warning toast', () => {
    const blockedBroker = mapDeviceEventToFeedback(
      { type: 'CMD_BLOCKED', device: 'LIGHT', reason: 'BROKER_DOWN', error: 'err' },
      { t, motionAlertEnabled: true }
    );
    expect(blockedBroker.cue).toBe('cmd_blocked');
    expect(blockedBroker.policyKey).toBe('always');
    expect(blockedBroker.toast?.actionTab).toBe('settings');
    expect(blockedBroker.toast?.title).toBe(translations.vi.notifPopupBlockedBrokerTitle);

    const blockedBusy = mapDeviceEventToFeedback(
      { type: 'CMD_BLOCKED', device: 'DOOR', reason: 'PENDING_BUSY', error: 'busy' },
      { t, motionAlertEnabled: true }
    );
    expect(blockedBusy.cue).toBe('cmd_busy');
    expect(blockedBusy.toast).toBeNull();
  });

  it('[FeedbackMap][CriticalAndMotion] elevates RFID DENIED & DOOR JAM to CRITICAL and adapts MOTION cue to Away Mode', () => {
    const denied = mapDeviceEventToFeedback(
      { type: 'RFID_ACCESS', uid: 'DEADBEEF', result: 'DENIED' },
      { t, motionAlertEnabled: true }
    );
    expect(denied.cue).toBe('rfid_denied');
    expect(denied.policyKey).toBe('deniedAlert');
    expect(denied.toast?.priority).toBe(TOAST_PRIORITY.CRITICAL);
    expect(denied.toast?.actionTab).toBe('events');

    const jam = mapDeviceEventToFeedback(
      { type: 'DOOR_JAMMED' },
      { t, motionAlertEnabled: true }
    );
    expect(jam.cue).toBe('door_jammed');
    expect(jam.policyKey).toBe('always');
    expect(jam.toast?.priority).toBe(TOAST_PRIORITY.CRITICAL);

    // Motion in Home mode (motionAlertEnabled=false) stays silent subtle haptic without toast
    const motionHome = mapDeviceEventToFeedback(
      { type: 'MOTION_DETECTED' },
      { t, motionAlertEnabled: false }
    );
    expect(motionHome.cue).toBe('motion_subtle');
    expect(motionHome.toast).toBeNull();

    // Motion in Away mode (motionAlertEnabled=true) plays radar ping + toast
    const motionAway = mapDeviceEventToFeedback(
      { type: 'MOTION_DETECTED' },
      { t, motionAlertEnabled: true }
    );
    expect(motionAway.cue).toBe('motion_ping');
    expect(motionAway.policyKey).toBe('motionAlert');
    expect(motionAway.toast?.type).toBe('warning');
  });

  it('[FeedbackMap][ConflictOverride] surfaces explicit warning toast when another user or rule overrides a pending command', () => {
    const conflict = mapDeviceEventToFeedback(
      { type: 'DOOR_CHANGED', state: 'CLOSED', origin: 'EXTERNAL_OVERRIDE' },
      { t, motionAlertEnabled: true }
    );
    expect(conflict.cue).toBe('light_rollback');
    expect(conflict.policyKey).toBe('always');
    expect(conflict.toast?.type).toBe('warning');
    expect(conflict.toast?.priority).toBe(TOAST_PRIORITY.WARNING);
    expect(conflict.toast?.title).toBe(translations.vi.notifPopupConflictTitle);
  });
});
