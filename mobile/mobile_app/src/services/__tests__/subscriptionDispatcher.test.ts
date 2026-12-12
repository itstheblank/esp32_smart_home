import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MQTT_TOPICS } from '@repo/contracts';
import { SubscriptionDispatcher } from '../subscriptionDispatcher';

describe('Dynamic Subscription Dispatcher (MQTT v2.0.0 topics)', () => {
  let dispatcher: SubscriptionDispatcher;

  beforeEach(() => {
    dispatcher = new SubscriptionDispatcher();
  });

  it('[Dispatcher][Exact] dispatches JSON log payload to exact smarthome/logs subscriber', () => {
    const handler = vi.fn();
    dispatcher.subscribe(MQTT_TOPICS.LOGS, handler);

    const payload = JSON.stringify({
      device: 'RFID_READER',
      id: 1,
      action: 'RFID_TAG_DETECTED',
      success: true,
      data: { tagId: 'C44E0307', tagLen: 4 },
    });
    const count = dispatcher.dispatch(MQTT_TOPICS.LOGS, payload);

    expect(count).toBe(1);
    expect(handler).toHaveBeenCalledWith(MQTT_TOPICS.LOGS, payload);
  });

  it("[Dispatcher][Wildcard] dispatches to single-level wildcard '+' subscribers without leaking across levels", () => {
    const logsHandler = vi.fn();
    const wildcardHandler = vi.fn();

    dispatcher.subscribe(MQTT_TOPICS.LOGS, logsHandler);
    dispatcher.subscribe('smarthome/+', wildcardHandler);

    dispatcher.dispatch(MQTT_TOPICS.LOGS, '{"device":"LIGHT","id":1,"action":"ON","success":true,"data":{}}');
    expect(logsHandler).toHaveBeenCalledTimes(1);
    expect(wildcardHandler).toHaveBeenCalledTimes(1);

    dispatcher.dispatch(MQTT_TOPICS.CMD, '{"device":"DOOR","id":1,"action":"CLOSE","data":{}}');
    expect(logsHandler).toHaveBeenCalledTimes(1);
    expect(wildcardHandler).toHaveBeenCalledTimes(2);

    // Multi-level topic must NOT match single-level '+'
    const multiCount = dispatcher.dispatch('smarthome/a/b', 'ignored');
    expect(multiCount).toBe(0);
  });

  it('[Dispatcher][Isolation] does not dispatch to unrelated topics', () => {
    const handler = vi.fn();
    dispatcher.subscribe(MQTT_TOPICS.LOGS, handler);

    const count = dispatcher.dispatch(MQTT_TOPICS.CMD, '{"device":"LIGHT","id":1,"action":"ON","data":{}}');
    expect(count).toBe(0);
    expect(handler).not.toHaveBeenCalled();
  });

  it('[Dispatcher][Unsubscribe] cleanly removes subscriber and releases empty topic bucket', () => {
    const handler = vi.fn();
    const unsubscribe = dispatcher.subscribe(MQTT_TOPICS.LOGS, handler);

    expect(dispatcher.getSubscriberCount(MQTT_TOPICS.LOGS)).toBe(1);

    unsubscribe();
    expect(dispatcher.getSubscriberCount(MQTT_TOPICS.LOGS)).toBe(0);

    dispatcher.dispatch(MQTT_TOPICS.LOGS, '{}');
    expect(handler).not.toHaveBeenCalled();
  });

  it('[Dispatcher][FaultIsolation] isolates throwing handlers so healthy subscribers still execute', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const faultyHandler = vi.fn(() => {
      throw new Error('Handler crashed!');
    });
    const healthyHandler = vi.fn();

    dispatcher.subscribe(MQTT_TOPICS.LOGS, faultyHandler);
    dispatcher.subscribe(MQTT_TOPICS.LOGS, healthyHandler);

    const count = dispatcher.dispatch(MQTT_TOPICS.LOGS, '{}');

    expect(faultyHandler).toHaveBeenCalledTimes(1);
    expect(healthyHandler).toHaveBeenCalledWith(MQTT_TOPICS.LOGS, '{}');
    expect(count).toBe(1);

    consoleErrorSpy.mockRestore();
  });

  it('[Dispatcher][ReentrantSafe] snapshots handlers before dispatch so re-entrant subscribe inside callback does not double-fire in same tick', () => {
    const calls: string[] = [];
    const lateHandler = vi.fn(() => calls.push('late'));

    dispatcher.subscribe(MQTT_TOPICS.LOGS, () => {
      calls.push('first');
      dispatcher.subscribe(MQTT_TOPICS.LOGS, lateHandler);
    });

    dispatcher.dispatch(MQTT_TOPICS.LOGS, '{}');
    expect(calls).toEqual(['first']);
    expect(lateHandler).not.toHaveBeenCalled();

    // Next dispatch notifies both
    dispatcher.dispatch(MQTT_TOPICS.LOGS, '{}');
    expect(calls).toEqual(['first', 'first', 'late']);
  });
});
