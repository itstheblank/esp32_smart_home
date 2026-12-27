import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import type { SecureKey } from '../secureStorage';
import {
  SECURE_KEYS,
  LEGACY_SECURE_KEYS,
  secureGetItem,
  secureSetItem,
  secureDeleteItem,
  secureDeleteLegacyItem,
  isSecureKey,
  isLegacySecureKey,
} from '../secureStorage';
import {
  STORAGE_KEYS,
  sanitizeBrokerConfig,
  sanitizeServerApiConfig,
  saveBrokerConfig,
  loadBrokerConfig,
  saveServerApiConfig,
  loadServerApiConfig,
  migrateSecretsToSecureStorage,
  migrateLegacyBrokerConfig,
  DEFAULT_SERVER_API_CONFIG,
} from '../appStorage';

const BASE_BROKER_DEFAULTS = {
  host: '192.168.137.1',
  clientId: 'App_Mobile_test',
};

function whenUnlockedThisDeviceOnly(): number {
  return (
    SecureStore as unknown as {
      KeychainAccessibility: { WHEN_UNLOCKED_THIS_DEVICE_ONLY: number };
    }
  ).KeychainAccessibility.WHEN_UNLOCKED_THIS_DEVICE_ONLY;
}

describe('SecureStorage adapter (Phase 5F — Task F1)', () => {
  const originalOs = Platform.OS;
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

  beforeEach(async () => {
    await AsyncStorage.clear();
    if (typeof window !== 'undefined' && window.localStorage) window.localStorage.clear();
    secureStorageTestReset();
    Platform.OS = originalOs;
    warnSpy.mockClear();
  });

  afterEach(() => {
    Platform.OS = originalOs;
  });

  it('[Secure][Keys] exposes stable secret key refs and reclassifies the retired MQTT password as legacy-only', () => {
    expect(SECURE_KEYS.SERVER_API_TOKEN).toBe('sm_server_api_token');
    expect(LEGACY_SECURE_KEYS.MQTT_PASSWORD).toBe('sm_mqtt_password');
    expect(isSecureKey(LEGACY_SECURE_KEYS.MQTT_PASSWORD)).toBe(false);
    expect(isLegacySecureKey(LEGACY_SECURE_KEYS.MQTT_PASSWORD)).toBe(true);
    expect(isSecureKey('arbitrary_injected_key')).toBe(false);
    expect(isLegacySecureKey(SECURE_KEYS.SERVER_API_TOKEN)).toBe(false);
    expect(isSecureKey(42)).toBe(false);
  });

  it('[Secure][Keys][PhaseG] adds the brute-force lockout + atomic PIN credential keys to the allowlist', () => {
    expect(SECURE_KEYS.AUTH_LOCKOUT).toBe('sm_auth_lockout');
    expect(SECURE_KEYS.AUTH_PIN_CREDENTIAL).toBe('sm_auth_pin_credential');
    expect(isSecureKey(SECURE_KEYS.AUTH_LOCKOUT)).toBe(true);
    expect(isSecureKey(SECURE_KEYS.AUTH_PIN_CREDENTIAL)).toBe(true);
  });

  it('[Secure][Native] routes set/get/delete through expo-secure-store with WHEN_UNLOCKED_THIS_DEVICE_ONLY', async () => {
    Platform.OS = 'ios';
    const opts = { keychainAccessible: whenUnlockedThisDeviceOnly() };

    await secureSetItem(SECURE_KEYS.SERVER_API_TOKEN, 's3cret');
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith(
      SECURE_KEYS.SERVER_API_TOKEN,
      's3cret',
      opts
    );

    expect(await secureGetItem(SECURE_KEYS.SERVER_API_TOKEN)).toBe('s3cret');
    expect(SecureStore.getItemAsync).toHaveBeenCalledWith(SECURE_KEYS.SERVER_API_TOKEN, opts);

    await secureDeleteItem(SECURE_KEYS.SERVER_API_TOKEN);
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(SECURE_KEYS.SERVER_API_TOKEN, opts);
    expect(await secureGetItem(SECURE_KEYS.SERVER_API_TOKEN)).toBeNull();
  });

  it('[Secure][LegacyCleanup] deletes the retired MQTT password key without throwing on failure', async () => {
    Platform.OS = 'ios';
    const opts = { keychainAccessible: whenUnlockedThisDeviceOnly() };
    await SecureStore.setItemAsync(LEGACY_SECURE_KEYS.MQTT_PASSWORD, 'stale', opts);
    await secureDeleteLegacyItem(LEGACY_SECURE_KEYS.MQTT_PASSWORD);
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(
      LEGACY_SECURE_KEYS.MQTT_PASSWORD,
      opts
    );
    expect(await secureGetItem(LEGACY_SECURE_KEYS.MQTT_PASSWORD as SecureKey)).toBeNull();
  });

  it('[Secure][Web] falls back to window.localStorage with an explicit demo-only warning', async () => {
    Platform.OS = 'web';
    // Node test env has no `window`; stub a minimal localStorage at the I/O boundary.
    const backing = new Map<string, string>();
    const stubWindow = {
      localStorage: {
        getItem: (k: string) => backing.get(k) ?? null,
        setItem: (k: string, v: string) => void backing.set(k, String(v)),
        removeItem: (k: string) => void backing.delete(k),
      },
    };
    const globalAny = globalThis as unknown as { window?: unknown };
    const prevWindow = globalAny.window;
    globalAny.window = stubWindow;

    try {
      await secureSetItem(SECURE_KEYS.SERVER_API_TOKEN, 'web-token');
      expect(backing.get(SECURE_KEYS.SERVER_API_TOKEN)).toBe('web-token');
      expect(await secureGetItem(SECURE_KEYS.SERVER_API_TOKEN)).toBe('web-token');

      await secureDeleteItem(SECURE_KEYS.SERVER_API_TOKEN);
      expect(backing.get(SECURE_KEYS.SERVER_API_TOKEN)).toBeUndefined();
    } finally {
      globalAny.window = prevWindow;
    }

    // Never silently insecure: the web fallback must warn that it is demo-only.
    expect(warnSpy).toHaveBeenCalled();
    const messages = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(messages).toMatch(/localStorage/i);
    expect(messages).toMatch(/demo/i);
  });

  it('[Secure][Isolation] secrets never land in AsyncStorage plaintext keys during normal adapter use', async () => {
    Platform.OS = 'ios';
    await secureSetItem(SECURE_KEYS.SERVER_API_TOKEN, 'top-secret');
    expect(await AsyncStorage.getItem(SECURE_KEYS.SERVER_API_TOKEN)).toBeNull();
    expect(await AsyncStorage.getItem(STORAGE_KEYS.BROKER_CONFIG)).toBeNull();
  });
});

