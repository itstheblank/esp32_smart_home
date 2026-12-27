import React, { useState, useEffect, useRef } from 'react';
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
import { AuthProvider, useAuth } from './context/AuthContext';
import { PreferencesProvider } from './context/PreferencesContext';
import { FeedbackProvider, useFeedback } from './context/FeedbackContext';
import { MqttProvider, useMqtt } from './context/MqttContext';
import { ServerApiProvider } from './context/ServerApiContext';
import { DeviceProvider } from './context/DeviceContext';
import { LogProvider } from './context/LogContext';

// Screens & Navigation
import {
  loadSavedTab,
  loadUnlockedState,
  readSavedTabSync,
  readUnlockedStateSync,
  saveTab,
  saveUnlockedState,
  migrateSecretsToSecureStorage,
  migrateLegacyBrokerConfig,
} from './services/appStorage';
import { SplashScreen, type SplashMode } from './screens/SplashScreen';
import { DashboardScreen } from './screens/DashboardScreen';
import { ActivityLogScreen } from './screens/ActivityLogScreen';
import { SettingsScreen } from './screens/SettingsScreen';
import { AppHeader } from './components/navigation/AppHeader';
import { FloatingDockBar, TabType } from './components/navigation/FloatingDockBar';
import { InAppNotificationToast } from './components/common/InAppNotificationToast';
import { AppErrorBoundary } from './components/common/AppErrorBoundary';

