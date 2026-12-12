import { describe, it, expect, vi } from 'vitest';
import { createCrossTabSync, type CrossTabEvent } from '../crossTabSync';

class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>();
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  closed = false;

  constructor(public readonly name: string) {
    if (!FakeBroadcastChannel.channels.has(name)) {
      FakeBroadcastChannel.channels.set(name, new Set());
    }
    FakeBroadcastChannel.channels.get(name)!.add(this);
  }

  postMessage(data: unknown): void {
    const peers = FakeBroadcastChannel.channels.get(this.name);
    if (!peers) return;
    for (const peer of peers) {
      if (peer !== this && !peer.closed) {
        peer.onmessage?.({ data });
      }
    }
  }

  close(): void {
    this.closed = true;
    FakeBroadcastChannel.channels.get(this.name)?.delete(this);
  }
}

describe('CrossTabSync (Same-Browser BroadcastChannel Sync for Jam Reset & Security Ack)', () => {
  it('[CrossTabSync] relays DOOR_JAM_RESET and RESOLVE_SECURITY_ALERT to sibling tabs without echoing back to sender', () => {
    FakeBroadcastChannel.channels.clear();
    const tab1Events: CrossTabEvent[] = [];
    const tab2Events: CrossTabEvent[] = [];

    const sync1 = createCrossTabSync((ev) => tab1Events.push(ev), {
      channelCtor: FakeBroadcastChannel as unknown as typeof BroadcastChannel,
    });
    const sync2 = createCrossTabSync((ev) => tab2Events.push(ev), {
      channelCtor: FakeBroadcastChannel as unknown as typeof BroadcastChannel,
    });

    sync1.publish({ type: 'DOOR_JAM_RESET' });
    sync1.publish({ type: 'RESOLVE_SECURITY_ALERT' });

    expect(tab1Events).toEqual([]);
    expect(tab2Events).toEqual([
      { type: 'DOOR_JAM_RESET' },
      { type: 'RESOLVE_SECURITY_ALERT' },
    ]);

    sync1.dispose();
    sync2.dispose();
  });

  it('[CrossTabSync][PeerState] relays DOOR_JAMMED, STATE_SYNC_REQUEST, and STATE_SYNC_RESPONSE snapshots across tabs', () => {
    FakeBroadcastChannel.channels.clear();
    const tab1Events: CrossTabEvent[] = [];
    const tab2Events: CrossTabEvent[] = [];

    const sync1 = createCrossTabSync((ev) => tab1Events.push(ev), {
      channelCtor: FakeBroadcastChannel as unknown as typeof BroadcastChannel,
    });
    const sync2 = createCrossTabSync((ev) => tab2Events.push(ev), {
      channelCtor: FakeBroadcastChannel as unknown as typeof BroadcastChannel,
    });

    sync2.publish({ type: 'STATE_SYNC_REQUEST', requesterId: 'req-42' });
    expect(tab1Events).toEqual([{ type: 'STATE_SYNC_REQUEST', requesterId: 'req-42' }]);

    sync1.publish({
      type: 'STATE_SYNC_RESPONSE',
      targetId: 'req-42',
      snapshot: {
        esp32Online: true,
        lightState: 'ON',
        doorState: 'CLOSED',
        doorJammed: true,
        motionState: 'DETECTED',
        lastAccessEvent: { uid: 'DEADBEEF', result: 'DENIED' },
        isSecurityAlert: true,
      },
    });
    sync1.publish({ type: 'DOOR_JAMMED' });

    expect(tab2Events).toHaveLength(2);
    expect(tab2Events[0]).toEqual({
      type: 'STATE_SYNC_RESPONSE',
      targetId: 'req-42',
      snapshot: {
        esp32Online: true,
        lightState: 'ON',
        doorState: 'CLOSED',
        doorJammed: true,
        motionState: 'DETECTED',
        lastAccessEvent: { uid: 'DEADBEEF', result: 'DENIED' },
        isSecurityAlert: true,
      },
    });
    expect(tab2Events[1]).toEqual({ type: 'DOOR_JAMMED' });

    sync1.dispose();
    sync2.dispose();
  });

  it('[CrossTabSync][FailSafe] operates as a safe no-op when BroadcastChannel is unavailable (Native/Node)', () => {
    const onEvent = vi.fn();
    const sync = createCrossTabSync(onEvent, { channelCtor: null });
    expect(() => sync.publish({ type: 'DOOR_JAM_RESET' })).not.toThrow();
    expect(() => sync.dispose()).not.toThrow();
    expect(onEvent).not.toHaveBeenCalled();
  });
});
