import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import { AppState, Platform, type AppStateStatus } from 'react-native';
import Paho from 'paho-mqtt';
import { BrokerStatus, MQTT_TOPICS } from '@repo/contracts';
import { installMqttPolyfill } from '../services/mqttPolyfill';
import { ReconnectScheduler } from '../services/reconnectScheduler';
import { SubscriptionDispatcher, TopicHandler } from '../services/subscriptionDispatcher';
import {
  ConnectionSessionGuard,
  generateEphemeralClientId,
  isReservedClientId,
  safeTeardownPahoClient,
} from '../services/connectionLifecycle';
import { classifyMqttError, type MqttDiagnosticError } from '../services/mqttErrors';
import {
  loadBrokerConfig,
  readBrokerConfigSync,
  saveBrokerConfig,
  sanitizeBrokerConfig,
  type PersistedBrokerConfig,
} from '../services/appStorage';
import {
  buildMqttConnectOptions,
  resolveMqttCredentials,
} from '../services/mqttConnectOptions';
import { useI18n } from './I18nContext';

// Ensure safe environment before Paho initialization
installMqttPolyfill();

export type BrokerConfig = PersistedBrokerConfig;

// Phase 5F (Task F2): WSS is the secure default — EMQX listener wss://<host>:8084/mqtt.
export const DEFAULT_BROKER_CONFIG: BrokerConfig = {
  host: '192.168.137.1',
  port: 8084,
  path: '/mqtt',
  clientId: generateEphemeralClientId(Platform.OS),
  keepAlive: 30,
  useSsl: true,
};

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

