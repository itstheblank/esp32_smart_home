import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { buildMqttConnectOptions, resolveMqttCredentials } from '../mqttConnectOptions';
import { SECURE_KEYS, secureSetItem } from '../secureStorage';
import { DEFAULT_BROKER_CONFIG } from '../../context/MqttContext';

const BASE_CONFIG = {
  useSsl: true,
  keepAlive: 30,
};

describe('MQTT WSS defaults (Phase 5F — Task F2)', () => {
  it('[Wss][Defaults] DEFAULT_BROKER_CONFIG flips to encrypted WSS: port 8084 + useSsl true', () => {
    expect(DEFAULT_BROKER_CONFIG.port).toBe(8084);
    expect(DEFAULT_BROKER_CONFIG.useSsl).toBe(true);
  });
});

describe('buildMqttConnectOptions (Phase 5F — Task F2)', () => {
  it('[Connect][Creds] includes userName and password keys exactly when credentials resolve', () => {
    const options = buildMqttConnectOptions(BASE_CONFIG, {
      userName: 'emqx_app_user',
      password: 's3cret',
    });
    expect(options).toEqual({
      useSSL: true,
      keepAliveInterval: 30,
      cleanSession: true,
      timeout: 10,
      userName: 'emqx_app_user',
      password: 's3cret',
    });
  });

  it('[Connect][NoCreds] omits userName/password keys entirely (not empty strings) when absent', () => {
    const options = buildMqttConnectOptions(BASE_CONFIG, {});
    expect('userName' in options).toBe(false);
    expect('password' in options).toBe(false);
    expect(options.useSSL).toBe(true);
    expect(options.cleanSession).toBe(true);
  });

  it('[Connect][UsernameOnly] attaches userName but omits the password key when the password is empty', () => {
    const options = buildMqttConnectOptions(BASE_CONFIG, { userName: 'only-user', password: '' });
    expect(options.userName).toBe('only-user');
    expect('password' in options).toBe(false);
  });

  it('[Connect][Ssl] mirrors config.useSsl so ws:// deployments keep working', () => {
    const plain = buildMqttConnectOptions({ useSsl: false, keepAlive: 15 }, {});
    expect(plain.useSSL).toBe(false);
    expect(plain.keepAliveInterval).toBe(15);
  });
});

describe('resolveMqttCredentials (Phase 5F — Task F2)', () => {
  const originalOs = Platform.OS;

  beforeEach(() => {
    Platform.OS = 'ios';
    (
      SecureStore as unknown as { __clearSecureStoreMockStore?: () => void }
    ).__clearSecureStoreMockStore?.();
  });

  afterEach(() => {
    Platform.OS = originalOs;
  });

  it('[Resolve][SecureStore] resolves the password from SecureStore via passwordRef', async () => {
    await secureSetItem(SECURE_KEYS.MQTT_PASSWORD, 'resolved-pw');
    const creds = await resolveMqttCredentials({
      username: 'emqx_app_user',
      passwordRef: SECURE_KEYS.MQTT_PASSWORD,
    });
    expect(creds).toEqual({ userName: 'emqx_app_user', password: 'resolved-pw' });
  });

  it('[Resolve][NoUsername] returns no credentials when the username is empty — even with a stored password', async () => {
    await secureSetItem(SECURE_KEYS.MQTT_PASSWORD, 'resolved-pw');
    const creds = await resolveMqttCredentials({
      username: '   ',
      passwordRef: SECURE_KEYS.MQTT_PASSWORD,
    });
    expect(creds).toEqual({});
  });

  it('[Resolve][NoRef] returns userName-only credentials when no passwordRef is configured', async () => {
    const creds = await resolveMqttCredentials({ username: 'emqx_app_user' });
    expect(creds).toEqual({ userName: 'emqx_app_user' });
  });

  it('[Resolve][InvalidRef] fail-closed: ignores refs outside the SECURE_KEYS allow-list', async () => {
    const creds = await resolveMqttCredentials({
      username: 'emqx_app_user',
      passwordRef: 'arbitrary_key',
    });
    expect(creds).toEqual({ userName: 'emqx_app_user' });
    expect(SecureStore.getItemAsync).not.toHaveBeenCalled();
  });

  it('[Resolve][SecureStoreThrows] fail-closed: throws instead of silently downgrading to a password-less connect', async () => {
    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('keychain locked'));
    await expect(
      resolveMqttCredentials({
        username: 'emqx_app_user',
        passwordRef: SECURE_KEYS.MQTT_PASSWORD,
      })
    ).rejects.toThrow(/^Failed to resolve MQTT password from SecureStore$/);
  });

  it('[Resolve][SecureStoreThrowsNoLeak] the thrown error message never echoes the underlying SecureStore failure', async () => {
    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(
      new Error('internal keychain detail leaked-pw')
    );
    await expect(
      resolveMqttCredentials({
        username: 'emqx_app_user',
        passwordRef: SECURE_KEYS.MQTT_PASSWORD,
      })
    ).rejects.toThrow(/^Failed to resolve MQTT password from SecureStore$/);
  });
});
