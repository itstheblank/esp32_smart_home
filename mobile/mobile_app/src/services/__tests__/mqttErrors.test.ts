import { describe, it, expect } from 'vitest';
import { classifyMqttError } from '../mqttErrors';

describe('MqttErrors Classifier (SSE-era typed error codes + actionable user hints)', () => {
  it('[MqttErrors] classifies OS offline state with highest priority as NETWORK_OFFLINE (non-retriable while offline)', () => {
    const err = classifyMqttError(new Error('fetch failed'), {
      isNetworkOnline: false,
      nowMs: 1000,
    });
    expect(err.code).toBe('NETWORK_OFFLINE');
    expect(err.retriable).toBe(false);
    expect(err.occurredAtMs).toBe(1000);
    expect(err.messageKey).toBe('errNetworkOffline');
    expect(err.hintKey).toBe('hintNetworkOffline');
  });

  it('[MqttErrors] maps server stream failures onto INVALID_SERVER_CFG / SERVER_UNREACHABLE / CONNECTION_TIMEOUT deterministically', () => {
    expect(classifyMqttError('Cannot resolve host none').code).toBe('INVALID_SERVER_CFG');
    expect(classifyMqttError('WebSocket connection refused').code).toBe('SERVER_UNREACHABLE');
    expect(classifyMqttError('connect timed out after 10000ms').code).toBe('CONNECTION_TIMEOUT');
    expect(
      classifyMqttError('Failed to fetch', { phase: 'runtime' }).code
    ).toBe('SERVER_UNREACHABLE');
    expect(classifyMqttError('send failed', { phase: 'publish' }).code).toBe('PUBLISH_FAILED');
  });

  it('[MqttErrors] maps hardened 401 and 429 responses onto AUTH_REQUIRED / RATE_LIMITED', () => {
    const auth = classifyMqttError('HTTP 401 Unauthorized', { nowMs: 5 });
    expect(auth.code).toBe('AUTH_REQUIRED');
    expect(auth.retriable).toBe(false);
    expect(auth.occurredAtMs).toBe(5);

    const rate = classifyMqttError('HTTP 429 Too Many Requests');
    expect(rate.code).toBe('RATE_LIMITED');
    expect(rate.retriable).toBe(true);
  });

  it('[MqttErrors] marks stream interruptions retriable and allows an explicit code override', () => {
    const interrupted = classifyMqttError('stream aborted after 3 entries');
    expect(interrupted.code).toBe('STREAM_INTERRUPTED');
    expect(interrupted.retriable).toBe(true);

    const overridden = classifyMqttError('anything', { code: 'AUTH_REQUIRED' });
    expect(overridden.code).toBe('AUTH_REQUIRED');
    expect(overridden.retriable).toBe(false);
  });

  it('[MqttErrors] never leaks stack traces into user keys', () => {
    const err = classifyMqttError(new Error('secret detail'));
    expect(err.rawMessage).toBe('secret detail');
    expect(Object.values(err)).not.toContain('Error: secret detail');
  });
});
