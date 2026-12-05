import React, { useState, useEffect, useRef, useCallback } from 'react';
import { View, StyleSheet, Platform } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import {
  useFonts,
  PlusJakartaSans_400Regular,
  PlusJakartaSans_500Medium,
  PlusJakartaSans_600SemiBold,
  PlusJakartaSans_700Bold,
  PlusJakartaSans_800ExtraBold,
} from '@expo-google-fonts/plus-jakarta-sans';

// Context Providers
import { ThemeProvider, useTheme } from './context/ThemeContext';
import { I18nProvider, useI18n } from './context/I18nContext';
import { MqttProvider, useMqtt } from './context/MqttContext';
import { DeviceProvider, useDevice } from './context/DeviceContext';
import { LogProvider, useAppLogs } from './context/LogContext';

// Screens & Navigation
import AsyncStorage from '@react-native-async-storage/async-storage';
import { SplashScreen } from './screens/SplashScreen';
import { DashboardScreen } from './screens/DashboardScreen';
import { ActivityLogScreen } from './screens/ActivityLogScreen';
import { RulesScreen } from './screens/RulesScreen';
import { SettingsScreen } from './screens/SettingsScreen';
import { AppHeader } from './components/navigation/AppHeader';
import { FloatingDockBar, TabType } from './components/navigation/FloatingDockBar';
import { InAppNotificationToast } from './components/common/InAppNotificationToast';
import { ServerApiClient, buildServerBaseUrl } from './services/serverApiClient';
import { SERVER_HISTORY_FETCH_LIMIT } from './services/serverLogMapper';
import {
  scheduleLocalNotification,
  triggerHapticFeedback,
  HapticFeedbackKind,
} from './services/notificationService';

const STORAGE_UNLOCKED_KEY = 'APP_IS_UNLOCKED';
const STORAGE_TAB_KEY = 'APP_CURRENT_TAB';
const STORAGE_NOTIF_STATE_KEY = 'SMARTHOME_NOTIF_CFG_STATE';

/** Continuous door-open duration before the reminder notification fires. */
export const DOOR_OPEN_REMINDER_MS = 60_000;

const SERVER_TAB_KEYS: TabType[] = ['home', 'events', 'rules', 'settings'];

function parseStoredTab(raw: string | null): TabType | null {
  return SERVER_TAB_KEYS.find((tab) => tab === raw) ?? null;
}

interface NotifPreferences {
  doorToggle: boolean;
  lightToggle: boolean;
  securityAck: boolean;
  brokerStatus: boolean;
  deniedAlert: boolean;
  doorOpen: boolean;
  motionAlert: boolean;
  lwtAlert: boolean;
}

const DEFAULT_NOTIF_PREFS: NotifPreferences = {
  doorToggle: true,
  lightToggle: true,
  securityAck: true,
  brokerStatus: true,
  deniedAlert: true,
  doorOpen: true,
  motionAlert: true,
  lwtAlert: true,
};

function parseNotifPrefs(raw: string | null | undefined): NotifPreferences {
  if (!raw) return DEFAULT_NOTIF_PREFS;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...DEFAULT_NOTIF_PREFS, ...parsed };
    }
  } catch (_) {}
  return DEFAULT_NOTIF_PREFS;
}

function readWebNotifPrefs(): NotifPreferences | null {
  if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
    try {
      const saved = window.localStorage.getItem(STORAGE_NOTIF_STATE_KEY);
      if (saved !== null) {
        return parseNotifPrefs(saved);
      }
    } catch (_) {}
  }
  return null;
}

interface ToastState {
  visible: boolean;
  type: 'success' | 'warning' | 'error' | 'info';
  title: string;
  description: string;
}

/** Toast severity → haptic kind mapping (info toasts use a light tap). */
const TOAST_HAPTIC_KIND: Record<ToastState['type'], HapticFeedbackKind> = {
  error: 'error',
  warning: 'warning',
  success: 'success',
  info: 'light',
};

