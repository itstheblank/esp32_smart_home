import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TextInput,
  TouchableOpacity,
  Platform,
} from 'react-native';
import type { RfidCardView } from '@repo/contracts';
import { ApiTokenSchema } from '@repo/validators';
import { useMqtt } from '../context/MqttContext';
import { useServerApi } from '../context/ServerApiContext';
import { useTheme } from '../context/ThemeContext';
import { useI18n } from '../context/I18nContext';
import {
  usePreferences,
  type NotificationBooleanKey,
  type SensoryBooleanKey,
} from '../context/PreferencesContext';
import { useFeedback } from '../context/FeedbackContext';
import { useAuth } from '../context/AuthContext';
import { PinEnrollmentForm } from '../components/auth/PinEnrollmentForm';
import {
  DOOR_OPEN_THRESHOLD_OPTIONS,
  loadGuideDismissed,
  readGuideDismissedSync,
  saveGuideDismissed,
  type DoorOpenThresholdSec,
  type SoundVolumeLevel,
} from '../services/appStorage';
import {
  DEFAULT_SERVER_PORT,
  LEGACY_HTTP_SERVER_PORT,
  ServerApiClient,
  ServerApiError,
  buildServerBaseUrl,
  formatServerEndpointDisplay,
  parseQuickSetupPayload,
  parseServerUrlInput,
  type ServerApiScheme,
} from '../services/serverApiClient';
import { TOAST_PRIORITY } from '../services/toastQueue';
import { AppIcons } from '../components/common/AppIcons';
import { LiveStatusDot } from '../components/common/LiveStatusDot';
import { SettingToggleRow, SegmentedPillGroup } from '../components/settings/SettingsControls';
import { TroubleshootCard } from '../components/settings/TroubleshootCard';
import { radius, spacing } from '@repo/design-tokens';

type ConnectionPreset = 'secure' | 'lab';
type ConnectionTestFeedback = {
  tone: 'success' | 'warning' | 'error';
  message: string;
} | null;

