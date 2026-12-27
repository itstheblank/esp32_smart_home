import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
} from 'react';
import {
  DEFAULT_SERVER_API_CONFIG,
  loadBrokerConfig,
  loadServerApiConfig,
  migrateSecretsToSecureStorage,
  readBrokerConfigSync,
  readServerApiConfigSync,
  sanitizeServerApiConfig,
  saveServerApiConfig,
  type PersistedServerApiConfig,
} from '../services/appStorage';
import { ApiTokenSchema } from '@repo/validators';
import { ServerApiClient, resolveServerApiBaseUrl } from '../services/serverApiClient';
import { SECURE_KEYS, isSecureKey, secureGetItem, secureSetItem } from '../services/secureStorage';

/**
 * Fallback broker host when no dedicated `serverHost` is configured and the
 * broker storage is empty. Mirrors the SSE-era default used by
 * `MqttContext.DEFAULT_BROKER_CONFIG.host` (the canonical default lives there
 * — we only need a sentinel here so `readBrokerConfigSync` returns a real
 * value on cold start).
 */
const BROKER_HOST_FALLBACK = '192.168.137.1';

export interface ServerApiContextValue {
  /** Shared REST client (Bearer auth resolved per request from SecureStore). */
  client: ServerApiClient;
  config: PersistedServerApiConfig;
  updateServerApiConfig: (patch: Partial<PersistedServerApiConfig>) => Promise<void>;
  /** Persists a new API token in SecureStore and clears the 401 flag. */
  saveApiToken: (token: string) => Promise<void>;
  /** Explicit "auth required" state surfaced from HTTP 401 cold-join responses. */
  serverAuthRequired: boolean;
  /** Marks the explicit auth-required state (called on HTTP 401). */
  reportAuthRequired: () => void;
  acknowledgeAuthRequired: () => void;
}

const ServerApiContext = createContext<ServerApiContextValue | null>(null);

export const ServerApiProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [config, setConfig] = useState<PersistedServerApiConfig>(() => readServerApiConfigSync());
  // Latest committed config, read synchronously by updateServerApiConfig so
  // the persist is initiated OUTSIDE the React state updater (no fire-and-forget
  // write racing readers like connectInternal's loadServerApiConfig()).
  const configRef = useRef(config);
  configRef.current = config;

  const [serverAuthRequired, setServerAuthRequired] = useState(false);

  // Broker host fallback (used when serverHost is empty): read directly from
  // storage instead of via useMqtt() so ServerApiProvider can wrap MqttProvider
  // — MqttContext now reads it back to call ServerApiContext.reportAuthRequired()
  // on stream / POST 401s.
  const [brokerFallbackHost, setBrokerFallbackHost] = useState<string>(() =>
    readBrokerConfigSync({ host: BROKER_HOST_FALLBACK, clientId: '' }).host
  );

  // Async restore for Native (web hydrates synchronously above).
  // M-5: await legacy secret migration BEFORE loading the server config so
  // upgraded installs never fire an initial unauthenticated request.
  useEffect(() => {
    let active = true;
    void migrateSecretsToSecureStorage()
      .catch(() => undefined)
      .then(() => loadServerApiConfig())
      .then((saved) => {
        if (active) setConfig(saved);
      });
    loadBrokerConfig({ host: BROKER_HOST_FALLBACK, clientId: '' }).then((saved) => {
      if (active) setBrokerFallbackHost(saved.host);
    });
    return () => {
      active = false;
    };
  }, []);

  // One shared client; rebuilt only when the endpoint (host/scheme/port) or
  // token ref changes. The token itself is re-read from SecureStore per request.
  const client = useMemo(
    () =>
      new ServerApiClient({
        baseUrl: resolveServerApiBaseUrl(config, brokerFallbackHost),
        authTokenProvider: async () => {
          if (!isSecureKey(config.authTokenRef)) return null;
          try {
            return await secureGetItem(config.authTokenRef);
          } catch {
            return null;
          }
        },
      }),
    [config, brokerFallbackHost]
  );

  /**
   * Merges the patch into the current config, persists it, and resolves only
   * AFTER the AsyncStorage write completes. Callers that immediately trigger a
   * re-read of storage (Settings "Save & Connect" → connectInternal →
   * loadServerApiConfig) must await this so the first connect sees the freshly
   * saved host/scheme/port instead of the previous session's values.
   */
  const updateServerApiConfig = useCallback(
    (patch: Partial<PersistedServerApiConfig>): Promise<void> => {
      const merged = sanitizeServerApiConfig(
        { ...configRef.current, ...patch },
        DEFAULT_SERVER_API_CONFIG
      );
      configRef.current = merged;
      setConfig(merged);
      return saveServerApiConfig(merged).then(() => undefined);
    },
    []
  );

  const saveApiToken = useCallback(
    async (token: string) => {
      const trimmed = token.trim();
      if (!trimmed) return;
      // M-4: enforce ApiTokenSchema (>=16 printable non-whitespace chars).
      const parsed = ApiTokenSchema.safeParse(trimmed);
      if (!parsed.success) {
        throw new Error(parsed.error.issues[0]?.message ?? 'Invalid API token');
      }
      await secureSetItem(SECURE_KEYS.SERVER_API_TOKEN, trimmed);
      // Await the ref persist so the storage write lands before callers toast
      // success or trigger a connect that re-reads the config.
      await updateServerApiConfig({ authTokenRef: SECURE_KEYS.SERVER_API_TOKEN });
      setServerAuthRequired(false);
    },
    [updateServerApiConfig]
  );

  const acknowledgeAuthRequired = useCallback(() => setServerAuthRequired(false), []);
  const reportAuthRequired = useCallback(() => setServerAuthRequired(true), []);

  return (
    <ServerApiContext.Provider
      value={{
        client,
        config,
        updateServerApiConfig,
        saveApiToken,
        serverAuthRequired,
        reportAuthRequired,
        acknowledgeAuthRequired,
      }}
    >
      {children}
    </ServerApiContext.Provider>
  );
};

export const useServerApi = (): ServerApiContextValue => {
  const context = useContext(ServerApiContext);
  if (!context) {
    throw new Error('useServerApi must be used within a ServerApiProvider');
  }
  return context;
};