export function MainApp() {
  // Synchronous web hydration to prevent Splash Screen flashing on refresh
  const [isUnlocked, setIsUnlocked] = useState<boolean>(() => {
    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage.getItem(STORAGE_UNLOCKED_KEY) === 'true';
    }
    return false;
  });

  const [currentTab, setCurrentTab] = useState<TabType>(() => {
    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
      return parseStoredTab(window.localStorage.getItem(STORAGE_TAB_KEY)) ?? 'home';
    }
    return 'home';
  });

  const { isDarkMode, theme } = useTheme();
  const { isConnected, brokerConfig } = useMqtt();
  const {
    lightState,
    doorState,
    motionState,
    lastAccessEvent,
    esp32Online,
    doorFsm,
    isSecurityAlert,
  } = useDevice();
  const { appendLog, hydrateLogsFromServer } = useAppLogs();
  const { t } = useI18n();

  // Async restore for Native and Web fallback
  useEffect(() => {
    AsyncStorage.getItem(STORAGE_UNLOCKED_KEY)
      .then((saved) => {
        if (saved !== null) {
          setIsUnlocked(saved === 'true');
        }
      })
      .catch(() => {});

    AsyncStorage.getItem(STORAGE_TAB_KEY)
      .then((savedTab) => {
        const tab = parseStoredTab(savedTab);
        if (tab) {
          setCurrentTab(tab);
        }
      })
      .catch(() => {});
  }, []);

  const handleUnlock = () => {
    setIsUnlocked(true);
    AsyncStorage.setItem(STORAGE_UNLOCKED_KEY, 'true').catch(() => {});
    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STORAGE_UNLOCKED_KEY, 'true');
    }
  };

  const handleLock = () => {
    setIsUnlocked(false);
    AsyncStorage.setItem(STORAGE_UNLOCKED_KEY, 'false').catch(() => {});
    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STORAGE_UNLOCKED_KEY, 'false');
    }
  };

  const handleSelectTab = (tab: TabType) => {
    setCurrentTab(tab);
    AsyncStorage.setItem(STORAGE_TAB_KEY, tab).catch(() => {});
    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STORAGE_TAB_KEY, tab);
    }
  };

  const [toast, setToast] = useState<ToastState>({
    visible: false,
    type: 'info',
    title: '',
    description: '',
  });

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const showToastIfEnabled = useCallback(
    (prefKey: keyof NotifPreferences, nextToast: Omit<ToastState, 'visible'>) => {
      // Single delivery path: in-app toast always shows, plus a best-effort OS
      // notification + haptic tick (both silently no-op on web / denial).
      const deliverToast = () => {
        setToast({ visible: true, ...nextToast });
        void scheduleLocalNotification({
          title: nextToast.title,
          body: nextToast.description,
          data: { prefKey, type: nextToast.type },
        });
        void triggerHapticFeedback(TOAST_HAPTIC_KIND[nextToast.type]);
      };
      const webPrefs = readWebNotifPrefs();
      if (webPrefs) {
        if (webPrefs[prefKey] !== false) {
          deliverToast();
        }
        return;
      }
      AsyncStorage.getItem(STORAGE_NOTIF_STATE_KEY)
        .then((saved) => {
          if (!mountedRef.current) return;
          const prefs = parseNotifPrefs(saved);
          if (prefs[prefKey] !== false) {
            deliverToast();
          }
        })
        .catch(() => {
          if (!mountedRef.current) return;
          deliverToast();
        });
    },
    []
  );

  const prevLightStateRef = useRef(lightState);
  const prevDoorStateRef = useRef(doorState);
  const prevMotionStateRef = useRef(motionState);
  const prevAccessEventRef = useRef(lastAccessEvent);
  const prevEsp32OnlineRef = useRef(esp32Online);
  const hasSeenEspOnlineRef = useRef(esp32Online);
  const prevIsConnectedRef = useRef(isConnected);
  const lastDoorJammedRef = useRef(doorFsm === 'JAMMED');

  // Watch for Light state transitions
  useEffect(() => {
    if (lightState !== prevLightStateRef.current) {
      prevLightStateRef.current = lightState;
      appendLog('LIGHT', 'INFO', 'LOG_LIGHT_STATE', { state: lightState }, 'smarthome/logs');
      showToastIfEnabled('lightToggle', {
        type: 'info',
        title: lightState === 'ON' ? t('notifPopupLightOnTitle') : t('notifPopupLightOffTitle'),
        description: lightState === 'ON' ? t('notifPopupLightOnDesc') : t('notifPopupLightOffDesc'),
      });
    }
  }, [lightState, appendLog, showToastIfEnabled, t]);

  // Watch for Door state transitions
  useEffect(() => {
    if (doorState !== prevDoorStateRef.current) {
      prevDoorStateRef.current = doorState;
      appendLog('DOOR', 'INFO', 'LOG_DOOR_STATE', { state: doorState }, 'smarthome/logs');
      showToastIfEnabled('doorToggle', {
        type: 'info',
        title:
          doorState === 'OPEN' ? t('notifPopupDoorOpenedTitle') : t('notifPopupDoorClosedTitle'),
        description:
          doorState === 'OPEN' ? t('notifPopupDoorOpenedDesc') : t('notifPopupDoorClosedDesc'),
      });
    }
  }, [doorState, appendLog, showToastIfEnabled, t]);

  // Watch for Motion sensor transitions
  useEffect(() => {
    if (motionState !== prevMotionStateRef.current) {
      prevMotionStateRef.current = motionState;
      appendLog(
        'MOTION',
        'INFO',
        motionState === 'DETECTED' ? 'LOG_PIR_MOTION' : 'LOG_PIR_CLEAR',
        {},
        'smarthome/logs'
      );
      if (motionState === 'DETECTED') {
        showToastIfEnabled('motionAlert', {
          type: 'warning',
          title: t('notifPopupMotionTitle'),
          description: t('notifPopupMotionDesc'),
        });
      }
    }
  }, [motionState, appendLog, showToastIfEnabled, t]);

  // Watch for every RFID access event (GRANTED and DENIED)
  useEffect(() => {
    if (lastAccessEvent && lastAccessEvent !== prevAccessEventRef.current) {
      prevAccessEventRef.current = lastAccessEvent;
      if (lastAccessEvent.result === 'DENIED') {
        appendLog(
          'SECURITY',
          'ERROR',
          'LOG_RFID_SCAN',
          { uid: lastAccessEvent.uid, res: 'DENIED' },
          'smarthome/logs'
        );
        showToastIfEnabled('deniedAlert', {
          type: 'error',
          title: t('notifPopupDeniedTitle'),
          description: t('notifPopupDeniedDesc', { uid: lastAccessEvent.uid }),
        });
      } else {
        appendLog(
          'SECURITY',
          'INFO',
          'LOG_RFID_SCAN',
          { uid: lastAccessEvent.uid, res: 'GRANTED' },
          'smarthome/logs'
        );
      }
    }
  }, [lastAccessEvent, appendLog, showToastIfEnabled, t]);

  // Watch for Door Jam on transition
  useEffect(() => {
    if (doorFsm === 'JAMMED') {
      if (!lastDoorJammedRef.current) {
        lastDoorJammedRef.current = true;
        setToast({
          visible: true,
          type: 'error',
          title: t('notifPopupDoorJamTitle'),
          description: t('notifPopupDoorJamDesc'),
        });
        appendLog('DOOR', 'ERROR', 'LOG_DOOR_SERVO_JAM');
      }
    } else {
      lastDoorJammedRef.current = false;
    }
  }, [doorFsm, t, appendLog]);

  // Watch for ESP32 Online / LWT Offline transitions
  useEffect(() => {
    if (esp32Online !== prevEsp32OnlineRef.current) {
      prevEsp32OnlineRef.current = esp32Online;
      if (esp32Online) {
        appendLog('SYSTEM', 'INFO', 'LOG_ESP_ONLINE', {}, 'smarthome/logs');
        if (hasSeenEspOnlineRef.current) {
          showToastIfEnabled('lwtAlert', {
            type: 'success',
            title: t('notifPopupReconnectedTitle'),
            description: t('notifPopupReconnectedDesc'),
          });
        }
        hasSeenEspOnlineRef.current = true;
      } else {
        appendLog('SYSTEM', 'WARN', 'LOG_ESP_OFFLINE', {}, 'smarthome/logs');
        showToastIfEnabled('lwtAlert', {
          type: 'warning',
          title: t('notifPopupLwtTitle'),
          description: t('notifPopupLwtDesc'),
        });
      }
    }
  }, [esp32Online, appendLog, showToastIfEnabled, t]);

  // Watch for Broker connect / disconnect transitions
  useEffect(() => {
    if (isConnected !== prevIsConnectedRef.current) {
      prevIsConnectedRef.current = isConnected;
      if (isConnected) {
        appendLog('SYSTEM', 'INFO', 'LOG_BROKER_CONNECTED');
        showToastIfEnabled('brokerStatus', {
          type: 'success',
          title: t('notifPopupMqttOkTitle'),
          description: t('notifPopupMqttOkDesc'),
        });
      } else {
        appendLog('SYSTEM', 'WARN', 'LOG_BROKER_DISCONNECTED');
      }
    }
  }, [isConnected, appendLog, showToastIfEnabled, t]);

  // Watch for Security Alert acknowledged (SystemAuditCard "resolve" tap):
  // fire a clearance confirmation toast when the alert transitions true -> false.
  const prevIsSecurityAlertRef = useRef(isSecurityAlert);
  useEffect(() => {
    if (isSecurityAlert !== prevIsSecurityAlertRef.current) {
      const wasAlert = prevIsSecurityAlertRef.current;
      prevIsSecurityAlertRef.current = isSecurityAlert;
      if (wasAlert && !isSecurityAlert) {
        appendLog('SECURITY', 'INFO', 'LOG_SECURITY_ACK', {}, 'smarthome/logs');
        showToastIfEnabled('securityAck', {
          type: 'success',
          title: t('notifPopupSecurityAckTitle'),
          description: t('notifPopupSecurityAckDesc'),
        });
      }
    }
  }, [isSecurityAlert, appendLog, showToastIfEnabled, t]);

  // 60s Door-Open Reminder: while the door FSM stays OPEN continuously, fire a
  // warning toast + OS notification once. Closing the door (CLOSED /
  // PENDING_CLOSE / JAMMED) or unmounting before the deadline cancels the timer.
  useEffect(() => {
    if (doorFsm !== 'OPEN') {
      return;
    }
    const reminderTimer = setTimeout(() => {
      showToastIfEnabled('doorOpen', {
        type: 'warning',
        title: t('notifPopupDoorOpenTitle'),
        description: t('notifPopupDoorOpenDesc'),
      });
      appendLog('DOOR', 'WARN', 'LOG_DOOR_OPEN_REMINDER');
    }, DOOR_OPEN_REMINDER_MS);
    return () => clearTimeout(reminderTimer);
  }, [doorFsm, showToastIfEnabled, t, appendLog]);

  // Test Notification: fires from the Settings "btnTestNotif" button.
  const handleTestNotification = useCallback(() => {
    setToast({
      visible: true,
      type: 'info',
      title: t('notifPopupTestTitle'),
      description: t('notifPopupTestDesc'),
    });
    void scheduleLocalNotification({
      title: t('notifPopupTestTitle'),
      body: t('notifPopupTestDesc'),
      data: { prefKey: 'test', type: 'info' },
    });
    void triggerHapticFeedback('success');
  }, [t]);

  // Server History Sync: hydrate the Events screen from GET /api/logs on
  // startup and whenever the broker host or API token changes. Failures stay
  // silent so offline / broker-only mode keeps working (local ring buffer
  // unaffected). The token is passed in the Authorization header only —
  // never logged (Task 4).
  const [historyLoading, setHistoryLoading] = useState(false);
  const serverHost = brokerConfig.host;
  const apiToken = brokerConfig.apiToken ?? '';
  const refreshServerHistory = useCallback(async () => {
    if (!mountedRef.current) return;
    setHistoryLoading(true);
    try {
      const client = new ServerApiClient({
        baseUrl: buildServerBaseUrl(serverHost),
        authToken: apiToken,
      });
      const entries = await client.fetchLogs({ limit: SERVER_HISTORY_FETCH_LIMIT });
      if (mountedRef.current) {
        hydrateLogsFromServer(entries);
      }
    } catch (_) {
      // Server :5000 unreachable — keep the local-only experience.
    } finally {
      if (mountedRef.current) {
        setHistoryLoading(false);
      }
    }
  }, [serverHost, apiToken, hydrateLogsFromServer]);

  useEffect(() => {
    refreshServerHistory();
  }, [refreshServerHistory]);

  if (!isUnlocked) {
    return <SplashScreen onUnlock={handleUnlock} />;
  }

  return (
    <SafeAreaView
      edges={['top', 'left', 'right']}
      style={[styles.container, { backgroundColor: theme.appBackground }]}
    >
      <StatusBar style={isDarkMode ? 'light' : 'dark'} />

      {/* Global Header Bar: Robot Avatar, Greeting, Date, Language, Theme Mode */}
      <AppHeader onAvatarPress={handleLock} />

      {/* Main Tab Screen Content */}
      <View style={styles.screenWrapper}>
        {currentTab === 'home' && <DashboardScreen />}
        {currentTab === 'events' && (
          <ActivityLogScreen
            onRefreshHistory={refreshServerHistory}
            historyLoading={historyLoading}
          />
        )}
        {currentTab === 'rules' && <RulesScreen />}
        {currentTab === 'settings' && (
          <SettingsScreen onTestNotification={handleTestNotification} />
        )}
      </View>

      {/* Bottom Floating Dock Bar */}
      <FloatingDockBar currentTab={currentTab} onSelectTab={handleSelectTab} />

      {/* Top Floating Notification Toast */}
      <InAppNotificationToast
        visible={toast.visible}
        type={toast.type}
        title={toast.title}
        description={toast.description}
        onDismiss={() => setToast((prev) => ({ ...prev, visible: false }))}
        onPress={() => {
          setToast((prev) => ({ ...prev, visible: false }));
          if (toast.type === 'error') {
            setCurrentTab('events');
          }
        }}
      />
    </SafeAreaView>
  );
}