describe('One-time secret migration AsyncStorage → SecureStore (Phase 5F — Task F1)', () => {
  const originalOs = Platform.OS;
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

  beforeEach(async () => {
    await AsyncStorage.clear();
    if (typeof window !== 'undefined' && window.localStorage) window.localStorage.clear();
    secureStorageTestReset();
    Platform.OS = originalOs;
    warnSpy.mockClear();
  });

  afterEach(() => {
    Platform.OS = originalOs;
  });

  it('[Migration][LegacyBroker] strips retired WSS fields from the broker entry and deletes the legacy MQTT password from SecureStore', async () => {
    Platform.OS = 'ios';
    await SecureStore.setItemAsync(LEGACY_SECURE_KEYS.MQTT_PASSWORD, 'legacy-plain-pw', {
      keychainAccessible: whenUnlockedThisDeviceOnly(),
    });
    await AsyncStorage.setItem(
      STORAGE_KEYS.BROKER_CONFIG,
      JSON.stringify({
        host: '192.168.1.15',
        port: 8084,
        path: '/mqtt',
        keepAlive: 30,
        useSsl: true,
        username: 'app_user',
        passwordRef: LEGACY_SECURE_KEYS.MQTT_PASSWORD,
      })
    );

    await migrateLegacyBrokerConfig();

    const raw = JSON.parse((await AsyncStorage.getItem(STORAGE_KEYS.BROKER_CONFIG)) ?? '{}');
    expect(raw).toEqual({ host: '192.168.1.15' });
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(
      LEGACY_SECURE_KEYS.MQTT_PASSWORD,
      expect.objectContaining({ keychainAccessible: whenUnlockedThisDeviceOnly() })
    );
    expect(await secureGetItem(LEGACY_SECURE_KEYS.MQTT_PASSWORD as SecureKey)).toBeNull();
  });

  it('[Migration][LegacyBroker][Idempotent] a clean broker entry is left byte-identical and no legacy key is written', async () => {
    Platform.OS = 'ios';
    await AsyncStorage.setItem(STORAGE_KEYS.BROKER_CONFIG, JSON.stringify({ host: 'h' }));
    const before = await AsyncStorage.getItem(STORAGE_KEYS.BROKER_CONFIG);
    const setCallsBefore = vi.mocked(SecureStore.setItemAsync).mock.calls.length;

    await migrateLegacyBrokerConfig();

    expect(await AsyncStorage.getItem(STORAGE_KEYS.BROKER_CONFIG)).toBe(before);
    expect(vi.mocked(SecureStore.setItemAsync).mock.calls.length).toBe(setCallsBefore);
  });

  it('[Migration][ResidualPlaintext][ServerToken] strips the plaintext authToken when authToken and authTokenRef coexist', async () => {
    Platform.OS = 'ios';
    await AsyncStorage.setItem(
      STORAGE_KEYS.SERVER_API_CONFIG,
      JSON.stringify({
        scheme: 'https',
        serverPort: 5000,
        authToken: 'residual-plain-token',
        authTokenRef: SECURE_KEYS.SERVER_API_TOKEN,
      })
    );

    await migrateSecretsToSecureStorage();

    expect(await secureGetItem(SECURE_KEYS.SERVER_API_TOKEN)).toBe('residual-plain-token');
    const raw = JSON.parse((await AsyncStorage.getItem(STORAGE_KEYS.SERVER_API_CONFIG)) ?? '{}');
    expect(raw.authToken).toBeUndefined();
    expect(raw.authTokenRef).toBe(SECURE_KEYS.SERVER_API_TOKEN);
    expect(raw.scheme).toBe('https');
  });

  it('[Migration][ServerToken] moves legacy plaintext server authToken into SecureStore with authTokenRef', async () => {
    Platform.OS = 'ios';
    await AsyncStorage.setItem(
      STORAGE_KEYS.SERVER_API_CONFIG,
      JSON.stringify({ scheme: 'https', serverPort: 5000, authToken: 'legacy-plain-token' })
    );

    await migrateSecretsToSecureStorage();

    expect(await secureGetItem(SECURE_KEYS.SERVER_API_TOKEN)).toBe('legacy-plain-token');
    const raw = JSON.parse((await AsyncStorage.getItem(STORAGE_KEYS.SERVER_API_CONFIG)) ?? '{}');
    expect(raw.authToken).toBeUndefined();
    expect(raw.authTokenRef).toBe(SECURE_KEYS.SERVER_API_TOKEN);
    expect(raw.scheme).toBe('https');
  });

  it('[Migration][Noop] leaves storage and SecureStore untouched when no plaintext secrets exist', async () => {
    Platform.OS = 'ios';
    await AsyncStorage.setItem(
      STORAGE_KEYS.SERVER_API_CONFIG,
      JSON.stringify({ scheme: 'https', serverPort: 5000 })
    );
    const rawBefore = await AsyncStorage.getItem(STORAGE_KEYS.SERVER_API_CONFIG);

    await migrateSecretsToSecureStorage();

    expect(vi.mocked(SecureStore.setItemAsync)).not.toHaveBeenCalled();
    expect(await AsyncStorage.getItem(STORAGE_KEYS.SERVER_API_CONFIG)).toBe(rawBefore);
  });

  it('[Migration][RoundTrip] saveBrokerConfig persists only the host (no credentials, no port)', async () => {
    await saveBrokerConfig({ ...BASE_BROKER_DEFAULTS, host: 'srv.local' });
    const raw = JSON.parse((await AsyncStorage.getItem(STORAGE_KEYS.BROKER_CONFIG)) ?? '{}');
    expect(raw).toEqual({ host: 'srv.local' });
    expect('password' in raw).toBe(false);
    expect('username' in raw).toBe(false);
    expect('port' in raw).toBe(false);

    const loaded = await loadBrokerConfig(BASE_BROKER_DEFAULTS);
    expect(loaded.host).toBe('srv.local');
  });

  it('[Migration][Sanitize] sanitizeBrokerConfig keeps the host and always uses the caller-provided ephemeral clientId', () => {
    const clean = sanitizeBrokerConfig(
      { host: '  srv.local  ', port: 8084, clientId: 'ESP32_SmartHome_Core' },
      BASE_BROKER_DEFAULTS
    );
    expect(clean).toEqual({ host: 'srv.local', clientId: BASE_BROKER_DEFAULTS.clientId });

    const fallback = sanitizeBrokerConfig('garbage', BASE_BROKER_DEFAULTS);
    expect(fallback).toEqual(BASE_BROKER_DEFAULTS);
  });
});

