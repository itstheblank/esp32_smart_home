export const RESERVED_MQTT_CLIENT_IDS = new Set<string>([
  'ESP32_SmartHome_Core',
  'SmartHome_Web_Service',
]);

export function isReservedClientId(clientId: string): boolean {
  return RESERVED_MQTT_CLIENT_IDS.has(clientId.trim());
}

function defaultRandomHex(length: number): string {
  const bytes = new Uint8Array(Math.ceil(length / 2));
  const cryptoApi =
    typeof globalThis !== 'undefined'
      ? (globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } }).crypto
      : undefined;

  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }

  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex.slice(0, length);
}

/**
 * Generates an ephemeral per-session / per-tab MQTT clientId (48-bit entropy)
 * so multiple mobile devices or Chrome tabs never collide and kick each other off EMQX.
 */
export function generateEphemeralClientId(
  platformOs: string = 'app',
  randomHex: (length: number) => string = defaultRandomHex
): string {
  const safePlatform = platformOs.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10) || 'app';
  const suffix = randomHex(12);
  return `App_Mobile_${safePlatform}_${suffix}`;
}

/**
 * Monotonic session generation guard. Every new connection increments `gen`;
 * any late callback (onSuccess, onFailure, onConnectionLost, onMessageArrived)
 * from an older socket generation is ignored cleanly.
 */
export class ConnectionSessionGuard {
  private currentGen = 0;

  getCurrent(): number {
    return this.currentGen;
  }

  nextSession(): number {
    this.currentGen += 1;
    return this.currentGen;
  }

  invalidate(): number {
    this.currentGen += 1;
    return this.currentGen;
  }

  isCurrent(gen: number): boolean {
    return gen > 0 && gen === this.currentGen;
  }
}

export interface TeardownableMqttClient {
  onConnectionLost?: ((responseObject: { errorCode: number; errorMessage: string }) => void) | null;
  onMessageArrived?: ((message: { destinationName: string; payloadString: string }) => void) | null;
  isConnected: () => boolean;
  disconnect: () => void;
}

/**
 * Detaches all event callbacks BEFORE calling `disconnect()` on an older Paho client
 * so zombie sockets can never fire stale `onConnectionLost` or duplicate messages.
 */
export function safeTeardownPahoClient(client: TeardownableMqttClient | null | undefined): void {
  if (!client) return;

  try {
    client.onConnectionLost = () => {};
    client.onMessageArrived = () => {};
  } catch {
    // Ignore read-only handler descriptors
  }

  try {
    if (client.isConnected()) {
      client.disconnect();
    }
  } catch {
    // Socket may already be closing or aborted
  }
}
