import { describe, it, expect } from 'vitest';
import { ConnectionSessionGuard, generateEphemeralClientId } from '../connectionLifecycle';

describe('ConnectionLifecycle (Ephemeral Session Id + Monotonic Generation Guard)', () => {
  it('[Lifecycle][ClientId] generates distinct ephemeral session ids across sessions/tabs', () => {
    const id1 = generateEphemeralClientId('web');
    const id2 = generateEphemeralClientId('web');
    const idNative = generateEphemeralClientId('android');

    expect(id1).not.toBe(id2);
    expect(id1).toMatch(/^App_Mobile_web_[0-9a-f]{12}$/);
    expect(idNative).toMatch(/^App_Mobile_android_[0-9a-f]{12}$/);
  });

  it('[Lifecycle][ClientId] falls back to the "app" platform label for exotic platform strings', () => {
    expect(generateEphemeralClientId('!!')).toMatch(/^App_Mobile_app_[0-9a-f]{12}$/);
  });

  it('[Lifecycle][GenGuard] invalidates stale connection generations when a newer connect starts or disconnects', () => {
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

    // Explicit disconnect invalidates the active session so late callbacks
    // (status / entry / heartbeat) are ignored cleanly
    guard.invalidate();
    expect(guard.isCurrent(gen2)).toBe(false);
    expect(guard.isCurrent(0)).toBe(false);
  });
});
