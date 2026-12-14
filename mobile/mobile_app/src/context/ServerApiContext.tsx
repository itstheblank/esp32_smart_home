import React, { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react';
import {
  DEFAULT_SERVER_API_CONFIG,
  loadServerApiConfig,
  readServerApiConfigSync,
  sanitizeServerApiConfig,
  saveServerApiConfig,
  type PersistedServerApiConfig,
} from '../services/appStorage';
import { ServerApiClient, resolveServerApiBaseUrl } from '../services/serverApiClient';
import { SECURE_KEYS, isSecureKey, secureGetItem, secureSetItem } from '../services/secureStorage';
import { useMqtt } from './MqttContext';

export interface ServerApiContextValue {
  /** Shared REST client (Bearer auth resolved per request from SecureStore). */
  client: ServerApiClient;
  config: PersistedServerApiConfig;
  updateServerApiConfig: (patch: Partial<PersistedServerApiConfig>) => void;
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
  const { brokerConfig } = useMqtt();

  const [config, setConfig] = useState<PersistedServerApiConfig>(() => readServerApiConfigSync());
  const [serverAuthRequired, setServerAuthRequired] = useState(false);

  // Async restore for Native (web hydrates synchronously above)
  useEffect(() => {
    let active = true;
    loadServerApiConfig().then((saved) => {
      if (active) setConfig(saved);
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
        baseUrl: resolveServerApiBaseUrl(config, brokerConfig.host),
        authTokenProvider: async () => {
          if (!isSecureKey(config.authTokenRef)) return null;
          try {
            return await secureGetItem(config.authTokenRef);
          } catch {
            return null;
          }
        },
      }),
    [config, brokerConfig.host]
  );

  const updateServerApiConfig = useCallback((patch: Partial<PersistedServerApiConfig>) => {
    setConfig((prev) => {
      const merged = sanitizeServerApiConfig({ ...prev, ...patch }, DEFAULT_SERVER_API_CONFIG);
      void saveServerApiConfig(merged);
      return merged;
    });
  }, []);

  const saveApiToken = useCallback(
    async (token: string) => {
      const trimmed = token.trim();
      if (!trimmed) return;
      await secureSetItem(SECURE_KEYS.SERVER_API_TOKEN, trimmed);
      updateServerApiConfig({ authTokenRef: SECURE_KEYS.SERVER_API_TOKEN });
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
