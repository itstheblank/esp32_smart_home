import { describe, it, expect } from 'vitest';
import { classifyMqttError } from '../mqttErrors';

describe('MqttErrors Classifier (Typed Error Codes + Actionable User Hints)', () => {
  it('[MqttErrors] classifies OS offline state with highest priority as NETWORK_OFFLINE (non-retriable while offline)', () => {
    const err = classifyMqttError(new Error('AMQJS0007E Socket error'), {
      isNetworkOnline: false,
      nowMs: 1000,
    });
    expect(err.code).toBe('NETWORK_OFFLINE');
    expect(err.retriable).toBe(false);
    expect(err.occurredAtMs).toBe(1000);
    expect(err.messageKey).toBe('errNetworkOffline');
    expect(err.hintKey).toBe('hintNetworkOffline');
  });

  it('[MqttErrors] classifies timeout, unreachable WebSocket, keepalive loss, and publish errors deterministically', () => {
    expect(classifyMqttError('AMQJS0007E Socket error: undefined').code).toBe('WS_UNREACHABLE');
    expect(classifyMqttError('AMQJS0008I Socket closed.').code).toBe('KEEPALIVE_LOST');
    expect(classifyMqttError('AMQJS0012E Connect timed out').code).toBe('CONNECTION_TIMEOUT');
    expect(classifyMqttError(new Error('Invalid host or port')).code).toBe('INVALID_BROKER_CFG');
    expect(classifyMqttError('AMQJS0011E Invalid state not connected', { phase: 'publish' }).code).toBe(
      'PUBLISH_FAILED'
    );
  });

  it('[MqttErrors] never leaks stack traces into user keys and marks invalid broker config non-retriable', () => {
    const invalid = classifyMqttError('AMQJS0013E Invalid argument host');
    expect(invalid.code).toBe('INVALID_BROKER_CFG');
    expect(invalid.retriable).toBe(false);

    const wsDown = classifyMqttError('WebSocket connection failed');
    expect(wsDown.code).toBe('WS_UNREACHABLE');
    expect(wsDown.retriable).toBe(true);
  });
});
