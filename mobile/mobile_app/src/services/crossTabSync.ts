import type { ColdJoinSnapshot } from './coldJoinHydrator';

export type CrossTabEvent =
  | { type: 'DOOR_JAM_RESET' }
  | { type: 'DOOR_JAMMED' }
  | { type: 'RESOLVE_SECURITY_ALERT' }
  | { type: 'STATE_SYNC_REQUEST'; requesterId: string }
  | { type: 'STATE_SYNC_RESPONSE'; targetId: string; snapshot: ColdJoinSnapshot };

export interface CrossTabSyncHandle {
  publish: (event: CrossTabEvent) => void;
  dispose: () => void;
}

export interface CrossTabSyncOptions {
  channelName?: string;
  channelCtor?: typeof BroadcastChannel | null;
}

function isValidSnapshot(raw: unknown): raw is ColdJoinSnapshot {
  if (!raw || typeof raw !== 'object') return false;
  const s = raw as Record<string, unknown>;
  const okBoolOrNull = (v: unknown) => v === null || typeof v === 'boolean';
  const okOptBoolOrNull = (v: unknown) => v === undefined || v === null || typeof v === 'boolean';
  const okLight = s.lightState === null || s.lightState === 'ON' || s.lightState === 'OFF';
  const okDoor = s.doorState === null || s.doorState === 'OPEN' || s.doorState === 'CLOSED';
  const okMotion = s.motionState === null || s.motionState === 'DETECTED' || s.motionState === 'CLEAR';
  const okAccess =
    s.lastAccessEvent === null ||
    (typeof s.lastAccessEvent === 'object' &&
      typeof (s.lastAccessEvent as Record<string, unknown>).uid === 'string' &&
      ((s.lastAccessEvent as Record<string, unknown>).result === 'GRANTED' ||
        (s.lastAccessEvent as Record<string, unknown>).result === 'DENIED'));
  return (
    okBoolOrNull(s.esp32Online) &&
    okLight &&
    okDoor &&
    okMotion &&
    okAccess &&
    okOptBoolOrNull(s.doorJammed) &&
    okOptBoolOrNull(s.isSecurityAlert)
  );
}

function isCrossTabEvent(raw: unknown): raw is CrossTabEvent {
  if (!raw || typeof raw !== 'object') return false;
  const rec = raw as Record<string, unknown>;
  if (
    rec.type === 'DOOR_JAM_RESET' ||
    rec.type === 'DOOR_JAMMED' ||
    rec.type === 'RESOLVE_SECURITY_ALERT'
  ) {
    return true;
  }
  if (rec.type === 'STATE_SYNC_REQUEST') {
    return typeof rec.requesterId === 'string' && rec.requesterId.length > 0;
  }
  if (rec.type === 'STATE_SYNC_RESPONSE') {
    return (
      typeof rec.targetId === 'string' &&
      rec.targetId.length > 0 &&
      isValidSnapshot(rec.snapshot)
    );
  }
  return false;
}

/**
 * Lightweight fail-safe BroadcastChannel adapter that mirrors local-only UI recovery actions
 * (Door Jam Reset, Security Alert Acknowledge) across sibling browser tabs immediately,
 * while operating as a clean no-op on Native iOS/Android and Node test runtimes.
 */
export function createCrossTabSync(
  onRemoteEvent: (event: CrossTabEvent) => void,
  options: CrossTabSyncOptions = {}
): CrossTabSyncHandle {
  const channelName = options.channelName ?? 'smarthome_ui_sync';
  const Ctor =
    options.channelCtor !== undefined
      ? options.channelCtor
      : typeof globalThis !== 'undefined' &&
        typeof (globalThis as { BroadcastChannel?: typeof BroadcastChannel }).BroadcastChannel ===
          'function'
      ? (globalThis as { BroadcastChannel: typeof BroadcastChannel }).BroadcastChannel
      : null;

  if (!Ctor) {
    return {
      publish: () => {},
      dispose: () => {},
    };
  }

  let channel: BroadcastChannel | null = null;
  try {
    channel = new Ctor(channelName);
    channel.onmessage = (msg) => {
      if (isCrossTabEvent(msg?.data)) {
        onRemoteEvent(msg.data);
      }
    };
  } catch {
    channel = null;
  }

  return {
    publish(event: CrossTabEvent): void {
      if (!channel) return;
      try {
        channel.postMessage(event);
      } catch {
        // Channel may already be closed
      }
    },
    dispose(): void {
      if (!channel) return;
      try {
        channel.onmessage = null;
        channel.close();
      } catch {
        // Ignore close errors
      }
      channel = null;
    },
  };
}
