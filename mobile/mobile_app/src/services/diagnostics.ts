import {
  MQTT_CONTRACT_VERSION,
  type BrokerStatus,
  type DoorFsmState,
  type LightFsmState,
} from '@repo/contracts';
import type { MqttDiagnosticError, MqttErrorCode } from './mqttErrors';

export type DiagnosticHealthLevel = 'HEALTHY' | 'DEGRADED' | 'OFFLINE';

export interface DiagnosticSnapshotInput {
  nowMs?: number;
  brokerHost: string;
  brokerPort: number;
  brokerPath: string;
  useSsl?: boolean;
  brokerStatus: BrokerStatus;
  isNetworkOffline: boolean;
  sessionClientId: string;
  sessionGen: number;
  reconnectAttempt: number;
  reconnectCount: number;
  esp32Online: boolean;
  lightFsm: LightFsmState;
  doorFsm: DoorFsmState;
  lastRttMs: number | null;
  lastTelemetryAtMs: number | null;
  malformedPayloadCount: number;
  lightRetryCount: number;
  conflictOverrideCount: number;
  storageDegraded: boolean;
  lastError: MqttDiagnosticError | null;
}

export interface DiagnosticSnapshot {
  contractVersion: string;
  capturedAtIso: string;
  healthLevel: DiagnosticHealthLevel;
  brokerEndpoint: string;
  brokerStatus: BrokerStatus;
  isNetworkOffline: boolean;
  sessionClientId: string;
  sessionGen: number;
  reconnectAttempt: number;
  reconnectCount: number;
  esp32Online: boolean;
  esp32Silent: boolean;
  lightFsm: LightFsmState;
  doorFsm: DoorFsmState;
  lastRttMs: number | null;
  lastTelemetryAgeSec: number | null;
  malformedPayloadCount: number;
  lightRetryCount: number;
  conflictOverrideCount: number;
  storageDegraded: boolean;
  lastErrorCode: MqttErrorCode | null;
}

/**
 * Builds a structured, sanitized diagnostic snapshot safe for UI display and clipboard export.
 */
export function buildDiagnosticSnapshot(input: DiagnosticSnapshotInput): DiagnosticSnapshot {
  const nowMs = input.nowMs ?? Date.now();
  const scheme = input.useSsl ? 'wss' : 'ws';
  const normalizedPath = input.brokerPath.startsWith('/') ? input.brokerPath : `/${input.brokerPath}`;
  const brokerEndpoint = `${scheme}://${input.brokerHost}:${input.brokerPort}${normalizedPath}`;

  const lastTelemetryAgeSec =
    input.lastTelemetryAtMs !== null
      ? Math.max(0, Math.floor((nowMs - input.lastTelemetryAtMs) / 1000))
      : null;

  const esp32Silent = input.brokerStatus === 'CONNECTED' && !input.esp32Online;

  let healthLevel: DiagnosticHealthLevel = 'HEALTHY';
  if (input.isNetworkOffline || input.brokerStatus !== 'CONNECTED') {
    healthLevel = 'OFFLINE';
  } else if (
    esp32Silent ||
    input.storageDegraded ||
    input.malformedPayloadCount > 0 ||
    input.doorFsm === 'JAMMED'
  ) {
    healthLevel = 'DEGRADED';
  }

  return {
    contractVersion: MQTT_CONTRACT_VERSION,
    capturedAtIso: new Date(nowMs).toISOString(),
    healthLevel,
    brokerEndpoint,
    brokerStatus: input.brokerStatus,
    isNetworkOffline: input.isNetworkOffline,
    sessionClientId: input.sessionClientId,
    sessionGen: input.sessionGen,
    reconnectAttempt: input.reconnectAttempt,
    reconnectCount: input.reconnectCount,
    esp32Online: input.esp32Online,
    esp32Silent,
    lightFsm: input.lightFsm,
    doorFsm: input.doorFsm,
    lastRttMs: input.lastRttMs,
    lastTelemetryAgeSec,
    malformedPayloadCount: input.malformedPayloadCount,
    lightRetryCount: input.lightRetryCount,
    conflictOverrideCount: input.conflictOverrideCount,
    storageDegraded: input.storageDegraded,
    lastErrorCode: input.lastError?.code ?? null,
  };
}

export function formatDiagnosticJson(snapshot: DiagnosticSnapshot): string {
  return JSON.stringify(snapshot, null, 2);
}
