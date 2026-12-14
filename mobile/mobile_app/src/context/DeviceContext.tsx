import React, { createContext, useContext, useReducer, useEffect, useCallback, useRef } from 'react';
import { MQTT_TOPICS, type DoorCommand, type LightCommand } from '@repo/contracts';
import { useMqtt } from './MqttContext';
import { useI18n } from './I18nContext';
import { useAppLogs } from './LogContext';
import { usePreferences } from './PreferencesContext';
import { useFeedback } from './FeedbackContext';
import {
  createSyncDeviceDispatch,
  deviceStateReducer,
  INITIAL_DEVICE_STATE,
  type DeviceAction,
  type DeviceStateModel,
} from '../services/deviceStateMachine';
import {
  CommandOrchestrator,
  type CommandExecutionResult,
  type DeviceDomainEvent,
  type OrchestratorDiagnosticEvent,
} from '../services/commandOrchestrator';
import {
  createDoorJamResetLog,
  createDoorLeftOpenLog,
  createSecurityAckLog,
} from '../services/activityLogMapper';
import { fetchServerColdJoinSnapshot } from '../services/coldJoinHydrator';
import { useServerApi } from './ServerApiContext';
import { createCrossTabSync, type CrossTabSyncHandle } from '../services/crossTabSync';
import { DoorOpenMonitor } from '../services/doorOpenMonitor';
import { mapDeviceEventToFeedback } from '../services/deviceEventFeedback';
import { TOAST_PRIORITY } from '../services/toastQueue';

export interface SystemAuditViewModel {
  status: 'SECURE' | 'WARNING' | 'ALERT' | 'OFFLINE';
  score: number;
  title: string;
  isSecure: boolean;
}

export function computeSystemAuditViewModel(
  state: Pick<
    DeviceStateModel,
    'brokerConnected' | 'esp32Online' | 'isSecurityAlert' | 'systemAuditScore'
  >,
  labels: {
    brokerDisconnected: string;
    espOffline: string;
    securityAlert: string;
    secureStatus: string;
  }
): SystemAuditViewModel {
  if (!state.brokerConnected || !state.esp32Online) {
    return {
      status: 'OFFLINE',
      score: 0,
      title: !state.brokerConnected ? labels.brokerDisconnected : labels.espOffline,
      isSecure: false,
    };
  }
  if (state.isSecurityAlert) {
    return {
      status: 'ALERT',
      score: state.systemAuditScore,
      title: labels.securityAlert,
      isSecure: false,
    };
  }
  return {
    status: 'SECURE',
    score: 100,
    title: labels.secureStatus,
    isSecure: true,
  };
}

export interface DeviceDiagnosticsMetrics {
  lastRttMs: number | null;
  lastTelemetryAtMs: number | null;
  malformedPayloadCount: number;
  lightRetryCount: number;
  conflictOverrideCount: number;
}

export interface DeviceContextValue extends DeviceStateModel {
  systemAudit: SystemAuditViewModel;
  diagnostics: DeviceDiagnosticsMetrics;
  resolveSecurityAlert: () => void;
  resetDoorJam: () => void;
  sendLightCommand: (targetCmd: LightCommand) => Promise<CommandExecutionResult>;
  sendDoorCommand: (targetCmd: DoorCommand) => Promise<CommandExecutionResult>;
  confirmLightState: () => void;
  confirmDoorState: () => void;
  dispatchAction: React.Dispatch<DeviceAction>;
}

const DeviceContext = createContext<DeviceContextValue | null>(null);