function MainApp() {
  const [isUnlocked, setIsUnlocked] = useState<boolean>(() => readUnlockedStateSync());
  const [currentTab, setCurrentTab] = useState<TabType>(() => readSavedTabSync());
  const unlockDirtyRef = useRef(false);
  const tabDirtyRef = useRef(false);

  // Phase 5G: the persisted `APP_IS_UNLOCKED` boolean no longer bypasses the
  // auth gate — every cold start re-passes the SplashScreen (PIN enrolment or
  // biometric/PIN verification) before the dashboard renders.
  const { authReady, hasPin } = useAuth();
  const [entryVerified, setEntryVerified] = useState(false);
  const persistedUnlockedRef = useRef(readUnlockedStateSync());
  const awaitingAuthBootstrap = !authReady && isUnlocked && persistedUnlockedRef.current;

  const { isDarkMode, theme } = useTheme();
  const { t } = useI18n();
  const { activeToast, dismissToast, triggerFeedback } = useFeedback();
  const mqtt = useMqtt();
  const hasAutoConnectedRef = useRef(false);

  // H-6: Never open the SSE stream or read SecureStore tokens before the user
  // passes SplashScreen verification. Connect only after entryVerified + isUnlocked,
  // and disconnect immediately when locked.
  useEffect(() => {
    const unlockedNow = authReady && isUnlocked && entryVerified;
    if (unlockedNow && !hasAutoConnectedRef.current) {
      hasAutoConnectedRef.current = true;
      mqtt?.connect?.();
    } else if (!unlockedNow && hasAutoConnectedRef.current) {
      hasAutoConnectedRef.current = false;
      mqtt?.disconnect?.();
    }
  }, [authReady, isUnlocked, entryVerified, mqtt]);

  // Async restore for Native and Web fallback (dirty-guarded against early user taps — M-08)
  useEffect(() => {
    let active = true;
    // Phase 5F (Task F1): one-time idempotent legacy secret migration on boot.
    void migrateSecretsToSecureStorage();
    // WSS→SSE cleanup (best-effort): strips the retired WSS broker fields and
    // deletes the retired `sm_mqtt_password` from SecureStore. Idempotent, so
    // running it on every boot is safe; a failure never blocks boot.
    migrateLegacyBrokerConfig().catch(() => {});
    loadUnlockedState().then((saved) => {
      if (active && !unlockDirtyRef.current && saved !== null) {
        setIsUnlocked(saved);
      }
    });
    loadSavedTab().then((savedTab) => {
      if (active && !tabDirtyRef.current && savedTab !== null) {
        setCurrentTab(savedTab);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const handleUnlock = () => {
    unlockDirtyRef.current = true;
    triggerFeedback('gateway_unlock');
    setIsUnlocked(true);
    void saveUnlockedState(true);
  };

  // Called by SplashScreen after PIN enrolment (first run) or biometric/PIN
  // verification (subsequent entries) succeeded.
  const handleEntryUnlocked = () => {
    setEntryVerified(true);
    if (!isUnlocked) {
      handleUnlock();
    }
  };

  const handleLock = () => {
    unlockDirtyRef.current = true;
    triggerFeedback('ui_selection');
    // H-6: Locking resets entry verification and tears down the SSE stream.
    hasAutoConnectedRef.current = false;
    mqtt?.disconnect?.();
    setEntryVerified(false);
    setIsUnlocked(false);
    void saveUnlockedState(false);
  };

  const handleSelectTab = (tab: TabType) => {
    tabDirtyRef.current = true;
    if (tab !== currentTab) {
      triggerFeedback('ui_selection');
    }
    setCurrentTab(tab);
    void saveTab(tab);
  };

  if (!isUnlocked || awaitingAuthBootstrap || !entryVerified) {
    const splashMode: SplashMode = !authReady ? 'enter' : hasPin ? 'verify' : 'enroll';
    return <SplashScreen mode={splashMode} disabled={!authReady} onUnlock={handleEntryUnlocked} />;
  }

  return (
    <SafeAreaView
      edges={['top', 'left', 'right']}
      style={[styles.container, { backgroundColor: theme.appBackground }]}
    >
      <StatusBar style={isDarkMode ? 'light' : 'dark'} />

      {/* Global Header Bar: Robot Avatar, Greeting, Date, Language, Theme Mode */}
      <AppHeader onAvatarPress={handleLock} />

      {/* Main Tab Screen Content (Per-screen ErrorBoundary isolates local render faults) */}
      <View style={styles.screenWrapper}>
        {currentTab === 'home' && (
          <AppErrorBoundary
            scopeLabel="Dashboard"
            title={t('errorBoundaryTitle')}
            description={t('errorBoundaryDesc')}
            retryLabel={t('errorBoundaryRetry')}
          >
            <DashboardScreen onOpenSettings={() => handleSelectTab('settings')} />
          </AppErrorBoundary>
        )}
        {currentTab === 'events' && (
          <AppErrorBoundary
            scopeLabel="ActivityLog"
            title={t('errorBoundaryTitle')}
            description={t('errorBoundaryDesc')}
            retryLabel={t('errorBoundaryRetry')}
          >
            <ActivityLogScreen />
          </AppErrorBoundary>
        )}
        {currentTab === 'settings' && (
          <AppErrorBoundary
            scopeLabel="Settings"
            title={t('errorBoundaryTitle')}
            description={t('errorBoundaryDesc')}
            retryLabel={t('errorBoundaryRetry')}
          >
            <SettingsScreen />
          </AppErrorBoundary>
        )}
      </View>

      {/* Bottom Floating Dock Bar */}
      <FloatingDockBar currentTab={currentTab} onSelectTab={handleSelectTab} />

      {/* Priority Queue Floating Notification Toast */}
      <InAppNotificationToast
        toastId={activeToast?.id}
        visible={Boolean(activeToast)}
        type={activeToast?.type}
        title={activeToast?.title}
        description={activeToast?.description}
        durationMs={activeToast?.durationMs}
        onDismiss={dismissToast}
        onPress={() => {
          const targetTab = activeToast?.actionTab;
          if (targetTab) {
            setCurrentTab(targetTab);
            void saveTab(targetTab);
          } else if (activeToast?.type === 'error') {
            setCurrentTab('events');
            void saveTab('events');
          }
        }}
      />
    </SafeAreaView>
  );
}

export default function AppRoot() {
  // Load Plus Jakarta Sans (matching prototype.html lines 11 & 85)
  useFonts({
    PlusJakartaSans_400Regular,
    PlusJakartaSans_500Medium,
    PlusJakartaSans_600SemiBold,
    PlusJakartaSans_700Bold,
    PlusJakartaSans_800ExtraBold,
  });

  // Inject Google Font link and global font-family rule on Web (skip in test DOMs)
  useEffect(() => {
    const isTestEnv = typeof process !== 'undefined' && process.env?.NODE_ENV === 'test';
    if (Platform.OS === 'web' && typeof document !== 'undefined' && !isTestEnv) {
      const fontLinkId = 'plus-jakarta-sans-google-font';
      if (!document.getElementById(fontLinkId)) {
        const link = document.createElement('link');
        link.id = fontLinkId;
        link.rel = 'stylesheet';
        link.referrerPolicy = 'no-referrer';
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
    <AppErrorBoundary scopeLabel="Root">
      <SafeAreaProvider>
        <ThemeProvider>
          <I18nProvider>
            <AuthProvider>
              <PreferencesProvider>
                <FeedbackProvider>
                  <LogProvider>
                    <ServerApiProvider>
                      <MqttProvider autoConnect={false}>
                        <DeviceProvider>
                          <MainApp />
                        </DeviceProvider>
                      </MqttProvider>
                    </ServerApiProvider>
                  </LogProvider>
                </FeedbackProvider>
              </PreferencesProvider>
            </AuthProvider>
          </I18nProvider>
        </ThemeProvider>
      </SafeAreaProvider>
    </AppErrorBoundary>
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
