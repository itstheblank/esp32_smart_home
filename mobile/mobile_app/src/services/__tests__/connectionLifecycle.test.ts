import { describe, it, expect, vi } from 'vitest';
import {
  ConnectionSessionGuard,
  RESERVED_MQTT_CLIENT_IDS,
  generateEphemeralClientId,
  isReservedClientId,
  safeTeardownPahoClient,
  type TeardownableMqttClient,
} from '../connectionLifecycle';

describe('ConnectionLifecycle (Session Guard, Ephemeral ClientId, Zombie Socket Teardown)', () => {
  it('[Lifecycle][ClientId] generates distinct non-reserved ephemeral clientIds across sessions/tabs', () => {
    const id1 = generateEphemeralClientId('web');
    const id2 = generateEphemeralClientId('web');
    const idNative = generateEphemeralClientId('android');

    expect(id1).not.toBe(id2);
    expect(id1).toMatch(/^App_Mobile_web_[0-9a-f]{12}$/);
    expect(idNative).toMatch(/^App_Mobile_android_[0-9a-f]{12}$/);
    expect(isReservedClientId(id1)).toBe(false);
    expect(isReservedClientId('ESP32_SmartHome_Core')).toBe(true);
    expect(isReservedClientId('SmartHome_Web_Service')).toBe(true);
    expect(RESERVED_MQTT_CLIENT_IDS.has('ESP32_SmartHome_Core')).toBe(true);
  });

  it('[Lifecycle][GenGuard] invalidates stale socket generations when a newer connect starts or disconnects', () => {
    const guard = new ConnectionSessionGuard();
    expect(guard.getCurrent()).toBe(0);

    const gen1 = guard.nextSession();
    expect(gen1).toBe(1);
    expect(guard.isCurrent(gen1)).toBe(true);

    // User clicks Save & Connect again -> gen2 supersedes gen1 immediately
    const gen2 = guard.nextSession();
    expect(gen2).toBe(2);
    expect(guard.isCurrent(gen1)).toBe(false);
    expect(guard.isCurrent(gen2)).toBe(true);

    // Explicit disconnect invalidates active session so late onConnectionLost is ignored
    guard.invalidate();
    expect(guard.isCurrent(gen2)).toBe(false);
  });

  it('[Lifecycle][Teardown] detaches callbacks BEFORE disconnecting old Paho client and swallows disconnect errors safely', () => {
    const callOrder: string[] = [];
    const client: TeardownableMqttClient = {
      onConnectionLost: () => {
        callOrder.push('stale_lost');
      },
      onMessageArrived: () => {
        callOrder.push('stale_msg');
      },
      isConnected: () => true,
      disconnect: vi.fn(() => {
        callOrder.push('disconnect');
        // Even if Paho invokes onConnectionLost synchronously inside disconnect, it must be detached!
        client.onConnectionLost?.({ errorCode: 1, errorMessage: 'closed' });
        client.onMessageArrived?.({ destinationName: 'smarthome/logs', payloadString: '{}' });
      }),
    };

    safeTeardownPahoClient(client);
    expect(callOrder).toEqual(['disconnect']);
    expect(client.disconnect).toHaveBeenCalledTimes(1);

    // Must not throw if disconnect() throws on a broken socket
    const throwingClient: TeardownableMqttClient = {
      isConnected: () => true,
      disconnect: () => {
        throw new Error('Socket already closed');
      },
    };
    expect(() => safeTeardownPahoClient(throwingClient)).not.toThrow();
  });
});
