import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import { AppState, Platform, type AppStateStatus } from 'react-native';
import { BrokerStatus, MQTT_TOPICS } from '@repo/contracts';
import { parseMqttCommandPayload } from '@repo/validators';
import {
  ServerApiClient,
  buildStreamUrl,
  resolveServerApiBaseUrl,
  type ServerLogEntry,
} from '../services/serverApiClient';
import { ServerStreamClient, type StreamStatusInfo } from '../services/serverStreamClient';
import { SubscriptionDispatcher, TopicHandler } from '../services/subscriptionDispatcher';
import { ConnectionSessionGuard, generateEphemeralClientId } from '../services/connectionLifecycle';
import { classifyMqttError, type MqttDiagnosticError, type MqttErrorCode } from '../services/mqttErrors';
import {
  loadBrokerConfig,
  loadServerApiConfig,
  readBrokerConfigSync,
  saveBrokerConfig,
  sanitizeBrokerConfig,
  type PersistedBrokerConfig,
  type PersistedServerApiConfig,
} from '../services/appStorage';
import { SECURE_KEYS, isSecureKey, secureGetItem } from '../services/secureStorage';
import { useI18n } from './I18nContext';
import { useServerApi } from './ServerApiContext';

export type BrokerConfig = PersistedBrokerConfig;

// SSE era: the "broker" is the Smart Home Web Server — one host, REST + SSE on :5000.
export const DEFAULT_BROKER_CONFIG: BrokerConfig = {
  host: '192.168.137.1',
  clientId: generateEphemeralClientId(Platform.OS),
};

/** Fixed stream-silence budget (kept in sync with ServerStreamClient's default watchdog). */
const STALE_THRESHOLD_MS = 30_000;

export interface MqttContextValue {
  status: BrokerStatus;
  isConnected: boolean;
  isNetworkOffline: boolean;
  config: BrokerConfig;
  brokerConfig: BrokerConfig;
  lastError: string | null;
  lastDiagnosticError: MqttDiagnosticError | null;
  reconnectAttempt: number;
  nextRetryAtMs: number | null;
  reconnectCount: number;
  sessionGen: number;

  connect: (customConfig?: Partial<BrokerConfig> | string, port?: number, path?: string) => void;
  reconnect: () => void;
  disconnect: () => void;
  publish: (topic: string, payload: string, qos?: 0 | 1 | 2, retain?: boolean) => Promise<void>;
  subscribe: (topicPattern: string, handler: TopicHandler) => () => void;
  updateConfig: (newConfig: Partial<BrokerConfig>) => void;
}

const MqttContext = createContext<MqttContextValue | null>(null);

function isBrowserOnline(): boolean {
  if (Platform.OS === 'web' && typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean') {
    return navigator.onLine;
  }
  return true;
}

/** Maps an HTTP status from POST /api/cmd onto a diagnostic error code. */
function commandStatusToErrorCode(status: number | undefined): MqttErrorCode | undefined {
  if (status === 401) return 'AUTH_REQUIRED';
  if (status === 429) return 'RATE_LIMITED';
  if (status === 503) return 'SERVER_UNREACHABLE';
  return undefined;
}

