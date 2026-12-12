import { describe, it, expect } from 'vitest';
import {
  buildDiagnosticSnapshot,
  formatDiagnosticJson,
  type DiagnosticSnapshotInput,
} from '../diagnostics';

function makeInput(overrides: Partial<DiagnosticSnapshotInput> = {}): DiagnosticSnapshotInput {
  return {
    nowMs: 100_000,
    brokerHost: '127.0.0.1',
    brokerPort: 8083,
    brokerPath: '/mqtt',
    brokerStatus: 'CONNECTED',
    isNetworkOffline: false,
    sessionClientId: 'App_Mobile_web_a1b2c3d4e5f6',
    sessionGen: 2,
    reconnectAttempt: 0,
    reconnectCount: 1,
    esp32Online: true,
    lightFsm: 'ON',
    doorFsm: 'CLOSED',
    lastRttMs: 42,
    lastTelemetryAtMs: 95_000,
    malformedPayloadCount: 0,
    lightRetryCount: 0,
    conflictOverrideCount: 0,
    storageDegraded: false,
    lastError: null,
    ...overrides,
  };
}

describe('DiagnosticsService (Structured Troubleshoot Snapshot & Health Assessment)', () => {
  it('[Diagnostics][Healthy] computes HEALTHY status, endpoint string, and telemetry age in seconds', () => {
    const snap = buildDiagnosticSnapshot(makeInput());
    expect(snap.healthLevel).toBe('HEALTHY');
    expect(snap.brokerEndpoint).toBe('ws://127.0.0.1:8083/mqtt');
    expect(snap.lastTelemetryAgeSec).toBe(5);
    expect(snap.esp32Silent).toBe(false);
    expect(snap.lastRttMs).toBe(42);
  });

  it('[Diagnostics][DegradedAndOffline] distinguishes OFFLINE broker from DEGRADED (ESP32 silent / storage degraded / malformed flood)', () => {
    const offline = buildDiagnosticSnapshot(
      makeInput({ brokerStatus: 'DISCONNECTED', esp32Online: false })
    );
    expect(offline.healthLevel).toBe('OFFLINE');

    const espSilent = buildDiagnosticSnapshot(
      makeInput({ esp32Online: false, lastTelemetryAtMs: null })
    );
    expect(espSilent.healthLevel).toBe('DEGRADED');
    expect(espSilent.esp32Silent).toBe(true);

    const storageWarn = buildDiagnosticSnapshot(
      makeInput({ storageDegraded: true, malformedPayloadCount: 3 })
    );
    expect(storageWarn.healthLevel).toBe('DEGRADED');
    expect(storageWarn.malformedPayloadCount).toBe(3);
  });

  it('[Diagnostics][Export] serializes valid JSON with contractVersion v2.0.0 and omits stack traces', () => {
    const snap = buildDiagnosticSnapshot(
      makeInput({
        lastError: {
          code: 'WS_UNREACHABLE',
          rawMessage: 'Socket closed',
          messageKey: 'errWsUnreachable',
          hintKey: 'hintWsUnreachable',
          retriable: true,
          occurredAtMs: 90_000,
        },
      })
    );
    const json = formatDiagnosticJson(snap);
    const parsed = JSON.parse(json);
    expect(parsed.contractVersion).toBe('2.0.0');
    expect(parsed.sessionClientId).toBe('App_Mobile_web_a1b2c3d4e5f6');
    expect(parsed.lastErrorCode).toBe('WS_UNREACHABLE');
    expect(json).not.toContain('Error:');
  });
});
