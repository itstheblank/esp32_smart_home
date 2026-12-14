import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import {
  SECURE_KEYS,
  secureGetItem,
  secureSetItem,
  secureDeleteItem,
  isSecureKey,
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
  DEFAULT_SERVER_API_CONFIG,
} from '../appStorage';

const BASE_BROKER_DEFAULTS = {
  host: '192.168.137.1',
  port: 8083,
  path: '/mqtt',
  clientId: 'App_Mobile_test',
  keepAlive: 30,
  useSsl: false,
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

  beforeEach(() => {
    secureStorageTestReset();
    Platform.OS = originalOs;
    warnSpy.mockClear();
  });

  afterEach(() => {
    Platform.OS = originalOs;
  });

  it('[Secure][Keys] exposes stable secret key refs for MQTT password and server API token', () => {
    expect(SECURE_KEYS.MQTT_PASSWORD).toBe('sm_mqtt_password');
    expect(SECURE_KEYS.SERVER_API_TOKEN).toBe('sm_server_api_token');
    expect(isSecureKey(SECURE_KEYS.MQTT_PASSWORD)).toBe(true);
    expect(isSecureKey('arbitrary_injected_key')).toBe(false);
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

    await secureSetItem(SECURE_KEYS.MQTT_PASSWORD, 's3cret');
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith(
      SECURE_KEYS.MQTT_PASSWORD,
      's3cret',
      opts
    );

    expect(await secureGetItem(SECURE_KEYS.MQTT_PASSWORD)).toBe('s3cret');
    expect(SecureStore.getItemAsync).toHaveBeenCalledWith(SECURE_KEYS.MQTT_PASSWORD, opts);

    await secureDeleteItem(SECURE_KEYS.MQTT_PASSWORD);
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(SECURE_KEYS.MQTT_PASSWORD, opts);
    expect(await secureGetItem(SECURE_KEYS.MQTT_PASSWORD)).toBeNull();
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
    await secureSetItem(SECURE_KEYS.MQTT_PASSWORD, 'top-secret');
    expect(await AsyncStorage.getItem(SECURE_KEYS.MQTT_PASSWORD)).toBeNull();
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

  it('[Migration][Broker] moves legacy plaintext broker password into SecureStore, rewrites config with passwordRef, and keeps other fields', async () => {
    Platform.OS = 'ios';
    await AsyncStorage.setItem(
      STORAGE_KEYS.BROKER_CONFIG,
      JSON.stringify({
        host: '192.168.1.15',
        port: 8084,
        path: '/mqtt',
        keepAlive: 30,
        useSsl: true,
        username: 'app_user',
        password: 'legacy-plain-pw',
      })
    );

    await migrateSecretsToSecureStorage();

    expect(await secureGetItem(SECURE_KEYS.MQTT_PASSWORD)).toBe('legacy-plain-pw');
    const raw = JSON.parse((await AsyncStorage.getItem(STORAGE_KEYS.BROKER_CONFIG)) ?? '{}');
    expect(raw.password).toBeUndefined();
    expect(raw.passwordRef).toBe(SECURE_KEYS.MQTT_PASSWORD);
    expect(raw.username).toBe('app_user');
    expect(raw.host).toBe('192.168.1.15');
    expect(raw.port).toBe(8084);
    expect(raw.useSsl).toBe(true);
  });

  it('[Migration][Idempotent] second run is a no-op: no duplicate SecureStore writes, no plaintext resurrection', async () => {
    Platform.OS = 'ios';
    await AsyncStorage.setItem(
      STORAGE_KEYS.BROKER_CONFIG,
      JSON.stringify({
        host: 'h',
        port: 8084,
        path: '/mqtt',
        keepAlive: 30,
        useSsl: true,
        password: 'pw1',
      })
    );
    await migrateSecretsToSecureStorage();
    const afterFirst = await AsyncStorage.getItem(STORAGE_KEYS.BROKER_CONFIG);
    const writeCallsAfterFirst = vi.mocked(SecureStore.setItemAsync).mock.calls.length;

    await migrateSecretsToSecureStorage();

    expect(vi.mocked(SecureStore.setItemAsync).mock.calls.length).toBe(writeCallsAfterFirst);
    expect(await AsyncStorage.getItem(STORAGE_KEYS.BROKER_CONFIG)).toBe(afterFirst);
    expect(await secureGetItem(SECURE_KEYS.MQTT_PASSWORD)).toBe('pw1');
  });

  it('[Migration][ResidualPlaintext] strips the plaintext password when password and passwordRef coexist (failed prior AsyncStorage rewrite)', async () => {
    Platform.OS = 'ios';
    // Simulate a previous boot that wrote SecureStore but crashed BEFORE the
    // AsyncStorage rewrite: the config carries BOTH plaintext and ref.
    await secureSetItem(SECURE_KEYS.MQTT_PASSWORD, 'stale-secure-pw');
    const setCallsBefore = vi.mocked(SecureStore.setItemAsync).mock.calls.length;
    await AsyncStorage.setItem(
      STORAGE_KEYS.BROKER_CONFIG,
      JSON.stringify({
        host: '192.168.1.15',
        port: 8084,
        path: '/mqtt',
        keepAlive: 30,
        useSsl: true,
        username: 'app_user',
        password: 'residual-plain-pw',
        passwordRef: SECURE_KEYS.MQTT_PASSWORD,
      })
    );

    await migrateSecretsToSecureStorage();

    // SecureStore is re-written idempotently from the residual plaintext
    expect(vi.mocked(SecureStore.setItemAsync).mock.calls.length).toBe(setCallsBefore + 1);
    expect(await secureGetItem(SECURE_KEYS.MQTT_PASSWORD)).toBe('residual-plain-pw');
    // ...and the AsyncStorage entry is rewritten to strip the plaintext field
    const raw = JSON.parse((await AsyncStorage.getItem(STORAGE_KEYS.BROKER_CONFIG)) ?? '{}');
    expect(raw.password).toBeUndefined();
    expect(raw.passwordRef).toBe(SECURE_KEYS.MQTT_PASSWORD);
    expect(raw.username).toBe('app_user');
    expect(raw.host).toBe('192.168.1.15');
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
      STORAGE_KEYS.BROKER_CONFIG,
      JSON.stringify({ host: 'h', port: 8083, path: '/mqtt', keepAlive: 30, useSsl: false })
    );
    const rawBefore = await AsyncStorage.getItem(STORAGE_KEYS.BROKER_CONFIG);

    await migrateSecretsToSecureStorage();

    expect(vi.mocked(SecureStore.setItemAsync)).not.toHaveBeenCalled();
    expect(await AsyncStorage.getItem(STORAGE_KEYS.BROKER_CONFIG)).toBe(rawBefore);
  });

  it('[Migration][RoundTrip] saveBrokerConfig persists username/passwordRef but never a plaintext password', async () => {
    await saveBrokerConfig({
      ...BASE_BROKER_DEFAULTS,
      username: 'emqx_user',
      passwordRef: SECURE_KEYS.MQTT_PASSWORD,
    });
    const raw = JSON.parse((await AsyncStorage.getItem(STORAGE_KEYS.BROKER_CONFIG)) ?? '{}');
    expect(raw.username).toBe('emqx_user');
    expect(raw.passwordRef).toBe(SECURE_KEYS.MQTT_PASSWORD);
    expect('password' in raw).toBe(false);

    const loaded = await loadBrokerConfig(BASE_BROKER_DEFAULTS);
    expect(loaded.username).toBe('emqx_user');
    expect(loaded.passwordRef).toBe(SECURE_KEYS.MQTT_PASSWORD);
  });

  it('[Migration][Sanitize] sanitizeBrokerConfig keeps valid username/passwordRef and drops invalid shapes', () => {
    const clean = sanitizeBrokerConfig(
      { ...BASE_BROKER_DEFAULTS, username: '  u1  ', passwordRef: SECURE_KEYS.MQTT_PASSWORD },
      BASE_BROKER_DEFAULTS
    );
    expect(clean.username).toBe('u1');
    expect(clean.passwordRef).toBe(SECURE_KEYS.MQTT_PASSWORD);

    const bad = sanitizeBrokerConfig(
      { ...BASE_BROKER_DEFAULTS, username: 42, passwordRef: 'arbitrary_key' },
      BASE_BROKER_DEFAULTS
    );
    expect(bad.username).toBeUndefined();
    expect(bad.passwordRef).toBeUndefined();
  });
});

describe('Server API config storage (Phase 5F — Task F1 schema, consumed by Task F3)', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    secureStorageTestReset();
  });

  it('[ServerApi][Defaults] https is the default scheme and corrupt config falls back to defaults', () => {
    expect(DEFAULT_SERVER_API_CONFIG.scheme).toBe('https');
    expect(DEFAULT_SERVER_API_CONFIG.serverPort).toBe(5000);
    expect(sanitizeServerApiConfig('garbage', DEFAULT_SERVER_API_CONFIG)).toEqual(
      DEFAULT_SERVER_API_CONFIG
    );
    expect(
      sanitizeServerApiConfig({ scheme: 'ftp', serverPort: -1 }, DEFAULT_SERVER_API_CONFIG)
    ).toEqual({
      scheme: 'https',
      serverPort: 5000,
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
