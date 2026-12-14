/**
 * SecureStorage adapter — thin async wrapper over `expo-secure-store`
 * (iOS Keychain / Android Keystore) for MQTT and Server API secrets.
 *
 * - Native: every op pins `KeychainAccessibility.WHEN_UNLOCKED_THIS_DEVICE_ONLY`
 *   so secrets never leave the device via backups and are only readable while unlocked.
 * - Web (`Platform.OS === 'web'`): SecureStore has no browser implementation, so we
 *   fall back to `window.localStorage` and warn loudly that this mirror is DEMO-ONLY
 *   (same mirror pattern as appStorage.ts). Never ship this to production web users
 *   with real credentials.
 */
import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';

/** Stable SecureStore key refs persisted inside AsyncStorage configs (`passwordRef` / `authTokenRef`). */
export const SECURE_KEYS = {
  MQTT_PASSWORD: 'sm_mqtt_password',
  SERVER_API_TOKEN: 'sm_server_api_token',
  /**
   * Phase G (L2): the ONLY PIN credential item — one atomic JSON document
   * `{ version, salt, hash }` (see unlockGate.serializePinCredential). Storing
   * salt and hash together means a crash mid-write can never leave a
   * mismatched pair (the old split AUTH_PIN_HASH/AUTH_PIN_SALT keys are gone).
   */
  AUTH_PIN_CREDENTIAL: 'sm_auth_pin_credential',
  /**
   * Phase G (H1): persisted brute-force lockout `{ version, failures,
   * lockedUntilMs }` (see unlockGate.serializeUnlockState) so killing and
   * relaunching the app cannot bypass an active lockout window.
   */
  AUTH_LOCKOUT: 'sm_auth_lockout',
} as const;

export type SecureKey = (typeof SECURE_KEYS)[keyof typeof SECURE_KEYS];

const SECURE_KEY_SET: ReadonlySet<string> = new Set<string>(Object.values(SECURE_KEYS));

export function isSecureKey(value: unknown): value is SecureKey {
  return typeof value === 'string' && SECURE_KEY_SET.has(value);
}

const KEYCHAIN_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

let webFallbackWarned = false;

function isWebPlatform(): boolean {
  return Platform.OS === 'web';
}

function warnWebFallbackOnce(): void {
  if (webFallbackWarned) return;
  webFallbackWarned = true;
  // SECURITY: localStorage is plaintext & script-readable — demo builds only.
  console.warn(
    '[SecureStorage] expo-secure-store is unavailable on web — falling back to ' +
      'window.localStorage (DEMO-ONLY, NOT encrypted). Do not use real credentials here.'
  );
}

function getWebStorage(): Storage | null {
  if (typeof window !== 'undefined' && window.localStorage) {
    return window.localStorage;
  }
  return null;
}

export async function secureGetItem(key: SecureKey): Promise<string | null> {
  if (isWebPlatform()) {
    warnWebFallbackOnce();
    return getWebStorage()?.getItem(key) ?? null;
  }
  return SecureStore.getItemAsync(key, KEYCHAIN_OPTS);
}

export async function secureSetItem(key: SecureKey, value: string): Promise<void> {
  if (isWebPlatform()) {
    warnWebFallbackOnce();
    getWebStorage()?.setItem(key, value);
    return;
  }
  await SecureStore.setItemAsync(key, value, KEYCHAIN_OPTS);
}

export async function secureDeleteItem(key: SecureKey): Promise<void> {
  if (isWebPlatform()) {
    warnWebFallbackOnce();
    getWebStorage()?.removeItem(key);
    return;
  }
  await SecureStore.deleteItemAsync(key, KEYCHAIN_OPTS);
}
