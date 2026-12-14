/**
 * MQTT connect options builder (Phase 5F — Task F2).
 *
 * Pure + host-testable: MqttContext resolves the password from SecureStore via
 * {@link resolveMqttCredentials}, then passes the built options straight into
 * `Paho.Client.connect(...)`. Credential keys are omitted (never empty strings)
 * so zero-auth EMQX deployments behave exactly as before.
 */
import { isSecureKey, secureGetItem } from './secureStorage';

export interface MqttConnectCredentials {
  userName?: string;
  password?: string;
}

export interface MqttConnectTarget {
  useSsl: boolean;
  keepAlive: number;
}

export interface MqttConnectOptions extends MqttConnectCredentials {
  useSSL: boolean;
  keepAliveInterval: number;
  cleanSession: boolean;
  timeout: number;
}

/**
 * Builds the Paho connect options. `userName`/`password` keys are attached only
 * when non-empty; `useSSL` mirrors the stored broker config (WSS when true).
 */
export function buildMqttConnectOptions(
  target: MqttConnectTarget,
  credentials: MqttConnectCredentials
): MqttConnectOptions {
  const options: MqttConnectOptions = {
    useSSL: target.useSsl,
    keepAliveInterval: target.keepAlive,
    cleanSession: true,
    timeout: 10,
  };
  const userName = (credentials.userName ?? '').trim();
  const password = credentials.password ?? '';
  if (userName) options.userName = userName;
  if (password) options.password = password;
  return options;
}

/**
 * Resolves MQTT credentials for a stored broker config:
 * - username missing → no credentials at all;
 * - `passwordRef` must be one of the SECURE_KEYS allow-list (fail-closed against
 *   arbitrary ref injection) and resolves via SecureStore at connect time — the
 *   plaintext password never touches AsyncStorage;
 * - fail-closed (matches `ServerApiClient`'s token provider): when a `passwordRef`
 *   is configured but the SecureStore read throws, this THROWS instead of silently
 *   downgrading to a password-less (anonymous) connect. The thrown message is a
 *   fixed string so no secret or SecureStore internals can leak into logs.
 */
export async function resolveMqttCredentials(config: {
  username?: string;
  passwordRef?: string;
}): Promise<MqttConnectCredentials> {
  const userName = (config.username ?? '').trim();
  if (!userName) return {};

  if (isSecureKey(config.passwordRef)) {
    try {
      const password = await secureGetItem(config.passwordRef);
      return password ? { userName, password } : { userName };
    } catch {
      throw new Error('Failed to resolve MQTT password from SecureStore');
    }
  }

  return { userName };
}