export const MqttProvider: React.FC<{
  children: React.ReactNode;
  initialConfig?: Partial<BrokerConfig>;
  autoConnect?: boolean;
}> = ({ children, initialConfig, autoConnect = false }) => {
  const { t } = useI18n();
  // SSE/POST 401 → propagate to ServerApiContext so the Settings token field
  // surfaces an explicit "auth required" state. ServerApiProvider MUST wrap
  // MqttProvider in AppRoot (provider tree order); `useServerApi()` throws
  // otherwise, which fails fast during wiring rather than silently dropping
  // the report.
  const { reportAuthRequired } = useServerApi();
  const reportAuthRequiredRef = useRef(reportAuthRequired);
  reportAuthRequiredRef.current = reportAuthRequired;

  // Ephemeral per-mount clientId ensures 2 Chrome tabs or cloned devices NEVER share a session label
  const sessionDefaultsRef = useRef<BrokerConfig | null>(null);
  if (!sessionDefaultsRef.current) {
    sessionDefaultsRef.current = {
      ...DEFAULT_BROKER_CONFIG,
      clientId: generateEphemeralClientId(Platform.OS),
    };
  }
  const sessionDefaults = sessionDefaultsRef.current;

  const [config, setConfig] = useState<BrokerConfig>(() => {
    const hydrated = readBrokerConfigSync(sessionDefaults);
    return sanitizeBrokerConfig({ ...hydrated, ...initialConfig }, sessionDefaults);
  });

  // On Web, sync hydration is immediate; on Native, wait for AsyncStorage before autoConnect
  // so we never stall 10s trying the fallback IP before the user's saved LAN IP loads (M-07).
  const [configHydrated, setConfigHydrated] = useState<boolean>(() => Platform.OS === 'web');
  const userEditedConfigRef = useRef(false);
  const initialConfigRef = useRef(initialConfig);

  useEffect(() => {
    let active = true;
    loadBrokerConfig(sessionDefaults)
      .then((saved) => {
        if (active && !userEditedConfigRef.current) {
          setConfig((prev) =>
            sanitizeBrokerConfig(
              { ...prev, ...saved, ...initialConfigRef.current },
              sessionDefaults
            )
          );
        }
      })
      .finally(() => {
        if (active) {
          setConfigHydrated(true);
        }
      });
    return () => {
      active = false;
    };
  }, [sessionDefaults]);

  const [status, setStatus] = useState<BrokerStatus>('DISCONNECTED');
  const [isNetworkOffline, setIsNetworkOffline] = useState<boolean>(() => !isBrowserOnline());
  const [lastError, setLastError] = useState<string | null>(null);
  const [lastDiagnosticError, setLastDiagnosticError] = useState<MqttDiagnosticError | null>(null);
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [nextRetryAtMs, setNextRetryAtMs] = useState<number | null>(null);
  const [reconnectCount, setReconnectCount] = useState(0);
  const [sessionGen, setSessionGen] = useState(0);

  const streamClientRef = useRef<ServerStreamClient | null>(null);
  const dispatcherRef = useRef<SubscriptionDispatcher>(new SubscriptionDispatcher());
  const sessionGuardRef = useRef<ConnectionSessionGuard>(new ConnectionSessionGuard());
  const apiClientRef = useRef<ServerApiClient | null>(null);
  const configRef = useRef(config);
  configRef.current = config;
  const statusRef = useRef<BrokerStatus>('DISCONNECTED');
  statusRef.current = status;
  const manuallyDisconnectedRef = useRef(false);

  const hasConnectedOnceRef = useRef(false);
  const backgroundedAtRef = useRef<number | null>(null);
  const connectInternalRef = useRef<(targetConfig: BrokerConfig) => Promise<void>>(async () => {});

  const recordError = useCallback((diag: MqttDiagnosticError) => {
    setLastDiagnosticError(diag);
    setLastError(diag.rawMessage || diag.code);
  }, []);

  const buildApiClient = useCallback((serverApiConfig: PersistedServerApiConfig): ServerApiClient => {
    return new ServerApiClient({
      baseUrl: resolveServerApiBaseUrl(serverApiConfig, configRef.current.host),
      authTokenProvider: async () => {
        if (!isSecureKey(serverApiConfig.authTokenRef)) return null;
        try {
          return await secureGetItem(serverApiConfig.authTokenRef);
        } catch {
          return null;
        }
      },
    });
  }, []);

  const connectInternal = useCallback(
    async (targetConfig: BrokerConfig) => {
      // Tear down any previous stream BEFORE creating a fresh one (M-01 zombie socket guard)
      const prevStream = streamClientRef.current;
      streamClientRef.current = null;
      prevStream?.stop();

      const gen = sessionGuardRef.current.nextSession();
      setSessionGen(gen);
      manuallyDisconnectedRef.current = false;
      setNextRetryAtMs(null);
      setReconnectAttempt(0);

      if (!isBrowserOnline()) {
        setIsNetworkOffline(true);
        setStatus('DISCONNECTED');
        recordError(classifyMqttError('Network offline', { isNetworkOnline: false }));
        return;
      }
      setIsNetworkOffline(false);

      if (!targetConfig.host.trim()) {
        setStatus('DISCONNECTED');
        recordError(classifyMqttError('Invalid server host', { code: 'INVALID_SERVER_CFG' }));
        return;
      }

      try {
        // Re-read the server config every connect so Settings changes apply
        // without an app restart.
        const serverApiConfig = await loadServerApiConfig();
        if (!sessionGuardRef.current.isCurrent(gen)) return;

        const apiClient = buildApiClient(serverApiConfig);
        apiClientRef.current = apiClient;

        const streamUrl = buildStreamUrl(
          resolveServerApiBaseUrl(serverApiConfig, targetConfig.host)
        );

        const stream = new ServerStreamClient({
          url: streamUrl,
          jitterRatio: 0.2,
          tokenProvider: () => apiClient.getToken(),
          onEntry: (entry: ServerLogEntry) => {
            if (!sessionGuardRef.current.isCurrent(gen)) return;
            // Both smarthome/logs and smarthome/cmd entries flow through the
            // dispatcher so DeviceContext handlers stay topic-driven (cmd echo
            // keeps sibling tabs in sync).
            dispatcherRef.current.dispatch(entry.topic, entry.raw || JSON.stringify(entry));
          },
          onHeartbeat: () => {
            // Keep-alive proves liveness; nothing else to do — the staleness
            // watchdog inside ServerStreamClient was already re-armed.
          },
          onStatus: (next, info?: StreamStatusInfo) => {
            if (!sessionGuardRef.current.isCurrent(gen)) return;
            // BrokerStatus FSM only knows DISCONNECTED/CONNECTING/CONNECTED;
            // RECONNECTING is surfaced through reconnectAttempt/nextRetryAtMs.
            setStatus(next === 'RECONNECTING' ? 'CONNECTING' : next);
            if (next === 'CONNECTED') {
              setReconnectAttempt(0);
              setNextRetryAtMs(null);
              setLastError(null);
              setLastDiagnosticError(null);
              if (hasConnectedOnceRef.current) {
                setReconnectCount((c) => c + 1);
              }
              hasConnectedOnceRef.current = true;
            } else if (next === 'RECONNECTING') {
              setReconnectAttempt(info?.attempt ?? 0);
              setNextRetryAtMs(info?.nextRetryAtMs ?? null);
            }
          },
          onAuthRequired: () => {
            if (!sessionGuardRef.current.isCurrent(gen)) return;
            recordError(
              classifyMqttError('HTTP 401 Unauthorized', { code: 'AUTH_REQUIRED' })
            );
            // Surface to ServerApiContext so the Settings token field flips
            // to the explicit "auth required" state instead of staying idle.
            reportAuthRequiredRef.current();
          },
          onRateLimited: (retryAfterSec: number) => {
            if (!sessionGuardRef.current.isCurrent(gen)) return;
            recordError(
              classifyMqttError(`HTTP 429 rate limited (retry after ${retryAfterSec}s)`, {
                code: 'RATE_LIMITED',
              })
            );
          },
        });

        streamClientRef.current = stream;
        setLastError(null);
        stream.start();
      } catch (err: unknown) {
        if (!sessionGuardRef.current.isCurrent(gen)) return;
        setStatus('DISCONNECTED');
        const diag = classifyMqttError(err instanceof Error ? err : t('mqttClientError'), {
          isNetworkOnline: isBrowserOnline(),
          phase: 'connect',
        });
        recordError(diag);
      }
    },
    [t, recordError, buildApiClient]
  );

  connectInternalRef.current = connectInternal;

  const connect = useCallback(
    (customConfig?: Partial<BrokerConfig> | string, port?: number, path?: string) => {
      void port;
      void path; // SSE transport: REST port/scheme live in the server API config

      let target: BrokerConfig = { ...configRef.current };
      let hasChanged = false;

      if (typeof customConfig === 'string') {
        target.host = customConfig;
        hasChanged = true;
      } else if (customConfig && Object.keys(customConfig).length > 0) {
        target = { ...target, ...customConfig };
        hasChanged = true;
      }

      target = sanitizeBrokerConfig(target, sessionDefaults);

      if (hasChanged) {
        userEditedConfigRef.current = true;
        setConfig(target);
        void saveBrokerConfig(target);
      }
      void connectInternal(target);
    },
    [connectInternal, sessionDefaults]
  );

  const reconnect = useCallback(() => {
    connect(configRef.current);
  }, [connect]);

  const disconnect = useCallback(() => {
    manuallyDisconnectedRef.current = true;
    sessionGuardRef.current.invalidate();
    setNextRetryAtMs(null);
    setReconnectAttempt(0);
    const prev = streamClientRef.current;
    streamClientRef.current = null;
    prev?.stop();
    setStatus('DISCONNECTED');
  }, []);

  const publish = useCallback(
    async (
      topic: string,
      payload: string,
      qos: 0 | 1 | 2 = 0,
      retain: boolean = false
    ): Promise<void> => {
      void qos;
      void retain; // POST /api/cmd is always fresh (no MQTT QoS/retain semantics)

      if (statusRef.current !== 'CONNECTED') {
        throw new Error(t('mqttSendNotConnected'));
      }
      if (topic !== MQTT_TOPICS.CMD) {
        throw new Error(t('mqttInvalidCommandTopic', { topic }));
      }

      const parsed = parseMqttCommandPayload(payload);
      if (!parsed.success || !parsed.data) {
        throw new Error(parsed.error ?? t('mqttClientError'));
      }

      const apiClient = apiClientRef.current;
      if (!apiClient) {
        throw new Error(t('mqttSendNotConnected'));
      }

      try {
        await apiClient.sendCommand(parsed.data);
      } catch (err: unknown) {
        const status = typeof err === 'object' && err !== null && 'status' in err
          ? (err as { status?: number }).status
          : undefined;
        const rawMessage = err instanceof Error ? err.message : String(err ?? '');
        const diag = classifyMqttError(rawMessage, {
          isNetworkOnline: isBrowserOnline(),
          phase: 'publish',
          code: commandStatusToErrorCode(status),
        });
        recordError(diag);
        if (status === 401) {
          // Mirror the SSE stream path: surface the explicit "auth required"
          // flag so the Settings token field can prompt the user to enter one.
          reportAuthRequiredRef.current();
        }
        throw err instanceof Error ? err : new Error(diag.rawMessage);
      }
    },
    [t, recordError]
  );

  const subscribe = useCallback((topicPattern: string, handler: TopicHandler): (() => void) => {
    return dispatcherRef.current.subscribe(topicPattern, handler);
  }, []);

  const updateConfig = useCallback(
    (newConfig: Partial<BrokerConfig>) => {
      userEditedConfigRef.current = true;
      setConfig((prev) => {
        const merged = sanitizeBrokerConfig({ ...prev, ...newConfig }, sessionDefaults);
        void saveBrokerConfig(merged);
        return merged;
      });
    },
    [sessionDefaults]
  );

  // Auto-connect ONCE broker config has hydrated from storage
  useEffect(() => {
    if (!autoConnect || !configHydrated) return;
    void connectInternalRef.current(configRef.current);
  }, [autoConnect, configHydrated]);

  // OS Network (Web online/offline + visibilitychange) & Native AppState (background/foreground)
  useEffect(() => {
    const checkAndRecoverConnection = (forceStaleCheck: boolean) => {
      if (manuallyDisconnectedRef.current) return;
      const alive = streamClientRef.current?.getStatus() === 'CONNECTED';
      if (!alive || forceStaleCheck) {
        setReconnectAttempt(0);
        void connectInternalRef.current(configRef.current);
      }
    };

    const cleanups: (() => void)[] = [];

    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      const onOnline = () => {
        setIsNetworkOffline(false);
        checkAndRecoverConnection(false);
      };
      const onOffline = () => {
        setIsNetworkOffline(true);
        setNextRetryAtMs(null);
        sessionGuardRef.current.invalidate();
        const prev = streamClientRef.current;
        streamClientRef.current = null;
        prev?.stop();
        setStatus('DISCONNECTED');
        recordError(classifyMqttError('Browser offline', { isNetworkOnline: false }));
      };
      const onVisibility = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
          const alive = streamClientRef.current?.getStatus() === 'CONNECTED';
          if (!alive && isBrowserOnline()) {
            checkAndRecoverConnection(false);
          }
        }
      };

      window.addEventListener('online', onOnline);
      window.addEventListener('offline', onOffline);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibility);
      }
      cleanups.push(() => {
        window.removeEventListener('online', onOnline);
        window.removeEventListener('offline', onOffline);
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', onVisibility);
        }
      });
    } else if (AppState && typeof AppState.addEventListener === 'function') {
      const sub = AppState.addEventListener('change', (nextState: AppStateStatus) => {
        if (nextState === 'background' || nextState === 'inactive') {
          backgroundedAtRef.current = Date.now();
        } else if (nextState === 'active') {
          const bgAt = backgroundedAtRef.current;
          backgroundedAtRef.current = null;
          const sleptTooLong = bgAt !== null && Date.now() - bgAt >= STALE_THRESHOLD_MS;
          checkAndRecoverConnection(sleptTooLong);
        }
      });
      cleanups.push(() => sub?.remove?.());
    }

    return () => {
      cleanups.forEach((fn) => fn());
    };
  }, [recordError]);

  // Clean shutdown on unmount
  useEffect(() => {
    const guard = sessionGuardRef.current;
    return () => {
      guard.invalidate();
      streamClientRef.current?.stop();
      streamClientRef.current = null;
    };
  }, []);

  const value: MqttContextValue = {
    status,
    isConnected: status === 'CONNECTED',
    isNetworkOffline,
    config,
    brokerConfig: config,
    lastError,
    lastDiagnosticError,
    reconnectAttempt,
    nextRetryAtMs,
    reconnectCount,
    sessionGen,
    connect,
    reconnect,
    disconnect,
    publish,
    subscribe,
    updateConfig,
  };

  return <MqttContext.Provider value={value}>{children}</MqttContext.Provider>;
};

export const useMqtt = (): MqttContextValue => {
  const context = useContext(MqttContext);
  if (!context) {
    throw new Error('useMqtt must be used within a MqttProvider');
  }
  return context;
};
