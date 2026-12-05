// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { renderHook, act, cleanup } from '@testing-library/react';
import { MqttProvider, useMqtt } from '../MqttContext';
import { DeviceProvider, useDevice } from '../DeviceContext';
import { useMqttCommand } from '../../hooks/useMqttCommand';
import { MQTT_TOPICS, DEFAULT_DEVICE_IDS } from '@repo/contracts';
import { pahoMock } from '../../__tests__/pahoMock';

vi.mock('paho-mqtt', async () => {
  const { MockPahoClient, MockPahoMessage } = await import('../../__tests__/pahoMock');
  return { default: { Client: MockPahoClient, Message: MockPahoMessage } };
});

const useHarness = () => ({
  cmd: useMqttCommand(),
  mqtt: useMqtt(),
  device: useDevice(),
});

const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <MqttProvider>
    <DeviceProvider>{children}</DeviceProvider>
  </MqttProvider>
);

async function setupOnlineSystem() {
  pahoMock.behavior = 'success';
  const harness = renderHook(() => useHarness(), { wrapper: Wrapper });
  act(() => {
    harness.result.current.mqtt.connect({ host: '192.0.2.10' });
  });
  act(() => {
    pahoMock
      .lastClient()
      .receiveMessage(
        MQTT_TOPICS.LOGS,
        JSON.stringify({ device: 'SYSTEM', id: 0, action: 'ONLINE', success: true, data: {} })
      );
  });
  return harness;
}

const receiveLog = (payload: Record<string, unknown>) => {
  pahoMock.lastClient().receiveMessage(MQTT_TOPICS.LOGS, JSON.stringify(payload));
};

describe('useMqttCommand — optimistic commands, watchdog & rollback (contract v2.0.0)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    pahoMock.reset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    pahoMock.reset();
  });

  it('blocks commands while the ESP32 is offline', async () => {
    pahoMock.behavior = 'success';
    const { result } = renderHook(() => useHarness(), { wrapper: Wrapper });
    act(() => {
      result.current.mqtt.connect({ host: '192.0.2.10' });
    });
    // Broker connected but SYSTEM ONLINE not received yet
    let doorResult: { success: boolean; error?: string } | null = null;
    await act(async () => {
      doorResult = await result.current.cmd.sendDoorCommand('OPEN');
    });
    expect(doorResult!.success).toBe(false);
    expect(doorResult!.error).toContain('ngoại tuyến');
    expect(pahoMock.sentMessages).toEqual([]); // nothing published
  });

  it('publishes the contract v2 command JSON to smarthome/cmd and arms the door watchdog', async () => {
    const { result } = await setupOnlineSystem();

    let doorResult: { success: boolean } | null = null;
    await act(async () => {
      doorResult = await result.current.cmd.sendDoorCommand('OPEN');
    });
    expect(doorResult!.success).toBe(true);
    expect(pahoMock.sentMessages).toEqual([
      {
        topic: MQTT_TOPICS.CMD,
        payload: JSON.stringify({
          device: 'DOOR',
          id: DEFAULT_DEVICE_IDS.DOOR,
          action: 'OPEN',
          data: {},
        }),
      },
    ]);
    expect(result.current.cmd.isDoorPending).toBe(true);
    expect(result.current.device.doorFsm).toBe('PENDING_OPEN');

    // Watchdog armed: advancing past WATCHDOG_DOOR_MS without confirmation jams the door
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(result.current.device.doorFsm).toBe('JAMMED');
  });

  it('disarms the door watchdog when the confirmation arrives on smarthome/logs', async () => {
    const { result } = await setupOnlineSystem();

    await act(async () => {
      await result.current.cmd.sendDoorCommand('OPEN');
    });
    expect(result.current.device.doorFsm).toBe('PENDING_OPEN');

    act(() => {
      receiveLog({ device: 'DOOR', id: 1, action: 'OPEN', success: true, data: {} });
    });
    expect(result.current.device.doorFsm).toBe('OPEN');
    expect(result.current.cmd.isDoorPending).toBe(false);

    // Watchdog disarmed: no JAMMED after the timeout window
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(result.current.device.doorFsm).toBe('OPEN');
  });

  it('rolls the door back on success: false instead of jamming', async () => {
    const { result } = await setupOnlineSystem();

    // Open + confirm first so the door is verified OPEN before closing
    await act(async () => {
      await result.current.cmd.sendDoorCommand('OPEN');
    });
    act(() => {
      receiveLog({ device: 'DOOR', id: 1, action: 'OPEN', success: true, data: {} });
    });
    expect(result.current.device.doorFsm).toBe('OPEN');

    await act(async () => {
      await result.current.cmd.sendDoorCommand('CLOSE');
    });
    expect(result.current.device.doorFsm).toBe('PENDING_CLOSE');

    act(() => {
      receiveLog({ device: 'DOOR', id: 1, action: 'CLOSE', success: false, data: {} });
    });
    // Rollback restores the verified state (door was verified OPEN); watchdog
    // disarmed -> never JAMMED
    expect(result.current.device.doorFsm).toBe('OPEN');
    expect(result.current.cmd.isDoorPending).toBe(false);
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(result.current.device.doorFsm).toBe('OPEN');
  });

  it('rolls the light back on success: false', async () => {
    const { result } = await setupOnlineSystem();

    let lightResult: { success: boolean } | null = null;
    await act(async () => {
      lightResult = await result.current.cmd.sendLightCommand('ON');
    });
    expect(lightResult!.success).toBe(true);
    expect(pahoMock.sentMessages).toEqual([
      {
        topic: MQTT_TOPICS.CMD,
        payload: JSON.stringify({
          device: 'LIGHT',
          id: DEFAULT_DEVICE_IDS.LIGHT,
          action: 'ON',
          data: {},
        }),
      },
    ]);
    expect(result.current.device.lightFsm).toBe('PENDING_ON');

    act(() => {
      receiveLog({ device: 'LIGHT', id: 1, action: 'ON', success: false, data: {} });
    });
    expect(result.current.device.lightFsm).toBe('OFF');
    expect(result.current.cmd.isLightPending).toBe(false);
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(result.current.device.lightFsm).toBe('OFF');
  });

  it('confirms light state via confirmLightState and disarms the pending watchdog', async () => {
    const { result } = await setupOnlineSystem();

    await act(async () => {
      await result.current.cmd.sendLightCommand('ON');
    });
    expect(result.current.device.lightFsm).toBe('PENDING_ON');

    // Firmware never confirms; hook exposes manual confirmation escape hatch
    act(() => {
      result.current.cmd.confirmLightState();
    });
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    // Watchdog was disarmed: FSM stays PENDING (no rollback fired)
    expect(result.current.device.lightFsm).toBe('PENDING_ON');
  });

  it('rolls back and reports failure when publish throws mid-command', async () => {
    const { result } = await setupOnlineSystem();
    pahoMock.sendShouldThrow = true;

    let doorResult: { success: boolean; error?: string } | null = null;
    await act(async () => {
      doorResult = await result.current.cmd.sendDoorCommand('OPEN');
    });
    expect(doorResult!.success).toBe(false);
    expect(doorResult!.error).toContain('send failed');
    // Catch path: watchdog disarmed + DOOR_JAM_RESET back to verified state
    expect(result.current.device.doorFsm).toBe('CLOSED');
    expect(result.current.cmd.isDoorPending).toBe(false);
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(result.current.device.doorFsm).toBe('CLOSED');
  });
});