export const SettingsScreen: React.FC = () => {
  const {
    brokerConfig,
    isConnected,
    status: brokerStatus,
    isNetworkOffline,
    connect,
    disconnect,
  } = useMqtt();
  const { theme, isDarkMode } = useTheme();
  const { t } = useI18n();
  const {
    notifCfg,
    sensoryCfg,
    toggleNotif,
    setDoorOpenThresholdSec,
    toggleSensoryFlag,
    setSoundVolume,
  } = usePreferences();
  const { triggerFeedback, showToast } = useFeedback();
  const { hasPin, biometricAvailable, biometricEnabled, setBiometricEnabled } = useAuth();
  const [pinFormMode, setPinFormMode] = useState<'enroll' | 'change' | null>(null);
  const {
    client: serverApiClient,
    config: serverApiConfig,
    updateServerApiConfig,
    saveApiToken,
    serverAuthRequired,
    reportAuthRequired,
  } = useServerApi();

  // Server form state — displays full host:port so users always see the real target port
  const [serverUrl, setServerUrl] = useState(() =>
    formatServerEndpointDisplay(serverApiConfig, brokerConfig.host)
  );
  const [apiToken, setApiToken] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [testingConnection, setTestingConnection] = useState(false);
  const [testFeedback, setTestFeedback] = useState<ConnectionTestFeedback>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showQuickSetup, setShowQuickSetup] = useState(false);
  const [quickSetupInput, setQuickSetupInput] = useState('');
  const hasStoredApiToken = Boolean(serverApiConfig.authTokenRef);
  const [showGuide, setShowGuide] = useState<boolean>(() => !readGuideDismissedSync());

  // Live RFID whitelist state (replaces hardcoded fake sample cards)
  const [rfidCards, setRfidCards] = useState<RfidCardView[]>([]);
  const [rfidStatus, setRfidStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const serverApiClientRef = useRef(serverApiClient);
  serverApiClientRef.current = serverApiClient;
  const reportAuthRequiredRef = useRef(reportAuthRequired);
  reportAuthRequiredRef.current = reportAuthRequired;

  useEffect(() => {
    setServerUrl(
      formatServerEndpointDisplay(
        {
          scheme: serverApiConfig.scheme,
          serverPort: serverApiConfig.serverPort,
          serverHost: serverApiConfig.serverHost,
        },
        brokerConfig.host
      )
    );
  }, [
    serverApiConfig.scheme,
    serverApiConfig.serverPort,
    serverApiConfig.serverHost,
    brokerConfig.host,
  ]);

  useEffect(() => {
    let active = true;
    loadGuideDismissed().then((dismissed) => {
      if (active && dismissed !== null) {
        setShowGuide(!dismissed);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const refreshRfidCards = useCallback(() => {
    const client = serverApiClientRef.current;
    if (!isConnected || typeof client?.listRfidCards !== 'function') {
      setRfidCards((prev) => (prev.length === 0 ? prev : []));
      setRfidStatus((prev) => (prev === 'idle' ? prev : 'idle'));
      return;
    }
    setRfidStatus('loading');
    void client
      .listRfidCards()
      .then((cards) => {
        setRfidCards(Array.isArray(cards) ? cards : []);
        setRfidStatus('ready');
      })
      .catch((err: unknown) => {
        if (err instanceof ServerApiError && err.status === 401) {
          reportAuthRequiredRef.current();
        }
        setRfidStatus('error');
      });
  }, [isConnected]);

  const rfidConfigKey = `${serverApiConfig.scheme}|${serverApiConfig.serverPort}|${serverApiConfig.serverHost ?? ''}|${serverApiConfig.authTokenRef ?? ''}`;
  useEffect(() => {
    void rfidConfigKey;
    refreshRfidCards();
  }, [refreshRfidCards, rfidConfigKey]);

  const handleToggleNotif = (key: NotificationBooleanKey) => {
    triggerFeedback('ui_selection');
    toggleNotif(key);
  };

  const handleSelectDoorThreshold = (sec: DoorOpenThresholdSec) => {
    triggerFeedback('ui_selection');
    setDoorOpenThresholdSec(sec);
  };

  const handleToggleSensory = (key: SensoryBooleanKey) => {
    const turningOn = !sensoryCfg[key];
    toggleSensoryFlag(key);
    if (turningOn) {
      triggerFeedback(key === 'soundEnabled' ? 'test_preview' : 'ui_selection', { [key]: true });
    }
  };

  const handleSelectVolume = (volume: SoundVolumeLevel) => {
    setSoundVolume(volume);
    triggerFeedback('test_preview', { soundVolume: volume });
  };

  const handleTestNotification = () => {
    triggerFeedback('test_preview');
    showToast(
      {
        type: 'success',
        priority: TOAST_PRIORITY.ACTION,
        title: t('notifPopupTestTitle'),
        description: t('notifPopupTestDesc'),
        dedupeKey: 'test-notif',
        durationMs: 3600,
      },
      'always'
    );
  };

  const handleToggleGuide = (visible: boolean) => {
    triggerFeedback('ui_selection');
    setShowGuide(visible);
    void saveGuideDismissed(!visible);
  };

  const handleApplyQuickSetup = () => {
    triggerFeedback('ui_selection');
    const parsed = parseQuickSetupPayload(quickSetupInput);
    if (!parsed.valid) {
      const reason = 'reason' in parsed ? parsed.reason : 'format';
      setFormError(
        reason === 'invalid_token'
          ? t('cfgInvalidTokenError')
          : reason === 'invalid_url'
            ? t('cfgInvalidHostError')
            : t('cfgQuickSetupInvalid')
      );
      return;
    }

    setFormError(null);
    setTestFeedback(null);
    const endpoint = `${parsed.host}:${parsed.port}`;
    setServerUrl(endpoint);
    if (parsed.token) {
      setApiToken(parsed.token);
    }
    setQuickSetupInput('');
    setShowQuickSetup(false);
    void updateServerApiConfig({
      scheme: parsed.scheme,
      serverPort: parsed.port,
      serverHost: parsed.host,
    });
    showToast(
      {
        type: 'success',
        priority: TOAST_PRIORITY.ACTION,
        title: t('cfgQuickSetupAppliedTitle'),
        description: t('cfgQuickSetupAppliedDesc', { endpoint }),
        dedupeKey: 'quick-setup-applied',
        durationMs: 3200,
      },
      'always'
    );
  };

  const handleSelectPreset = (preset: ConnectionPreset) => {
    triggerFeedback('ui_selection');
    const scheme: ServerApiScheme = preset === 'secure' ? 'https' : 'http';
    const port = preset === 'secure' ? DEFAULT_SERVER_PORT : LEGACY_HTTP_SERVER_PORT;
    const parsed = parseServerUrlInput(serverUrl);
    const host = parsed.host || serverApiConfig.serverHost || brokerConfig.host;
    setFormError(null);
    setTestFeedback(null);
    void updateServerApiConfig({
      scheme,
      serverPort: port,
      ...(host ? { serverHost: host } : {}),
    });
  };

  const handleTestConnection = () => {
    if (testingConnection) return;
    triggerFeedback('ui_selection');
    const parsed = parseServerUrlInput(serverUrl);
    if (parsed.invalid || !parsed.host) {
      setFormError(t('cfgInvalidHostError'));
      return;
    }
    const trimmedToken = apiToken.trim();
    if (trimmedToken && !ApiTokenSchema.safeParse(trimmedToken).success) {
      setFormError(t('cfgInvalidTokenError'));
      return;
    }

    setFormError(null);
    setTestingConnection(true);
    setTestFeedback(null);

    const effectiveScheme = parsed.scheme ?? serverApiConfig.scheme;
    const effectivePort = parsed.port ?? serverApiConfig.serverPort;
    const probeBaseUrl = buildServerBaseUrl(parsed.host, effectivePort, effectiveScheme);

    void (async () => {
      try {
        const probeClient = new ServerApiClient({
          baseUrl: probeBaseUrl,
          timeoutMs: 5000,
          authTokenProvider: trimmedToken
            ? () => trimmedToken
            : () =>
                typeof serverApiClient?.getToken === 'function'
                  ? serverApiClient.getToken()
                  : null,
        });
        await probeClient.checkHealth();
        try {
          await probeClient.fetchLogs({ limit: 1 });
          setTestFeedback({ tone: 'success', message: t('cfgTestOk') });
        } catch (authErr) {
          if (authErr instanceof ServerApiError && authErr.status === 401) {
            setTestFeedback({ tone: 'warning', message: t('cfgTestAuthFail') });
          } else {
            setTestFeedback({ tone: 'success', message: t('cfgTestOk') });
          }
        }
      } catch {
        setTestFeedback({ tone: 'error', message: t('cfgTestUnreachable') });
      } finally {
        setTestingConnection(false);
      }
    })();
  };

  const handleSaveAndConnect = () => {
    triggerFeedback('ui_primary_action');
    void (async () => {
      // M-1: validate host/URL strictly before mutating stored settings.
      const parsed = parseServerUrlInput(serverUrl);
      if (parsed.invalid || !parsed.host) {
        setFormError(t('cfgInvalidHostError'));
        return;
      }

      // M-4: validate non-empty API token against ApiTokenSchema (>=16 printable chars).
      const trimmedToken = apiToken.trim();
      if (trimmedToken && !ApiTokenSchema.safeParse(trimmedToken).success) {
        setFormError(t('cfgInvalidTokenError'));
        return;
      }
      setFormError(null);
      setTestFeedback(null);

      // Persist endpoint BEFORE connecting so loadServerApiConfig() sees the new target.
      await updateServerApiConfig({
        serverHost: parsed.host,
        ...(parsed.port !== undefined ? { serverPort: parsed.port } : {}),
        ...(parsed.scheme ? { scheme: parsed.scheme } : {}),
      });

      // M-2: save the new API token BEFORE calling connect() so the very first
      // SSE stream handshake already carries the new Bearer token (no 401 trap).
      if (trimmedToken) {
        try {
          await saveApiToken(trimmedToken);
          showToast(
            {
              type: 'success',
              priority: TOAST_PRIORITY.ACTION,
              title: t('cfgApiTokenSavedToastTitle'),
              description: t('cfgApiTokenSavedToastDesc'),
              dedupeKey: 'api-token-saved',
              durationMs: 2600,
            },
            'always'
          );
          setApiToken('');
        } catch {
          showToast(
            {
              type: 'error',
              priority: TOAST_PRIORITY.WARNING,
              title: t('cfgApiTokenSaveFailedTitle'),
              description: t('cfgApiTokenSaveFailedDesc'),
              dedupeKey: 'api-token-save-failed',
              durationMs: 4200,
            },
            'always'
          );
          // Do NOT clear apiToken or fire a doomed connect when SecureStore failed.
          return;
        }
      }

      connect({ host: parsed.host });
    })();
  };

  const handleDisconnect = () => {
    triggerFeedback('ui_selection');
    disconnect();
  };

  const cardSurfaceStyle = {
    backgroundColor: theme.surfaceCard,
    borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
  };

  const inputStyle = [
    styles.textInput,
    {
      backgroundColor: isDarkMode ? 'rgba(0,0,0,0.3)' : '#F9FAFB',
      color: theme.textPrimary,
      borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.1)' : '#E5E7EB',
    },
  ];

  const doorThresholdOptions = DOOR_OPEN_THRESHOLD_OPTIONS.map((sec) => ({
    key: sec,
    label: `${sec}s`,
  }));

  const volumeOptions: readonly { key: SoundVolumeLevel; label: string }[] = [
    { key: 'subtle', label: t('volSubtle') },
    { key: 'normal', label: t('volNormal') },
    { key: 'loud', label: t('volLoud') },
  ];

  const activePreset: ConnectionPreset = serverApiConfig.scheme === 'https' ? 'secure' : 'lab';
  const isInsecureHttp = serverApiConfig.scheme === 'http';

  return (
    <View style={[styles.container, { backgroundColor: theme.appBackground }]}>
      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* Header */}
        <View style={styles.header}>
          <Text style={[styles.title, { color: theme.textPrimary }]}>{t('settingsTitle')}</Text>
          <Text style={[styles.subtitle, { color: theme.textSecondary }]}>
            {t('settingsSubtitle')}
          </Text>
        </View>

        {/* H-2: Explicit Web Demo storage banner */}
        {Platform.OS === 'web' ? (
          <View
            style={[
              styles.warningBanner,
              {
                backgroundColor: isDarkMode
                  ? 'rgba(245, 158, 11, 0.14)'
                  : 'rgba(245, 158, 11, 0.08)',
                borderColor: 'rgba(245, 158, 11, 0.35)',
              },
            ]}
          >
            <Text style={[styles.warningBannerText, { color: isDarkMode ? '#FBBF24' : '#B45309' }]}>
              {t('webDemoStorageWarning')}
            </Text>
          </View>
        ) : null}

        {/* Section 1: Smart Home Server Connection (Beginner-First) */}
        <View style={[styles.sectionCard, cardSurfaceStyle]}>
          <View style={styles.cardHeader}>
            <View style={styles.cardHeaderTitleRow}>
              <AppIcons.Settings size={20} color={theme.textPrimary} />
              <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
                {t('cfgHeader')}
              </Text>
            </View>
            <View style={styles.statusBadgeRow}>
              <View
                style={[
                  styles.statusPill,
                  {
                    backgroundColor: isDarkMode
                      ? 'rgba(255, 255, 255, 0.06)'
                      : 'rgba(0, 0, 0, 0.04)',
                  },
                ]}
              >
                <LiveStatusDot
                  status={
                    isConnected ? 'online' : brokerStatus === 'CONNECTING' ? 'warning' : 'offline'
                  }
                  size={8}
                />
                <Text
                  style={[
                    styles.statusPillText,
                    {
                      color: isConnected
                        ? '#6ae6bd'
                        : brokerStatus === 'CONNECTING'
                          ? '#F59E0B'
                          : '#f58f8f',
                    },
                  ]}
                >
                  {isNetworkOffline
                    ? t('statusPausedOffline')
                    : brokerStatus === 'CONNECTING'
                      ? t('statusConnecting')
                      : isConnected
                        ? t('statusOnline')
                        : t('statusOffline')}
                </Text>
              </View>

              <View
                style={[
                  styles.statusPill,
                  {
                    backgroundColor: isInsecureHttp
                      ? 'rgba(245, 158, 11, 0.16)'
                      : 'rgba(16, 185, 129, 0.14)',
                  },
                ]}
              >
                <Text
                  style={[
                    styles.statusPillText,
                    { color: isInsecureHttp ? '#F59E0B' : '#10B981' },
                  ]}
                >
                  {isInsecureHttp ? t('transportInsecureBadge') : t('transportSecureBadge')}
                </Text>
              </View>
            </View>
          </View>

          {serverAuthRequired && (
            <View
              style={[
                styles.authRequiredBanner,
                {
                  backgroundColor: isDarkMode
                    ? 'rgba(239, 68, 68, 0.14)'
                    : 'rgba(239, 68, 68, 0.08)',
                  borderColor: 'rgba(239, 68, 68, 0.35)',
                },
              ]}
            >
              <Text style={[styles.authRequiredTitle, { color: '#EF4444' }]}>
                {t('cfgAuthRequiredTitle')}
              </Text>
              <Text style={[styles.authRequiredDesc, { color: theme.textSecondary }]}>
                {t('cfgAuthRequiredDesc')}
              </Text>
            </View>
          )}

          {/* M-1: Clear warning whenever cleartext HTTP is active */}
          {isInsecureHttp && (
            <View
              style={[
                styles.warningBanner,
                {
                  backgroundColor: isDarkMode
                    ? 'rgba(245, 158, 11, 0.14)'
                    : 'rgba(245, 158, 11, 0.08)',
                  borderColor: 'rgba(245, 158, 11, 0.35)',
                  marginBottom: spacing.sm,
                },
              ]}
              testID="httpWarningBanner"
            >
              <Text
                style={[styles.warningBannerText, { color: isDarkMode ? '#FBBF24' : '#B45309' }]}
              >
                {t('cfgHttpWarningBanner')}
              </Text>
            </View>
          )}

          {/* Quick Connection Mode Presets */}
          <SegmentedPillGroup
            title={t('cfgPresetLabel')}
            options={[
              { key: 'secure' as ConnectionPreset, label: t('cfgPresetSecure') },
              { key: 'lab' as ConnectionPreset, label: t('cfgPresetLab') },
            ]}
            selected={activePreset}
            onSelect={handleSelectPreset}
          />

          {/* 1-Paste Demo Quick Setup */}
          <View style={styles.quickSetupBlock}>
            <TouchableOpacity
              style={styles.quickSetupToggleRow}
              onPress={() => {
                triggerFeedback('ui_selection');
                setShowQuickSetup((prev) => !prev);
              }}
              activeOpacity={0.75}
              testID="quickSetupToggle"
            >
              <Text style={styles.quickSetupToggleText}>
                {showQuickSetup ? '▼ ' : '▶ '}
                {t('cfgQuickSetupToggle')}
              </Text>
            </TouchableOpacity>
            {showQuickSetup ? (
              <View style={styles.quickSetupBody}>
                <Text style={[styles.inputHint, { color: theme.textMuted, marginTop: 0 }]}>
                  {t('cfgQuickSetupHint')}
                </Text>
                <View style={styles.quickSetupInputRow}>
                  <TextInput
                    style={[...inputStyle, { flex: 1 }]}
                    value={quickSetupInput}
                    onChangeText={(val) => {
                      setQuickSetupInput(val);
                      if (formError) setFormError(null);
                    }}
                    secureTextEntry
                    placeholder={t('cfgQuickSetupPlaceholder')}
                    placeholderTextColor={theme.textMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    testID="quickSetupInput"
                  />
                  <TouchableOpacity
                    style={[
                      styles.secondaryBtn,
                      {
                        paddingHorizontal: 14,
                        backgroundColor: 'rgba(37, 99, 235, 0.14)',
                        borderColor: 'rgba(37, 99, 235, 0.35)',
                      },
                    ]}
                    onPress={handleApplyQuickSetup}
                    activeOpacity={0.8}
                    testID="btnApplyQuickSetup"
                  >
                    <Text style={[styles.secondaryBtnText, { color: '#2563EB' }]}>
                      {t('cfgQuickSetupApplyBtn')}
                    </Text>
                  </TouchableOpacity>
                </View>
              </View>
            ) : null}
          </View>

          <View style={styles.formGroup}>
            <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
              {t('cfgHostLabel')}
            </Text>
            <TextInput
              style={inputStyle}
              value={serverUrl}
              onChangeText={(val) => {
                setServerUrl(val);
                if (formError) setFormError(null);
              }}
              placeholder="e.g. 192.168.1.15:8443"
              placeholderTextColor={theme.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Text style={[styles.inputHint, { color: theme.textMuted }]}>{t('cfgServerHint')}</Text>
          </View>

          <View style={styles.formGroup}>
            <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
              {t('cfgApiTokenLabel')}
            </Text>
            <TextInput
              style={inputStyle}
              value={apiToken}
              onChangeText={(val) => {
                setApiToken(val);
                if (formError) setFormError(null);
              }}
              secureTextEntry
              placeholder={hasStoredApiToken ? t('cfgApiTokenSavedPlaceholder') : ''}
              placeholderTextColor={theme.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Text style={[styles.inputHint, { color: theme.textMuted }]}>{t('cfgTokenHint')}</Text>
          </View>

          {formError ? (
            <Text style={styles.inlineErrorText} testID="settingsFormError">
              {formError}
            </Text>
          ) : null}

          {testFeedback ? (
            <View
              style={[
                styles.testFeedbackBox,
                {
                  borderColor:
                    testFeedback.tone === 'success'
                      ? 'rgba(16, 185, 129, 0.4)'
                      : testFeedback.tone === 'warning'
                        ? 'rgba(245, 158, 11, 0.4)'
                        : 'rgba(239, 68, 68, 0.4)',
                  backgroundColor:
                    testFeedback.tone === 'success'
                      ? 'rgba(16, 185, 129, 0.1)'
                      : testFeedback.tone === 'warning'
                        ? 'rgba(245, 158, 11, 0.1)'
                        : 'rgba(239, 68, 68, 0.1)',
                },
              ]}
              testID="connectionTestFeedback"
            >
              <Text
                style={[
                  styles.testFeedbackText,
                  {
                    color:
                      testFeedback.tone === 'success'
                        ? '#10B981'
                        : testFeedback.tone === 'warning'
                          ? '#D97706'
                          : '#EF4444',
                  },
                ]}
              >
                {testFeedback.message}
              </Text>
              {testFeedback.tone === 'error' && !isInsecureHttp ? (
                <Text style={[styles.inputHint, { color: theme.textSecondary, marginTop: 4 }]}>
                  {t('cfgTlsHelpHint')}
                </Text>
              ) : null}
            </View>
          ) : null}

          <View style={styles.actionBtnRow}>
            <TouchableOpacity
              style={[
                styles.primaryBtn,
                {
                  flex: 2,
                  backgroundColor: isDarkMode ? '#FFFFFF' : '#111216',
                  borderColor: isDarkMode ? '#FFFFFF' : '#111216',
                },
              ]}
              onPress={handleSaveAndConnect}
              activeOpacity={0.8}
            >
              <AppIcons.Refresh size={16} color={isDarkMode ? '#111216' : '#FFFFFF'} />
              <Text style={[styles.primaryBtnText, { color: isDarkMode ? '#111216' : '#FFFFFF' }]}>
                {t('btnSaveConnect')}
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[
                styles.secondaryBtn,
                {
                  flex: 1,
                  backgroundColor: isDarkMode
                    ? 'rgba(255, 255, 255, 0.08)'
                    : 'rgba(0, 0, 0, 0.05)',
                  borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.12)',
                },
              ]}
              onPress={handleTestConnection}
              disabled={testingConnection}
              activeOpacity={0.8}
              testID="btnTestConnection"
            >
              <Text
                style={[styles.secondaryBtnText, { color: isDarkMode ? '#FFFFFF' : '#111216' }]}
              >
                {testingConnection ? t('cfgTestingBtn') : t('cfgTestBtn')}
              </Text>
            </TouchableOpacity>

            {isConnected && (
              <TouchableOpacity
                style={[
                  styles.secondaryBtn,
                  {
                    flex: 1,
                    backgroundColor: isDarkMode
                      ? 'rgba(255, 255, 255, 0.08)'
                      : 'rgba(0, 0, 0, 0.05)',
                    borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.12)',
                  },
                ]}
                onPress={handleDisconnect}
                activeOpacity={0.8}
              >
                <Text
                  style={[styles.secondaryBtnText, { color: isDarkMode ? '#FFFFFF' : '#111216' }]}
                >
                  {t('btnDisconnect')}
                </Text>
              </TouchableOpacity>
            )}
          </View>
        </View>

        {/* Section 2: App Security — PIN + biometric unlock */}
        <View style={[styles.sectionCard, cardSurfaceStyle]}>
          <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
            {t('securityHeader')}
          </Text>
          <Text
            style={[styles.sectionSub, { color: theme.textSecondary, marginBottom: spacing.sm }]}
          >
            {hasPin ? t('securityPinSetLabel') : t('securityPinMissingLabel')}
          </Text>

          {pinFormMode !== null ? (
            <PinEnrollmentForm
              mode={pinFormMode}
              onDone={(enrolled) => {
                const completedMode = pinFormMode;
                setPinFormMode(null);
                if (enrolled) {
                  triggerFeedback('gateway_unlock');
                  showToast({
                    type: 'success',
                    title: t(
                      completedMode === 'change' ? 'securityChangePinBtn' : 'authSetPinTitle'
                    ),
                    description: t(
                      completedMode === 'change' ? 'securityPinChangedLabel' : 'securityPinSetLabel'
                    ),
                    priority: TOAST_PRIORITY.ACTION,
                  });
                }
              }}
            />
          ) : (
            <TouchableOpacity
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
                  borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.12)',
                },
              ]}
              onPress={() => setPinFormMode(hasPin ? 'change' : 'enroll')}
              activeOpacity={0.8}
            >
              <Text
                style={[styles.secondaryBtnText, { color: isDarkMode ? '#FFFFFF' : '#111216' }]}
              >
                {hasPin ? t('securityChangePinBtn') : t('authSetPinTitle')}
              </Text>
            </TouchableOpacity>
          )}

          {biometricAvailable ? (
            <SettingToggleRow
              title={t('authBiometricTitle')}
              subtitle={t('authBiometricSub')}
              value={biometricEnabled}
              onToggle={() => {
                triggerFeedback('ui_selection');
                setBiometricEnabled(!biometricEnabled);
              }}
            />
          ) : null}
        </View>

        {/* Section 3: Setup Guide */}
        {showGuide ? (
          <View
            style={[
              styles.guideCard,
              {
                backgroundColor: isDarkMode ? 'rgba(37, 99, 235, 0.12)' : 'rgba(37, 99, 235, 0.08)',
                borderColor: 'rgba(37, 99, 235, 0.25)',
              },
            ]}
          >
            <Text style={styles.guideTitle}>{t('guideTitle')}</Text>
            <Text style={[styles.guideBody, { color: theme.textPrimary }]}>{t('guideBody')}</Text>
            <TouchableOpacity style={styles.guideGotItBtn} onPress={() => handleToggleGuide(false)}>
              <Text style={styles.guideGotItText}>{t('btnGuideGotItText')}</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <TouchableOpacity style={styles.restoreGuideBtn} onPress={() => handleToggleGuide(true)}>
            <Text style={styles.restoreGuideText}>{t('btnRestoreGuide')}</Text>
          </TouchableOpacity>
        )}

        {/* Section 4: Notification Strategy */}
        <View style={[styles.sectionCard, cardSurfaceStyle]}>
          <Text
            style={[styles.sectionTitle, { color: theme.textPrimary, marginBottom: spacing.md }]}
          >
            {t('notifHeader')}
          </Text>

          <Text style={[styles.groupSubtitle, { color: theme.textSecondary }]}>
            {t('notifSubGroupControls')}
          </Text>
          <SettingToggleRow
            title={t('notifDoorToggleTitle')}
            subtitle={t('notifDoorToggleSub')}
            value={notifCfg.doorToggle}
            onToggle={() => handleToggleNotif('doorToggle')}
          />
          <SettingToggleRow
            title={t('notifLightToggleTitle')}
            subtitle={t('notifLightToggleSub')}
            value={notifCfg.lightToggle}
            onToggle={() => handleToggleNotif('lightToggle')}
          />
          <SettingToggleRow
            title={t('notifSecurityAckTitle')}
            subtitle={t('notifSecurityAckSub')}
            value={notifCfg.securityAck}
            onToggle={() => handleToggleNotif('securityAck')}
            activeColor="#10B981"
          />
          <SettingToggleRow
            title={t('notifBrokerStatusTitle')}
            subtitle={t('notifBrokerStatusSub')}
            value={notifCfg.brokerStatus}
            onToggle={() => handleToggleNotif('brokerStatus')}
          />

          <Text
            style={[styles.groupSubtitle, { color: theme.textSecondary, marginTop: spacing.md }]}
          >
            {t('notifSubGroupSecurity')}
          </Text>
          <SettingToggleRow
            title={t('notifDeniedTitle')}
            subtitle={t('notifDeniedSub')}
            value={notifCfg.deniedAlert}
            onToggle={() => handleToggleNotif('deniedAlert')}
            activeColor="#EF4444"
          />
          <SettingToggleRow
            title={t('notifDoorOpenTitle')}
            subtitle={t('notifDoorOpenSub')}
            value={notifCfg.doorOpen}
            onToggle={() => handleToggleNotif('doorOpen')}
            activeColor="#F59E0B"
          />
          <SegmentedPillGroup
            title={t('doorOpenThresholdLabel')}
            options={doorThresholdOptions}
            selected={notifCfg.doorOpenThresholdSec}
            onSelect={handleSelectDoorThreshold}
            dimmed={!notifCfg.doorOpen}
          />
          <SettingToggleRow
            title={t('notifLwtTitle')}
            subtitle={t('notifLwtSub')}
            value={notifCfg.lwtAlert}
            onToggle={() => handleToggleNotif('lwtAlert')}
            activeColor="#EF4444"
          />
          <SettingToggleRow
            title={t('notifMotionTitle')}
            subtitle={t('notifMotionSub')}
            value={notifCfg.motionAlert}
            onToggle={() => handleToggleNotif('motionAlert')}
            activeColor="#F97316"
          />

          <TouchableOpacity
            style={[
              styles.testNotifBtn,
              {
                backgroundColor: isDarkMode ? 'rgba(37, 99, 235, 0.16)' : 'rgba(37, 99, 235, 0.08)',
                borderColor: 'rgba(37, 99, 235, 0.3)',
              },
            ]}
            onPress={handleTestNotification}
            activeOpacity={0.78}
          >
            <Text style={styles.testNotifBtnText}>{t('btnTestNotif')}</Text>
          </TouchableOpacity>
        </View>

        {/* Section 5: Sound Effects & Tactile Haptics (Sensory UX) */}
        <View style={[styles.sectionCard, cardSurfaceStyle]}>
          <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
            {t('sensoryHeader')}
          </Text>
          <Text
            style={[styles.sectionSub, { color: theme.textSecondary, marginBottom: spacing.sm }]}
          >
            {t('sensorySub')}
          </Text>

          <SettingToggleRow
            title={t('sensoryHapticsTitle')}
            subtitle={t('sensoryHapticsSub')}
            value={sensoryCfg.hapticsEnabled}
            onToggle={() => handleToggleSensory('hapticsEnabled')}
            activeColor="#10B981"
          />
          <SettingToggleRow
            title={t('sensorySoundTitle')}
            subtitle={t('sensorySoundSub')}
            value={sensoryCfg.soundEnabled}
            onToggle={() => handleToggleSensory('soundEnabled')}
          />
          <SettingToggleRow
            title={t('sensoryUiClicksTitle')}
            subtitle={t('sensoryUiClicksSub')}
            value={sensoryCfg.uiClickSounds}
            onToggle={() => handleToggleSensory('uiClickSounds')}
            disabled={!sensoryCfg.soundEnabled}
          />
          <SegmentedPillGroup
            title={t('sensoryVolumeTitle')}
            subtitle={t('sensoryVolumeSub')}
            options={volumeOptions}
            selected={sensoryCfg.soundVolume}
            onSelect={handleSelectVolume}
            dimmed={!sensoryCfg.soundEnabled}
          />
        </View>

        {/* Section 6: Live Authorized RFID Whitelist (/api/rfid) */}
        <View style={[styles.sectionCard, cardSurfaceStyle]} testID="rfidWhitelistSection">
          <View style={styles.whitelistHeaderRow}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
                {t('whitelistHeader')}
              </Text>
              <Text style={[styles.sectionSub, { color: theme.textSecondary }]}>
                {t('whitelistDesc')}
              </Text>
            </View>
            {isConnected ? (
              <TouchableOpacity
                style={styles.refreshChip}
                onPress={refreshRfidCards}
                activeOpacity={0.75}
              >
                <Text style={styles.refreshChipText}>{t('whitelistRefreshBtn')}</Text>
              </TouchableOpacity>
            ) : null}
          </View>

          {!isConnected ? (
            <Text style={[styles.whitelistPlaceholder, { color: theme.textSecondary }]}>
              {t('whitelistOffline')}
            </Text>
          ) : rfidStatus === 'loading' ? (
            <Text style={[styles.whitelistPlaceholder, { color: theme.textSecondary }]}>
              {t('whitelistLoading')}
            </Text>
          ) : rfidStatus === 'error' ? (
            <Text style={[styles.whitelistPlaceholder, { color: '#EF4444' }]}>
              {t('whitelistError')}
            </Text>
          ) : rfidCards.length === 0 ? (
            <Text style={[styles.whitelistPlaceholder, { color: theme.textSecondary }]}>
              {t('whitelistEmpty')}
            </Text>
          ) : (
            rfidCards.map((card) => (
              <View key={card.uid} style={styles.whitelistItem}>
                <AppIcons.RfidCard size={20} color={card.isActive ? '#10B981' : '#94A3B8'} />
                <View style={styles.whitelistInfo}>
                  <Text style={[styles.whitelistLabel, { color: theme.textPrimary }]}>
                    {card.cardName}
                    {card.ownerName ? ` · ${card.ownerName}` : ''}
                  </Text>
                  <Text style={styles.whitelistUid}>
                    {card.uid} · {card.isActive ? t('whitelistActive') : t('whitelistInactive')}
                  </Text>
                </View>
              </View>
            ))
          )}

          <Text style={[styles.inputHint, { color: theme.textMuted, marginTop: spacing.xs }]}>
            {t('whitelistSyncNote')}
          </Text>
        </View>

        {/* Section 7: Progressive Disclosure — Advanced & Technical Diagnostics */}
        <TouchableOpacity
          style={[styles.advancedToggle, cardSurfaceStyle]}
          onPress={() => {
            triggerFeedback('ui_selection');
            setShowAdvanced((prev) => !prev);
          }}
          activeOpacity={0.8}
          testID="advancedDiagnosticsToggle"
        >
          <Text style={[styles.advancedToggleText, { color: theme.textPrimary }]}>
            {t('cfgAdvancedToggle')}
          </Text>
          <Text style={[styles.advancedChevron, { color: theme.textSecondary }]}>
            {showAdvanced ? '▲' : '▼'}
          </Text>
        </TouchableOpacity>

        {showAdvanced ? (
          <View style={styles.advancedContent}>
            <View style={[styles.sectionCard, cardSurfaceStyle]}>
              <SegmentedPillGroup
                title={t('cfgServerSchemeLabel')}
                options={[
                  { key: 'https' as ServerApiScheme, label: t('cfgServerSchemeHttps') },
                  { key: 'http' as ServerApiScheme, label: t('cfgServerSchemeHttp') },
                ]}
                selected={serverApiConfig.scheme}
                onSelect={(scheme) => {
                  triggerFeedback('ui_selection');
                  void updateServerApiConfig({ scheme });
                }}
              />
            </View>
            <TroubleshootCard />
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: 110,
    gap: spacing.md,
  },
  header: {
    marginBottom: spacing.xs,
  },
  title: {
    fontSize: 22,
    fontWeight: '800',
    letterSpacing: -0.3,
  },
  subtitle: {
    fontSize: 12,
    fontWeight: '500',
    marginTop: 2,
  },
  sectionCard: {
    borderRadius: radius.xl,
    padding: spacing.md,
    borderWidth: 1,
  },
  cardHeader: {
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 8,
    marginBottom: spacing.md,
  },
  cardHeaderTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  statusBadgeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  sectionSub: {
    fontSize: 11,
    marginTop: 2,
  },
  statusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: radius.full,
    gap: 4,
  },
  statusPillText: {
    fontSize: 10,
    fontWeight: '800',
  },
  warningBanner: {
    borderRadius: radius.md,
    borderWidth: 1,
    padding: spacing.sm + 2,
  },
  warningBannerText: {
    fontSize: 11.5,
    lineHeight: 16,
    fontWeight: '600',
  },
  authRequiredBanner: {
    borderRadius: radius.md,
    borderWidth: 1,
    padding: spacing.sm + 2,
    marginBottom: spacing.sm,
  },
  authRequiredTitle: {
    fontSize: 12,
    fontWeight: '800',
    marginBottom: 2,
  },
  authRequiredDesc: {
    fontSize: 11,
    lineHeight: 15,
  },
  formGroup: {
    marginBottom: spacing.sm + 2,
  },
  quickSetupBlock: {
    marginTop: spacing.xs,
    marginBottom: spacing.sm,
  },
  quickSetupToggleRow: {
    alignSelf: 'flex-start',
    paddingVertical: 4,
  },
  quickSetupToggleText: {
    color: '#2563EB',
    fontSize: 12,
    fontWeight: '700',
  },
  quickSetupBody: {
    marginTop: spacing.xs,
    gap: spacing.xs,
  },
  quickSetupInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  inputLabel: {
    fontSize: 11,
    fontWeight: '600',
    marginBottom: 4,
  },
  inputHint: {
    fontSize: 10,
    lineHeight: 14,
    marginTop: 4,
  },
  inlineErrorText: {
    color: '#EF4444',
    fontSize: 12,
    fontWeight: '700',
    marginBottom: spacing.sm,
  },
  testFeedbackBox: {
    borderRadius: radius.md,
    borderWidth: 1,
    padding: spacing.sm,
    marginBottom: spacing.sm,
  },
  testFeedbackText: {
    fontSize: 12,
    fontWeight: '700',
  },
  textInput: {
    borderRadius: radius.md,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    fontWeight: '500',
  },
  actionBtnRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: radius.lg,
    borderWidth: 1,
    gap: 6,
  },
  primaryBtnText: {
    fontSize: 13,
    fontWeight: '700',
  },
  secondaryBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    paddingHorizontal: 8,
    borderRadius: radius.lg,
    borderWidth: 1,
  },
  secondaryBtnText: {
    fontSize: 12,
    fontWeight: '700',
  },
  guideCard: {
    borderRadius: radius.xl,
    padding: spacing.md,
    borderWidth: 1,
  },
  guideTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#2563EB',
    marginBottom: 4,
  },
  guideBody: {
    fontSize: 12,
    lineHeight: 18,
    marginBottom: spacing.sm,
  },
  guideGotItBtn: {
    alignSelf: 'flex-start',
    backgroundColor: '#2563EB',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.sm,
  },
  guideGotItText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '700',
  },
  restoreGuideBtn: {
    alignSelf: 'center',
    paddingVertical: 4,
  },
  restoreGuideText: {
    color: '#2563EB',
    fontSize: 12,
    fontWeight: '600',
  },
  groupSubtitle: {
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.8,
    marginBottom: spacing.xs,
  },
  testNotifBtn: {
    marginTop: spacing.md,
    paddingVertical: 11,
    borderRadius: radius.lg,
    borderWidth: 1,
    alignItems: 'center',
  },
  testNotifBtnText: {
    color: '#2563EB',
    fontSize: 12,
    fontWeight: '700',
  },
  whitelistHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.sm,
    gap: 8,
  },
  refreshChip: {
    backgroundColor: 'rgba(37, 99, 235, 0.12)',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.full,
  },
  refreshChipText: {
    color: '#2563EB',
    fontSize: 11,
    fontWeight: '700',
  },
  whitelistPlaceholder: {
    fontSize: 12,
    lineHeight: 17,
    marginVertical: spacing.xs,
  },
  whitelistItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 8,
  },
  whitelistInfo: {
    flex: 1,
  },
  whitelistLabel: {
    fontSize: 13,
    fontWeight: '700',
  },
  whitelistUid: {
    fontSize: 11,
    fontFamily: 'monospace',
    color: '#64748B',
    marginTop: 2,
  },
  advancedToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: 14,
    borderRadius: radius.xl,
    borderWidth: 1,
  },
  advancedToggleText: {
    fontSize: 13,
    fontWeight: '700',
  },
  advancedChevron: {
    fontSize: 12,
    fontWeight: '800',
  },
  advancedContent: {
    gap: spacing.md,
  },
});
