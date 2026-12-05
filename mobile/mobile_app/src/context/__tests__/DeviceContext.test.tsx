// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { renderHook, act, cleanup } from '@testing-library/react';
import { MqttProvider, useMqtt } from '../MqttContext';
import { DeviceProvider, useDevice } from '../DeviceContext';
import { MQTT_TOPICS } from '@repo/contracts';
import { pahoMock } from '../../__tests__/pahoMock';

vi.mock('paho-mqtt', async () => {
  const { MockPahoClient, MockPahoMessage } = await import('../../__tests__/pahoMock');
  return { default: { Client: MockPahoClient, Message: MockPahoMessage } };
});

const useHarness = () => ({ device: useDevice(), mqtt: useMqtt() });

const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <MqttProvider>
    <DeviceProvider>{children}</DeviceProvider>
  </MqttProvider>
);

/** Connect broker + bring ESP32 ONLINE so controls are unlocked. */
async function setupOnlineSystem() {
  pahoMock.behavior = 'success';
  const harness = renderHook(() => useHarness(), { wrapper: Wrapper });
  act(() => {
    harness.result.current.mqtt.connect({ host: '192.0.2.10' });
  });
  expect(harness.result.current.mqtt.isConnected).toBe(true);
  act(() => {
    pahoMock
      .lastClient()
      .receiveMessage(
        MQTT_TOPICS.LOGS,
        JSON.stringify({ device: 'SYSTEM', id: 0, action: 'ONLINE', success: true, data: {} })
      );
  });
  expect(harness.result.current.device.esp32Online).toBe(true);
  expect(harness.result.current.device.canSendCommands).toBe(true);
  return harness;
}

describe('DeviceContext — smarthome/logs ingestion & watchdog lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    pahoMock.reset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    pahoMock.reset();
  });

  it('starts offline and marks ESP32 online from a SYSTEM ONLINE log on smarthome/logs', async () => {
    const { result } = await setupOnlineSystem();
    const device = result.current.device;
    expect(device.brokerConnected).toBe(true);
    expect(device.systemAudit.status).toBe('SECURE');
    expect(device.systemAudit.score).toBe(100);
    expect(device.systemAudit.isSecure).toBe(true);
  });

  it('disarms an armed watchdog when the door state confirmation arrives on smarthome/logs', async () => {
    const { result } = await setupOnlineSystem();
    let watchdogFired = false;

    act(() => {
      result.current.device.armWatchdog('door', {
        timeoutMs: 4000,
        onTimeout: () => {
          watchdogFired = true;
        },
      });
    });

    act(() => {
      pahoMock
        .lastClient()
        .receiveMessage(
          MQTT_TOPICS.LOGS,
          JSON.stringify({ device: 'DOOR', id: 1, action: 'OPEN', success: true, data: {} })
        );
    });
    expect(result.current.device.doorState).toBe('OPEN');
    expect(result.current.device.doorFsm).toBe('OPEN');

    // Confirmed state must have disarmed the watchdog: advancing past the
    // timeout must NOT fire the rollback/jam callback.
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(watchdogFired).toBe(false);
  });

  it('rolls the door FSM back to its verified state when the log reports success: false', async () => {
    const { result } = await setupOnlineSystem();
    let watchdogFired = false;

    // Simulate an in-flight command with an armed watchdog
    act(() => {
      result.current.device.dispatchAction({ type: 'DOOR_CMD_SENT', targetState: 'OPEN' });
      result.current.device.armWatchdog('door', {
        timeoutMs: 4000,
        onTimeout: () => {
          watchdogFired = true;
        },
      });
    });
    expect(result.current.device.doorFsm).toBe('PENDING_OPEN');

    // ESP32 rejects the command: DOOR_JAM_RESET must restore the verified state
    act(() => {
      pahoMock
        .lastClient()
        .receiveMessage(
          MQTT_TOPICS.LOGS,
          JSON.stringify({ device: 'DOOR', id: 1, action: 'OPEN', success: false, data: {} })
        );
    });
    expect(result.current.device.doorFsm).toBe('CLOSED'); // verified state, not JAMMED
    expect(result.current.device.doorState).toBe('CLOSED');

    // The watchdog was disarmed by the rollback, so no JAMMED cascade fires
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(watchdogFired).toBe(false);
  });

  it('rolls the light FSM back when the log reports success: false', async () => {
    const { result } = await setupOnlineSystem();

    act(() => {
      result.current.device.dispatchAction({ type: 'LIGHT_CMD_SENT', targetState: 'ON' });
      result.current.device.armWatchdog('light', { timeoutMs: 3000, onTimeout: () => {} });
    });
    expect(result.current.device.lightFsm).toBe('PENDING_ON');

    act(() => {
      pahoMock
        .lastClient()
        .receiveMessage(
          MQTT_TOPICS.LOGS,
          JSON.stringify({ device: 'LIGHT', id: 1, action: 'ON', success: false, data: {} })
        );
    });
    expect(result.current.device.lightFsm).toBe('OFF'); // rolled back to verified state
  });

  it('raises a security alert on RFID DENIED and clears it via resolveSecurityAlert', async () => {
    const { result } = await setupOnlineSystem();

    act(() => {
      pahoMock.lastClient().receiveMessage(
        MQTT_TOPICS.LOGS,
        JSON.stringify({
          device: 'RFID_READER',
          id: 1,
          action: 'RFID_TAG_DETECTED',
          success: false,
          data: { tagId: 'A1B2C3D4', tagLen: 4, result: 'DENIED' },
        })
      );
    });
    expect(result.current.device.isSecurityAlert).toBe(true);
    expect(result.current.device.lastAccessEvent).toEqual({ uid: 'A1B2C3D4', result: 'DENIED' });
    expect(result.current.device.systemAudit.status).toBe('ALERT');
    expect(result.current.device.systemAudit.score).toBe(40);

    act(() => {
      result.current.device.resolveSecurityAlert();
    });
    expect(result.current.device.isSecurityAlert).toBe(false);
    expect(result.current.device.systemAudit.score).toBe(100);
  });

  it('drops back to OFFLINE audit state when the ESP32 announces OFFLINE (Last Will)', async () => {
    const { result } = await setupOnlineSystem();

    act(() => {
      pahoMock
        .lastClient()
        .receiveMessage(
          MQTT_TOPICS.LOGS,
          JSON.stringify({ device: 'SYSTEM', id: 0, action: 'OFFLINE', success: true, data: {} })
        );
    });
    expect(result.current.device.esp32Online).toBe(false);
    expect(result.current.device.canSendCommands).toBe(false);
    expect(result.current.device.systemAudit.status).toBe('OFFLINE');
    expect(result.current.device.systemAudit.score).toBe(0);
  });
});
