import type { TranslationKey } from '../constants/translations';
import type { DeviceDomainEvent } from './commandOrchestrator';
import type { FeedbackCue } from './feedbackEngine';
import { TOAST_PRIORITY, type ToastPolicyKey, type ToastRequest } from './toastQueue';

export interface FeedbackTranslationDeps {
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
  motionAlertEnabled: boolean;
}

export interface MappedDeviceFeedback {
  cue: FeedbackCue | null;
  toast: ToastRequest | null;
  policyKey: ToastPolicyKey;
  enterSyncGrace?: boolean;
}

const EMPTY_FEEDBACK: MappedDeviceFeedback = {
  cue: null,
  toast: null,
  policyKey: 'always',
};

/**
 * Pure mapper translating headless domain events from `CommandOrchestrator`
 * into concrete sensory cues and prioritized toast requests.
 * Implements Decision 2A: silent inline pending on CMD_SENT; toast on confirm/blocked/error.
 */
export function mapDeviceEventToFeedback(
  event: DeviceDomainEvent,
  deps: FeedbackTranslationDeps
): MappedDeviceFeedback {
  const { t, motionAlertEnabled } = deps;

  switch (event.type) {
    case 'CMD_SENT':
      return {
        cue: event.device === 'LIGHT' ? 'light_tap' : 'door_tap',
        toast: null,
        policyKey: 'always',
      };

    case 'CMD_BLOCKED': {
      if (event.reason === 'PENDING_BUSY') {
        return { cue: 'cmd_busy', toast: null, policyKey: 'always' };
      }

      if (event.reason === 'BROKER_DOWN') {
        return {
          cue: 'cmd_blocked',
          policyKey: 'always',
          toast: {
            type: 'warning',
            priority: TOAST_PRIORITY.WARNING,
            title: t('notifPopupBlockedBrokerTitle'),
            description: t('notifPopupBlockedBrokerDesc'),
            dedupeKey: 'blocked-offline',
            actionTab: 'settings',
          },
        };
      }

      if (event.reason === 'ESP32_OFFLINE') {
        return {
          cue: 'cmd_blocked',
          policyKey: 'always',
          toast: {
            type: 'warning',
            priority: TOAST_PRIORITY.WARNING,
            title: t('notifPopupBlockedEspOfflineTitle'),
            description: t('notifPopupBlockedEspOfflineDesc'),
            dedupeKey: 'blocked-offline',
            actionTab: 'settings',
          },
        };
      }

      if (event.reason === 'DOOR_JAMMED') {
        return {
          cue: 'cmd_blocked',
          policyKey: 'always',
          toast: {
            type: 'error',
            priority: TOAST_PRIORITY.WARNING,
            title: t('notifPopupDoorJamTitle'),
            description: t('notifPopupDoorJamBlockedDesc'),
            dedupeKey: 'door-jam-blocked',
          },
        };
      }

      if (event.reason === 'ALREADY_IN_STATE') {
        const descKey: TranslationKey =
          event.device === 'LIGHT'
            ? event.error.includes('ON')
              ? 'notifPopupLightAlreadyOnDesc'
              : 'notifPopupLightAlreadyOffDesc'
            : event.error.includes('OPEN')
            ? 'notifPopupDoorAlreadyOpenDesc'
            : 'notifPopupDoorAlreadyClosedDesc';

        return {
          cue: 'cmd_blocked',
          policyKey: 'always',
          toast: {
            type: 'info',
            priority: TOAST_PRIORITY.INFO,
            title: t('notifPopupAlreadyInStateTitle'),
            description: t(descKey),
            dedupeKey: `already-${event.device}`,
            durationMs: 2800,
          },
        };
      }

      return {
        cue: 'cmd_blocked',
        policyKey: 'always',
        toast: {
          type: 'error',
          priority: TOAST_PRIORITY.WARNING,
          title: t('notifPopupMqttErrTitle'),
          description: event.error,
          dedupeKey: `publish-err-${event.device}`,
        },
      };
    }

    case 'LIGHT_CHANGED': {
      if (event.origin === 'EXTERNAL_OVERRIDE') {
        return {
          cue: 'light_rollback',
          policyKey: 'always',
          toast: {
            type: 'warning',
            priority: TOAST_PRIORITY.WARNING,
            title: t('notifPopupConflictTitle'),
            description: t('notifPopupConflictDesc', {
              device: t('devLightTitle'),
              state: event.state,
            }),
            dedupeKey: 'light-state',
            durationMs: 4200,
          },
        };
      }

      const isManual = event.origin === 'MANUAL_CONFIRMED';
      const titleKey: TranslationKey =
        event.state === 'ON' ? 'notifPopupLightOnTitle' : 'notifPopupLightOffTitle';
      const desc = isManual
        ? t(event.state === 'ON' ? 'notifPopupLightOnDesc' : 'notifPopupLightOffDesc')
        : t('notifPopupExternalLightDesc', { state: event.state });

      return {
        cue: isManual ? (event.state === 'ON' ? 'light_on' : 'light_off') : 'external_sync',
        policyKey: 'lightToggle',
        toast: {
          type: isManual ? 'success' : 'info',
          priority: isManual ? TOAST_PRIORITY.ACTION : TOAST_PRIORITY.INFO,
          title: t(titleKey),
          description: desc,
          dedupeKey: 'light-state',
          durationMs: 3200,
        },
      };
    }

    case 'LIGHT_REJECTED':
      return {
        cue: 'light_rollback',
        policyKey: 'always',
        toast: {
          type: 'warning',
          priority: TOAST_PRIORITY.WARNING,
          title: t('notifPopupCmdRejectedTitle'),
          description: t('notifPopupCmdRejectedDesc', {
            device: 'LIGHT',
            action: event.action,
            state: event.confirmedState,
          }),
          dedupeKey: 'light-reject',
        },
      };

    case 'LIGHT_ROLLBACK':
      return {
        cue: 'light_rollback',
        policyKey: 'always',
        toast: {
          type: 'warning',
          priority: TOAST_PRIORITY.WARNING,
          title: t('notifPopupLightRollbackTitle'),
          description: t('notifPopupLightRollbackDesc'),
          dedupeKey: 'light-rollback',
        },
      };

    case 'DOOR_CHANGED': {
      if (event.origin === 'EXTERNAL_OVERRIDE') {
        return {
          cue: 'light_rollback',
          policyKey: 'always',
          toast: {
            type: 'warning',
            priority: TOAST_PRIORITY.WARNING,
            title: t('notifPopupConflictTitle'),
            description: t('notifPopupConflictDesc', {
              device: t('devDoorTitle'),
              state: event.state,
            }),
            dedupeKey: 'door-state',
            supersedesKeys:
              event.state === 'CLOSED'
                ? ['door-left-open', 'door-jam', 'door-jam-blocked']
                : ['door-jam', 'door-jam-blocked'],
            durationMs: 4200,
          },
        };
      }

      const isManual = event.origin === 'MANUAL_CONFIRMED';
      const titleKey: TranslationKey =
        event.state === 'OPEN' ? 'notifPopupDoorOpenedTitle' : 'notifPopupDoorClosedTitle';
      const desc = isManual
        ? t(event.state === 'OPEN' ? 'notifPopupDoorOpenedDesc' : 'notifPopupDoorClosedDesc')
        : t('notifPopupExternalDoorDesc', { state: event.state });

      return {
        cue: isManual ? (event.state === 'OPEN' ? 'door_open' : 'door_close') : 'external_sync',
        policyKey: 'doorToggle',
        toast: {
          type: isManual ? 'success' : 'info',
          priority: isManual ? TOAST_PRIORITY.ACTION : TOAST_PRIORITY.INFO,
          title: t(titleKey),
          description: desc,
          dedupeKey: 'door-state',
          supersedesKeys:
            event.state === 'CLOSED'
              ? ['door-left-open', 'door-jam', 'door-jam-blocked']
              : ['door-jam', 'door-jam-blocked'],
          durationMs: 3400,
        },
      };
    }

    case 'DOOR_REJECTED':
      return {
        cue: 'light_rollback',
        policyKey: 'always',
        toast: {
          type: 'warning',
          priority: TOAST_PRIORITY.WARNING,
          title: t('notifPopupCmdRejectedTitle'),
          description: t('notifPopupCmdRejectedDesc', {
            device: 'DOOR',
            action: event.action,
            state: event.confirmedState,
          }),
          dedupeKey: 'door-reject',
        },
      };

    case 'DOOR_JAMMED':
      return {
        cue: 'door_jammed',
        policyKey: 'always',
        toast: {
          type: 'error',
          priority: TOAST_PRIORITY.CRITICAL,
          title: t('notifPopupDoorJamTitle'),
          description: t('notifPopupDoorJamDesc'),
          dedupeKey: 'door-jam',
          actionTab: 'events',
          durationMs: 6000,
        },
      };

    case 'MOTION_DETECTED':
      if (!motionAlertEnabled) {
        return { cue: 'motion_subtle', toast: null, policyKey: 'motionAlert' };
      }
      return {
        cue: 'motion_ping',
        policyKey: 'motionAlert',
        toast: {
          type: 'warning',
          priority: TOAST_PRIORITY.INFO,
          title: t('notifPopupMotionTitle'),
          description: t('notifPopupMotionDesc'),
          dedupeKey: 'motion-alert',
          durationMs: 3500,
        },
      };

    case 'RFID_ACCESS':
      if (event.result === 'DENIED') {
        return {
          cue: 'rfid_denied',
          policyKey: 'deniedAlert',
          toast: {
            type: 'error',
            priority: TOAST_PRIORITY.CRITICAL,
            title: t('notifPopupDeniedTitle'),
            description: t('notifPopupDeniedDesc', { uid: event.uid }),
            dedupeKey: 'rfid-denied',
            actionTab: 'events',
            durationMs: 6000,
          },
        };
      }
      return {
        cue: 'rfid_granted',
        policyKey: 'doorToggle',
        toast: {
          type: 'success',
          priority: TOAST_PRIORITY.ACTION,
          title: t('notifPopupRfidGrantedTitle'),
          description: t('notifPopupRfidGrantedDesc', { uid: event.uid }),
          dedupeKey: 'rfid-granted',
          durationMs: 3200,
        },
      };

    case 'ESP32_STATUS':
      if (!event.online) {
        return {
          cue: 'connection_lost',
          policyKey: 'lwtAlert',
          toast: {
            type: 'warning',
            priority: TOAST_PRIORITY.CRITICAL,
            title: t('notifPopupLwtTitle'),
            description: t('notifPopupLwtDesc'),
            dedupeKey: 'esp32-status',
            actionTab: 'settings',
            durationMs: 5500,
          },
        };
      }
      if (event.isReconnect) {
        return {
          cue: 'connection_restored',
          policyKey: 'brokerStatus',
          enterSyncGrace: true,
          toast: {
            type: 'success',
            priority: TOAST_PRIORITY.ACTION,
            title: t('notifPopupReconnectedTitle'),
            description: t('notifPopupReconnectedDesc'),
            dedupeKey: 'esp32-status',
            supersedesKeys: ['esp32-status', 'blocked-offline'],
          },
        };
      }
      return { ...EMPTY_FEEDBACK, enterSyncGrace: true };

    case 'BROKER_STATUS':
      if (!event.connected) {
        return {
          cue: 'connection_lost',
          policyKey: 'brokerStatus',
          toast: {
            type: 'warning',
            priority: TOAST_PRIORITY.WARNING,
            title: t('notifPopupMqttErrTitle'),
            description: t('notifPopupMqttErrDesc'),
            dedupeKey: 'broker-status',
            actionTab: 'settings',
          },
        };
      }
      return {
        cue: event.isReconnect ? 'connection_restored' : null,
        policyKey: 'brokerStatus',
        enterSyncGrace: true,
        toast: {
          type: 'success',
          priority: TOAST_PRIORITY.ACTION,
          title: t('notifPopupMqttOkTitle'),
          description: t('notifPopupMqttOkDesc'),
          dedupeKey: 'broker-status',
          supersedesKeys: ['broker-status', 'blocked-offline'],
          durationMs: 3000,
        },
      };

    default:
      return EMPTY_FEEDBACK;
  }
}