export default function AppRoot() {
  // Load Plus Jakarta Sans (matching prototype.html lines 11 & 85)
  const [fontsLoaded] = useFonts({
    PlusJakartaSans_400Regular,
    PlusJakartaSans_500Medium,
    PlusJakartaSans_600SemiBold,
    PlusJakartaSans_700Bold,
    PlusJakartaSans_800ExtraBold,
  });

  // Inject Google Font link and global font-family rule on Web
  useEffect(() => {
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      const fontLinkId = 'plus-jakarta-sans-google-font';
      if (!document.getElementById(fontLinkId)) {
        const link = document.createElement('link');
        link.id = fontLinkId;
        link.rel = 'stylesheet';
        link.href =
          'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap';
        document.head.appendChild(link);
      }

      const styleId = 'plus-jakarta-sans-global-style';
      if (!document.getElementById(styleId)) {
        const style = document.createElement('style');
        style.id = styleId;
        style.textContent = `
          * {
            font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif !important;
          }
        `;
        document.head.appendChild(style);
      }
    }
  }, []);

  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <I18nProvider>
          <MqttProvider autoConnect={true}>
            <DeviceProvider>
              <LogProvider>
                <MainApp />
              </LogProvider>
            </DeviceProvider>
          </MqttProvider>
        </I18nProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  screenWrapper: {
    flex: 1,
  },
});
