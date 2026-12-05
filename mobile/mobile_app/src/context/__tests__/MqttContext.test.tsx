// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { renderHook, act, cleanup } from '@testing-library/react';
import { MqttProvider, useMqtt } from '../MqttContext';
import { MQTT_TOPICS } from '@repo/contracts';
import { pahoMock } from '../../__tests__/pahoMock';

vi.mock('paho-mqtt', async () => {
  const { MockPahoClient, MockPahoMessage } = await import('../../__tests__/pahoMock');
  return { default: { Client: MockPahoClient, Message: MockPahoMessage } };
});

const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <MqttProvider>{children}</MqttProvider>
);

describe('MqttContext — broker connection & exponential backoff', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    pahoMock.reset();
    // Freeze jitter so backoff delays are deterministic
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    pahoMock.reset();
  });

  it('increments reconnectAttempt and grows backoff across repeated connection failures', () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const { result } = renderHook(() => useMqtt(), { wrapper: Wrapper });

    // 1st failure -> schedule reconnect with base delay (1000ms, no jitter)
    act(() => {
      result.current.connect({ host: '192.0.2.10' });
    });
    expect(result.current.status).toBe('DISCONNECTED');
    expect(result.current.lastError).toContain('connection refused');
    expect(result.current.reconnectAttempt).toBe(1);

    const backoffDelays = (): number[] =>
      setTimeoutSpy.mock.calls
        .map((call) => call[1] as number)
        .filter((ms) => typeof ms === 'number' && ms >= 1000);

    // Attempts 2..4: delays double exactly (1000 -> 2000 -> 4000 -> 8000)
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current.reconnectAttempt).toBe(2);

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(result.current.reconnectAttempt).toBe(3);

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(result.current.reconnectAttempt).toBe(4);
    expect(backoffDelays()).toEqual([1000, 2000, 4000, 8000]);

    // One more failure cycle hits the 30s cap + grows no further than cap
    act(() => {
      vi.advanceTimersByTime(8000);
    });
    expect(result.current.reconnectAttempt).toBe(5);
    expect(backoffDelays()).toEqual([1000, 2000, 4000, 8000, 16000]);
  });

  it('resets the backoff counter after a successful connection', () => {
    const { result } = renderHook(() => useMqtt(), { wrapper: Wrapper });

    act(() => {
      result.current.connect({ host: '192.0.2.10' });
    });
    expect(result.current.reconnectAttempt).toBe(1);

    pahoMock.behavior = 'success';
    act(() => {
      vi.advanceTimersByTime(1000); // scheduled retry now succeeds
    });
    expect(result.current.status).toBe('CONNECTED');
    expect(result.current.isConnected).toBe(true);
    expect(result.current.reconnectAttempt).toBe(0);

    // Next failure starts the ladder from the base delay again (attempt 1)
    pahoMock.behavior = 'fail';
    act(() => {
      pahoMock.lastClient().loseConnection();
    });
    expect(result.current.reconnectAttempt).toBe(1);
  });

  it('subscribes to smarthome/logs on connect and publishes JSON to smarthome/cmd', async () => {
    pahoMock.behavior = 'success';
    const { result } = renderHook(() => useMqtt(), { wrapper: Wrapper });

    act(() => {
      result.current.connect({ host: '192.0.2.10' });
    });
    expect(result.current.status).toBe('CONNECTED');
    expect(pahoMock.lastClient().subscribedTopics).toContain(MQTT_TOPICS.LOGS);

    await act(async () => {
      await result.current.publish(MQTT_TOPICS.CMD, '{"device":"LIGHT","id":1}');
    });
    expect(pahoMock.sentMessages).toEqual([
      { topic: MQTT_TOPICS.CMD, payload: '{"device":"LIGHT","id":1}' },
    ]);
  });

  it('rejects publish while disconnected and never schedules reconnect after manual disconnect', async () => {
    const { result } = renderHook(() => useMqtt(), { wrapper: Wrapper });

    await act(async () => {
      await expect(
        result.current.publish(MQTT_TOPICS.CMD, '{"device":"LIGHT","id":1}')
      ).rejects.toThrow();
    });

    pahoMock.behavior = 'success';
    act(() => {
      result.current.connect({ host: '192.0.2.10' });
    });
    expect(result.current.isConnected).toBe(true);

    const clientBefore = pahoMock.lastClient();
    act(() => {
      result.current.disconnect();
    });
    expect(result.current.status).toBe('DISCONNECTED');
    expect(result.current.reconnectAttempt).toBe(0);

    // Abnormal loss after manual disconnect must NOT trigger a reconnect
    act(() => {
      clientBefore.loseConnection();
    });
    expect(result.current.reconnectAttempt).toBe(0);
    expect(pahoMock.clients.length).toBe(1); // no new client was created
  });
});