describe('Server API config storage (Phase 5F — Task F1 schema, consumed by Task F3)', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    secureStorageTestReset();
  });

  it('[ServerApi][Defaults] https is the default scheme and corrupt config falls back to defaults', () => {
    expect(DEFAULT_SERVER_API_CONFIG.scheme).toBe('https');
    expect(DEFAULT_SERVER_API_CONFIG.serverPort).toBe(8443);
    expect(sanitizeServerApiConfig('garbage', DEFAULT_SERVER_API_CONFIG)).toEqual(
      DEFAULT_SERVER_API_CONFIG
    );
    expect(
      sanitizeServerApiConfig({ scheme: 'ftp', serverPort: -1 }, DEFAULT_SERVER_API_CONFIG)
    ).toEqual({
      scheme: 'https',
      serverPort: 8443,
    });
  });

  it('[ServerApi][Storage] persists scheme/serverPort/authTokenRef and never a plaintext token', async () => {
    await saveServerApiConfig({
      scheme: 'http',
      serverPort: 8443,
      authTokenRef: SECURE_KEYS.SERVER_API_TOKEN,
    });
    const loaded = await loadServerApiConfig();
    expect(loaded.scheme).toBe('http');
    expect(loaded.serverPort).toBe(8443);
    expect(loaded.authTokenRef).toBe(SECURE_KEYS.SERVER_API_TOKEN);

    const raw = JSON.parse((await AsyncStorage.getItem(STORAGE_KEYS.SERVER_API_CONFIG)) ?? '{}');
    expect(raw.authToken).toBeUndefined();
  });
});

/** Clears the in-memory SecureStore mock + web fallback between tests. */
function secureStorageTestReset(): void {
  vi.mocked(SecureStore.setItemAsync).mockClear();
  vi.mocked(SecureStore.getItemAsync).mockClear();
  vi.mocked(SecureStore.deleteItemAsync).mockClear();
  (
    SecureStore as unknown as { __clearSecureStoreMockStore?: () => void }
  ).__clearSecureStoreMockStore?.();
}