export const DeviceProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { t } = useI18n();
  const { isConnected, subscribe, publish } = useMqtt();
  const { client: serverApiClient, reportAuthRequired } = useServerApi();
  const { appendLog } = useAppLogs();
  const { notifCfg } = usePreferences();
  const { showToast, triggerFeedback, enterSyncGrace } = useFeedback();
  const [state, dispatch] = useReducer(deviceStateReducer, INITIAL_DEVICE_STATE);
  const [diagnostics, setDiagnostics] = React.useState<DeviceDiagnosticsMetrics>({
    lastRttMs: null,
    lastTelemetryAtMs: null,
    malformedPayloadCount: 0,
    lightRetryCount: 0,
    conflictOverrideCount: 0,
  });

  const stateRef = useRef<DeviceStateModel>(state);

  const syncDispatch = useCallback((action: DeviceAction) => {
    createSyncDeviceDispatch(stateRef, dispatch)(action);
  }, []);

  const publishRef = useRef(publish);
  publishRef.current = publish;

  const appendLogRef = useRef(appendLog);
  appendLogRef.current = appendLog;

  const tRef = useRef(t);
  tRef.current = t;

  const notifCfgRef = useRef(notifCfg);
  notifCfgRef.current = notifCfg;

  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  const triggerFeedbackRef = useRef(triggerFeedback);
  triggerFeedbackRef.current = triggerFeedback;

  const enterSyncGraceRef = useRef(enterSyncGrace);
  enterSyncGraceRef.current = enterSyncGrace;

  const crossTabSyncRef = useRef<CrossTabSyncHandle | null>(null);
  const suppressJamBroadcastRef = useRef(false);

  const handleDomainEvent = useCallback((event: DeviceDomainEvent) => {
    if (event.type === 'DOOR_JAMMED' && !suppressJamBroadcastRef.current) {
      crossTabSyncRef.current?.publish({ type: 'DOOR_JAMMED' });
    }
    const mapped = mapDeviceEventToFeedback(event, {
      t: tRef.current,
      motionAlertEnabled: notifCfgRef.current.motionAlert,
    });

    if (mapped.enterSyncGrace) {
      enterSyncGraceRef.current();
    }
    if (mapped.cue) {
      triggerFeedbackRef.current(mapped.cue);
    }
    if (mapped.toast) {
      showToastRef.current(mapped.toast, mapped.policyKey);
    }
  }, []);

  const handleDiagnostic = useCallback((diag: OrchestratorDiagnosticEvent) => {
    setDiagnostics((prev) => {
      switch (diag.type) {
        case 'COMMAND_RTT':
          return { ...prev, lastRttMs: diag.rttMs };
        case 'TELEMETRY_RECEIVED':
          return { ...prev, lastTelemetryAtMs: diag.receivedAtMs };
        case 'MALFORMED_LOG':
          return { ...prev, malformedPayloadCount: prev.malformedPayloadCount + 1 };
        case 'LIGHT_RETRY':
          return { ...prev, lightRetryCount: prev.lightRetryCount + 1 };
        case 'CONFLICT_OVERRIDE':
          return { ...prev, conflictOverrideCount: prev.conflictOverrideCount + 1 };
      }
    });
  }, []);

  const orchestratorRef = useRef<CommandOrchestrator | null>(null);
  if (!orchestratorRef.current) {
    orchestratorRef.current = new CommandOrchestrator({
      getState: () => stateRef.current,
      dispatch: syncDispatch,
      publish: (topic, payload, qos, retain) => publishRef.current(topic, payload, qos, retain),
      onLog: (draft) => {
        appendLogRef.current(
          draft.category,
          draft.level,
          draft.translationKey,
          draft.params,
          draft.rawTopic,
          draft.rawPayload
        );
      },
      onEvent: handleDomainEvent,
      onDiagnostic: handleDiagnostic,
    });
  }

  const doorMonitorRef = useRef<DoorOpenMonitor | null>(null);
  if (!doorMonitorRef.current) {
    doorMonitorRef.current = new DoorOpenMonitor({
      onAlert: (thresholdSec) => {
        const draft = createDoorLeftOpenLog(thresholdSec);
        appendLogRef.current(draft.category, draft.level, draft.translationKey, draft.params);

        if (notifCfgRef.current.doorOpen) {
          triggerFeedbackRef.current('door_left_open');
          showToastRef.current(
            {
              type: 'warning',
              priority: TOAST_PRIORITY.WARNING,
              title: tRef.current('notifPopupDoorOpenTitle'),
              description: tRef.current('notifPopupDoorOpenDynamicDesc', { sec: thresholdSec }),
              dedupeKey: 'door-left-open',
              actionTab: 'home',
              durationMs: 6000,
            },
            'doorOpen'
          );
        }
      },
    });
  }

  // Same-browser cross-tab sync for local recovery actions + instant peer state snapshots
  const pendingPeerSyncRef = useRef<{
    id: string;
    onPeerResponded: () => void;
  } | null>(null);
  const syncRequestSeqRef = useRef(0);

  useEffect(() => {
    const handle = createCrossTabSync((ev) => {
      if (ev.type === 'DOOR_JAM_RESET') {
        if (stateRef.current.doorFsm === 'JAMMED') {
          orchestratorRef.current?.confirmDoorState();
          syncDispatch({ type: 'DOOR_JAM_RESET' });
        }
      } else if (ev.type === 'DOOR_JAMMED') {
        suppressJamBroadcastRef.current = true;
        try {
          orchestratorRef.current?.syncRemoteDoorJam();
        } finally {
          suppressJamBroadcastRef.current = false;
        }
      } else if (ev.type === 'RESOLVE_SECURITY_ALERT') {
        if (stateRef.current.isSecurityAlert) {
          syncDispatch({ type: 'RESOLVE_SECURITY_ALERT' });
        }
      } else if (ev.type === 'STATE_SYNC_REQUEST') {
        if (stateRef.current.brokerConnected && orchestratorRef.current?.hasAuthoritativeState()) {
          const cur = stateRef.current;
          handle.publish({
            type: 'STATE_SYNC_RESPONSE',
            targetId: ev.requesterId,
            snapshot: {
              esp32Online: cur.esp32Online,
              lightState: cur.lightState,
              doorState: cur.doorState,
              doorJammed: cur.doorFsm === 'JAMMED',
              motionState: cur.motionState,
              lastAccessEvent: cur.lastAccessEvent,
              isSecurityAlert: cur.isSecurityAlert,
            },
          });
        }
      } else if (ev.type === 'STATE_SYNC_RESPONSE') {
        const pending = pendingPeerSyncRef.current;
        if (pending && pending.id === ev.targetId) {
          pending.onPeerResponded();
          enterSyncGraceRef.current();
          orchestratorRef.current?.applyColdJoinSnapshot(ev.snapshot);
        }
      }
    });
    crossTabSyncRef.current = handle;
    return () => {
      handle.dispose();
      crossTabSyncRef.current = null;
    };
  }, [syncDispatch]);

  // Sync Broker status to state machine & clear watchdogs on disconnect
  useEffect(() => {
    orchestratorRef.current?.handleBrokerStatus(isConnected);
  }, [isConnected]);

  // 2-tier Cold-Join / Reconnect hydration:
  //   Tier 1 (0ms): Ask any live sibling browser tab via BroadcastChannel (includes JAMMED + Security Ack)
  //   Tier 2 (350ms fallback): Fetch GET /api/logs via the shared ServerApiClient
  //     (https by default, Bearer auth; cross-device / solo tab; fail-open)
  useEffect(() => {
    if (!isConnected) {
      pendingPeerSyncRef.current = null;
      return;
    }

    let active = true;
    let peerResponded = false;
    syncRequestSeqRef.current += 1;
    const reqId = `sync_${Date.now().toString(36)}_${syncRequestSeqRef.current}`;

    const timer = setTimeout(() => {
      if (!active || peerResponded) return;
      // Phase 5F (Task F3): hydrated through the shared ServerApiClient (Bearer auth,
      // no unauthenticated raw-fetch fallback); 401 surfaces an explicit auth-required
      // state instead of silently empty data.
      void fetchServerColdJoinSnapshot({
        client: serverApiClient,
        onAuthRequired: reportAuthRequired,
      }).then((snapshot) => {
        if (active && !peerResponded && snapshot) {
          enterSyncGraceRef.current();
          orchestratorRef.current?.applyColdJoinSnapshot(snapshot);
        }
      });
    }, 350);

    pendingPeerSyncRef.current = {
      id: reqId,
      onPeerResponded: () => {
        peerResponded = true;
        clearTimeout(timer);
      },
    };

    crossTabSyncRef.current?.publish({
      type: 'STATE_SYNC_REQUEST',
      requesterId: reqId,
    });

    return () => {
      active = false;
      clearTimeout(timer);
      if (pendingPeerSyncRef.current?.id === reqId) {
        pendingPeerSyncRef.current = null;
      }
    };
  }, [isConnected, serverApiClient, reportAuthRequired]);

  // Subscribe to firmware logs + read-only command stream (contract v2.0.0)
  useEffect(() => {
    const unsubLogs = subscribe(MQTT_TOPICS.LOGS, (_topic, payload) => {
      orchestratorRef.current?.handleIncomingLog(payload);
    });
    const unsubCmds = subscribe(MQTT_TOPICS.CMD, (_topic, payload) => {
      orchestratorRef.current?.handleIncomingCommand(payload);
    });

    return () => {
      unsubLogs();
      unsubCmds();
    };
  }, [subscribe]);

  // Sync Door Left Open monitor whenever door state, connectivity, or user threshold changes
  useEffect(() => {
    const doorActiveOpen = state.canSendCommands && state.doorState === 'OPEN';
    doorMonitorRef.current?.sync(doorActiveOpen, notifCfg.doorOpenThresholdSec);
  }, [state.canSendCommands, state.doorState, notifCfg.doorOpenThresholdSec]);

  // Clear all active watchdog & door monitor timers on unmount
  useEffect(() => {
    return () => {
      orchestratorRef.current?.dispose();
      doorMonitorRef.current?.dispose();
    };
  }, []);

  const resolveSecurityAlert = useCallback(() => {
    syncDispatch({ type: 'RESOLVE_SECURITY_ALERT' });
    crossTabSyncRef.current?.publish({ type: 'RESOLVE_SECURITY_ALERT' });
    const draft = createSecurityAckLog();
    appendLogRef.current(draft.category, draft.level, draft.translationKey, draft.params);
    triggerFeedbackRef.current('security_ack');
    showToastRef.current(
      {
        type: 'success',
        priority: TOAST_PRIORITY.ACTION,
        title: tRef.current('notifPopupSecurityAckTitle'),
        description: tRef.current('notifPopupSecurityAckLocalDesc'),
        dedupeKey: 'security-ack',
        supersedesKeys: ['rfid-denied'],
        durationMs: 3200,
      },
      'securityAck'
    );
  }, [syncDispatch]);

  const resetDoorJam = useCallback(() => {
    const confirmed = stateRef.current.doorState;
    orchestratorRef.current?.confirmDoorState();
    syncDispatch({ type: 'DOOR_JAM_RESET' });
    crossTabSyncRef.current?.publish({ type: 'DOOR_JAM_RESET' });
    const draft = createDoorJamResetLog(confirmed);
    appendLogRef.current(draft.category, draft.level, draft.translationKey, draft.params);
    triggerFeedbackRef.current('door_jam_reset');
    showToastRef.current(
      {
        type: 'info',
        priority: TOAST_PRIORITY.ACTION,
        title: tRef.current('notifPopupDoorJamResetTitle'),
        description: tRef.current('notifPopupDoorJamResetDesc', { state: confirmed }),
        dedupeKey: 'door-jam-reset',
        supersedesKeys: ['door-jam', 'door-jam-blocked'],
        durationMs: 3200,
      },
      'doorToggle'
    );
  }, [syncDispatch]);

  const sendLightCommand = useCallback((targetCmd: LightCommand) => {
    return orchestratorRef.current!.sendLightCommand(targetCmd);
  }, []);

  const sendDoorCommand = useCallback((targetCmd: DoorCommand) => {
    return orchestratorRef.current!.sendDoorCommand(targetCmd);
  }, []);

  const confirmLightState = useCallback(() => {
    orchestratorRef.current?.confirmLightState();
  }, []);

  const confirmDoorState = useCallback(() => {
    orchestratorRef.current?.confirmDoorState();
  }, []);

  const systemAudit = computeSystemAuditViewModel(state, {
    brokerDisconnected: t('auditBrokerDisconnected'),
    espOffline: t('auditEspOffline'),
    securityAlert: t('auditSecurityAlert'),
    secureStatus: t('auditStatus'),
  });

  const value: DeviceContextValue = {
    ...state,
    systemAudit,
    diagnostics,
    resolveSecurityAlert,
    resetDoorJam,
    sendLightCommand,
    sendDoorCommand,
    confirmLightState,
    confirmDoorState,
    dispatchAction: syncDispatch,
  };

  return <DeviceContext.Provider value={value}>{children}</DeviceContext.Provider>;
};

export const useDevice = (): DeviceContextValue => {
  const context = useContext(DeviceContext);
  if (!context) {
    throw new Error('useDevice must be used within a DeviceProvider');
  }
  return context;
};