export const MqttProvider: React.FC<{
  children: React.ReactNode;
  initialConfig?: Partial<BrokerConfig>;
  autoConnect?: boolean;
}> = ({ children, initialConfig, autoConnect = false }) => {
  const { t } = useI18n();

  // Ephemeral per-mount clientId ensures 2 Chrome tabs or cloned devices NEVER collide on EMQX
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

  useEffect(() => {
    let active = true;
    loadBrokerConfig(sessionDefaults)
      .then((saved) => {
        if (active && !userEditedConfigRef.current) {
          setConfig((prev) =>
            sanitizeBrokerConfig({ ...prev, ...saved, ...initialConfig }, sessionDefaults)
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

  const clientRef = useRef<Paho.Client | null>(null);
  const dispatcherRef = useRef<SubscriptionDispatcher>(new SubscriptionDispatcher());
  const reconnectSchedulerRef = useRef<ReconnectScheduler>(new ReconnectScheduler());
  const sessionGuardRef = useRef<ConnectionSessionGuard>(new ConnectionSessionGuard());
  const configRef = useRef(config);
  configRef.current = config;

  const hasConnectedOnceRef = useRef(false);
  const backgroundedAtRef = useRef<number | null>(null);
  const connectInternalRef = useRef<(targetConfig: BrokerConfig) => Promise<void>>(async () => {});

  const recordError = useCallback((diag: MqttDiagnosticError) => {
    setLastDiagnosticError(diag);
    setLastError(diag.rawMessage || diag.code);
  }, []);

  const scheduleReconnect = useCallback(
    (diag?: MqttDiagnosticError) => {
      if (diag && !diag.retriable) {
        setNextRetryAtMs(null);
        return;
      }
      const delay = reconnectSchedulerRef.current.schedule(() => {
        setNextRetryAtMs(null);
        connectInternalRef.current(configRef.current);
      });
      if (delay !== null) {
        setReconnectAttempt(reconnectSchedulerRef.current.getAttempt());
        setNextRetryAtMs(reconnectSchedulerRef.current.getNextRetryAtMs());
      } else {
        setNextRetryAtMs(null);
      }
    },
    []
  );

  const connectInternal = useCallback(
    async (targetConfig: BrokerConfig) => {
      // Tear down any previous socket BEFORE creating a fresh one (M-01 zombie socket guard)
      const prevClient = clientRef.current;
      clientRef.current = null;
      safeTeardownPahoClient(prevClient);

      const gen = sessionGuardRef.current.nextSession();
      setSessionGen(gen);
      reconnectSchedulerRef.current.cancelTimer();
      setNextRetryAtMs(null);

      // Pause cleanly if OS already reports offline; otherwise ensure scheduler online flag is synced
      if (!isBrowserOnline()) {
        reconnectSchedulerRef.current.setNetworkOnline(false);
        setIsNetworkOffline(true);
        setStatus('DISCONNECTED');
        recordError(classifyMqttError('Network offline', { isNetworkOnline: false }));
        return;
      }
      if (reconnectSchedulerRef.current.isPausedOffline()) {
        reconnectSchedulerRef.current.setNetworkOnline(true);
        setIsNetworkOffline(false);
      }

      if (!targetConfig.host.trim() || isReservedClientId(targetConfig.clientId)) {
        const invalidErr = classifyMqttError('Invalid host or reserved client ID');
        setStatus('DISCONNECTED');
        recordError(invalidErr);
        return;
      }

      try {
        setStatus('CONNECTING');
        setLastError(null);

        // Phase 5F (Task F2): resolve MQTT credentials from SecureStore at connect time.
        // Fail-closed: if the SecureStore read throws, resolveMqttCredentials throws a
        // fixed-message error (never echoing secrets) which the catch below turns into
        // a surfaced connection error state + scheduled retry instead of an anonymous connect.
        const credentials = await resolveMqttCredentials(targetConfig);
        if (!sessionGuardRef.current.isCurrent(gen)) return;

        const client = new Paho.Client(
          targetConfig.host,
          targetConfig.port,
          targetConfig.path,
          targetConfig.clientId
        );

        clientRef.current = client;

        client.onConnectionLost = (responseObject) => {
          if (!sessionGuardRef.current.isCurrent(gen)) return;

          setStatus('DISCONNECTED');
          if (responseObject.errorCode !== 0) {
            const diag = classifyMqttError(responseObject, {
              isNetworkOnline: isBrowserOnline(),
              phase: 'runtime',
            });
            recordError(diag);
            scheduleReconnect(diag);
          }
        };

        client.onMessageArrived = (message) => {
          if (!sessionGuardRef.current.isCurrent(gen)) return;
          dispatcherRef.current.dispatch(message.destinationName, message.payloadString);
        };

        client.connect({
          ...buildMqttConnectOptions(targetConfig, credentials),
          onSuccess: () => {
            if (!sessionGuardRef.current.isCurrent(gen)) {
              safeTeardownPahoClient(client);
              return;
            }
            reconnectSchedulerRef.current.reset();
            setStatus('CONNECTED');
            setReconnectAttempt(0);
            setNextRetryAtMs(null);
            setLastError(null);
            setLastDiagnosticError(null);
            if (hasConnectedOnceRef.current) {
              setReconnectCount((c) => c + 1);
            }
            hasConnectedOnceRef.current = true;

            // Contract v2.0.0: subscribe smarthome/logs (hardware truth) + smarthome/cmd
            // (read-only multi-user observer so sibling tabs sync PENDING & DOOR_JAMMED together)
            try {
              client.subscribe(MQTT_TOPICS.LOGS);
              client.subscribe(MQTT_TOPICS.CMD);
            } catch (subErr) {
              const diag = classifyMqttError(subErr, { phase: 'runtime' });
              recordError(diag);
            }
          },
          onFailure: (err) => {
            if (!sessionGuardRef.current.isCurrent(gen)) return;
            setStatus('DISCONNECTED');
            const diag = classifyMqttError(err, {
              isNetworkOnline: isBrowserOnline(),
              phase: 'connect',
            });
            recordError(diag);
            scheduleReconnect(diag);
          },
        });
      } catch (err: unknown) {
        if (!sessionGuardRef.current.isCurrent(gen)) return;
        setStatus('DISCONNECTED');
        const diag = classifyMqttError(err instanceof Error ? err : t('mqttClientError'), {
          isNetworkOnline: isBrowserOnline(),
          phase: 'connect',
        });
        recordError(diag);
        scheduleReconnect(diag);
      }
    },
    [t, scheduleReconnect, recordError]
  );

  connectInternalRef.current = connectInternal;

  const connect = useCallback(
    (customConfig?: Partial<BrokerConfig> | string, port?: number, path?: string) => {
      reconnectSchedulerRef.current.allowReconnect();
      reconnectSchedulerRef.current.reset();
      setReconnectAttempt(0);
      setNextRetryAtMs(null);

      let target: BrokerConfig = { ...configRef.current };
      let hasChanged = false;

      if (typeof customConfig === 'string') {
        target.host = customConfig;
        hasChanged = true;
        if (port !== undefined) target.port = port;
        if (path !== undefined) target.path = path;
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
      connectInternal(target);
    },
    [connectInternal, sessionDefaults]
  );

  const reconnect = useCallback(() => {
    connect(configRef.current);
  }, [connect]);

  const disconnect = useCallback(() => {
    reconnectSchedulerRef.current.markManualDisconnect();
    sessionGuardRef.current.invalidate();
    setNextRetryAtMs(null);
    setReconnectAttempt(0);
    const prevClient = clientRef.current;
    clientRef.current = null;
    safeTeardownPahoClient(prevClient);
    setStatus('DISCONNECTED');
  }, []);

  const publish = useCallback(
    async (
      topic: string,
      payload: string,
      qos: 0 | 1 | 2 = 0,
      retain: boolean = false
    ): Promise<void> => {
      const client = clientRef.current;
      if (!client || !client.isConnected()) {
        throw new Error(t('mqttSendNotConnected'));
      }
      try {
        const message = new Paho.Message(payload);
        message.destinationName = topic;
        message.qos = qos;
        message.retained = retain;
        client.send(message);
      } catch (err: unknown) {
        // Socket died mid-flight: tear down immediately and trigger reconnect instead of staying fake-CONNECTED
        const diag = classifyMqttError(err, {
          isNetworkOnline: isBrowserOnline(),
          phase: 'publish',
        });
        recordError(diag);
        sessionGuardRef.current.invalidate();
        clientRef.current = null;
        safeTeardownPahoClient(client);
        setStatus('DISCONNECTED');
        scheduleReconnect(diag);
        throw err instanceof Error ? err : new Error(diag.rawMessage);
      }
    },
    [t, recordError, scheduleReconnect]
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
      if (reconnectSchedulerRef.current.isManuallyDisconnected()) return;
      const client = clientRef.current;
      const alive = Boolean(client && client.isConnected());
      if (!alive || forceStaleCheck) {
        reconnectSchedulerRef.current.reset();
        setReconnectAttempt(0);
        void connectInternalRef.current(configRef.current);
      }
    };

    const cleanups: Array<() => void> = [];

    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      const onOnline = () => {
        setIsNetworkOffline(false);
        const shouldReconnect = reconnectSchedulerRef.current.setNetworkOnline(true);
        if (shouldReconnect) {
          checkAndRecoverConnection(false);
        }
      };
      const onOffline = () => {
        setIsNetworkOffline(true);
        reconnectSchedulerRef.current.setNetworkOnline(false);
        setNextRetryAtMs(null);
        sessionGuardRef.current.invalidate();
        const prev = clientRef.current;
        clientRef.current = null;
        safeTeardownPahoClient(prev);
        setStatus('DISCONNECTED');
        recordError(classifyMqttError('Browser offline', { isNetworkOnline: false }));
      };
      const onVisibility = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
          const client = clientRef.current;
          if ((!client || !client.isConnected()) && isBrowserOnline()) {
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
          const staleThresholdMs = configRef.current.keepAlive * 1000;
          const sleptTooLong = bgAt !== null && Date.now() - bgAt >= staleThresholdMs;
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
    const scheduler = reconnectSchedulerRef.current;
    const guard = sessionGuardRef.current;
    return () => {
      scheduler.markManualDisconnect();
      guard.invalidate();
      safeTeardownPahoClient(clientRef.current);
      clientRef.current = null;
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
