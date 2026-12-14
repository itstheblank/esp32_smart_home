import React, { useState, useEffect } from 'react';
import { View, Text, StyleSheet, ScrollView, TextInput, TouchableOpacity } from 'react-native';
import { useMqtt, DEFAULT_BROKER_CONFIG } from '../context/MqttContext';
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
import { SECURE_KEYS, secureSetItem } from '../services/secureStorage';
import { parseServerUrlInput, type ServerApiScheme } from '../services/serverApiClient';
import { TOAST_PRIORITY } from '../services/toastQueue';
import { AppIcons } from '../components/common/AppIcons';
import { LiveStatusDot } from '../components/common/LiveStatusDot';
import { SettingToggleRow, SegmentedPillGroup } from '../components/settings/SettingsControls';
import { TroubleshootCard } from '../components/settings/TroubleshootCard';
import { radius, spacing } from '@repo/design-tokens';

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
  const [showPinChange, setShowPinChange] = useState(false);
  const {
    config: serverApiConfig,
    updateServerApiConfig,
    saveApiToken,
    serverAuthRequired,
  } = useServerApi();

  // Broker form state
  const [host, setHost] = useState(brokerConfig.host);
  const [port, setPort] = useState(String(brokerConfig.port));
  const [path, setPath] = useState(brokerConfig.path);
  // Phase 5F (Task F2): masked MQTT credentials + SSL toggle. The password field is
  // write-only — an empty field keeps the SecureStore password untouched.
  const [username, setUsername] = useState(brokerConfig.username ?? '');
  const [password, setPassword] = useState('');
  const [useSsl, setUseSsl] = useState(brokerConfig.useSsl);
  const hasStoredPassword = Boolean(brokerConfig.passwordRef);
  // Phase 5F (Task F3): Server REST API endpoint + write-only Bearer token field.
  const [serverUrl, setServerUrl] = useState(serverApiConfig.serverHost ?? '');
  const [apiToken, setApiToken] = useState('');
  const hasStoredApiToken = Boolean(serverApiConfig.authTokenRef);
  const [showGuide, setShowGuide] = useState<boolean>(() => !readGuideDismissedSync());

  useEffect(() => {
    setHost(brokerConfig.host);
    setPort(String(brokerConfig.port));
    setPath(brokerConfig.path);
    setUsername(brokerConfig.username ?? '');
    setUseSsl(brokerConfig.useSsl);
  }, [
    brokerConfig.host,
    brokerConfig.port,
    brokerConfig.path,
    brokerConfig.username,
    brokerConfig.useSsl,
  ]);

  useEffect(() => {
    setServerUrl(serverApiConfig.serverHost ?? '');
  }, [serverApiConfig.serverHost]);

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

  const handleSaveAndConnect = () => {
    triggerFeedback('ui_primary_action');
    const parsedPort = parseInt(port, 10) || DEFAULT_BROKER_CONFIG.port;
    void (async () => {
      // Write-only password field: non-empty input replaces the SecureStore secret.
      // If the SecureStore write fails, the previous passwordRef stays active so the
      // user still connects with the last known-good credential.
      let passwordRef = brokerConfig.passwordRef;
      if (password.length > 0) {
        try {
          await secureSetItem(SECURE_KEYS.MQTT_PASSWORD, password);
          passwordRef = SECURE_KEYS.MQTT_PASSWORD;
        } catch {
          passwordRef = brokerConfig.passwordRef;
        }
        setPassword('');
      }
      const trimmedUsername = username.trim();
      connect({
        host: host.trim(),
        port: parsedPort,
        path: path.trim(),
        useSsl,
        username: trimmedUsername ? trimmedUsername : undefined,
        passwordRef,
      });
    })();
  };

  const handleDisconnect = () => {
    triggerFeedback('ui_selection');
    disconnect();
  };

  const handleSaveServerApi = () => {
    triggerFeedback('ui_primary_action');
    void (async () => {
      // Paste-friendly: accepts bare host, host:port, or a full URL.
      const parsed = parseServerUrlInput(serverUrl);
      updateServerApiConfig({
        serverHost: parsed.host || undefined,
        ...(parsed.port !== undefined ? { serverPort: parsed.port } : {}),
        ...(parsed.scheme ? { scheme: parsed.scheme } : {}),
      });
      // Write-only token field: non-empty input replaces the SecureStore secret.
      // The "Saved" confirmation fires only AFTER the SecureStore write succeeds;
      // a failed write surfaces an explicit error toast (previous ref stays active).
      if (apiToken.trim()) {
        try {
          await saveApiToken(apiToken);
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
        }
        setApiToken('');
      }
    })();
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

  const volumeOptions: ReadonlyArray<{ key: SoundVolumeLevel; label: string }> = [
    { key: 'subtle', label: t('volSubtle') },
    { key: 'normal', label: t('volNormal') },
    { key: 'loud', label: t('volLoud') },
  ];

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

        {/* Section 1: EMQX MQTT Broker Configuration */}
        <View style={[styles.sectionCard, cardSurfaceStyle]}>
          <View style={styles.cardHeader}>
            <View style={styles.cardHeaderTitleRow}>
              <AppIcons.Settings size={20} color={theme.textPrimary} />
              <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
                {t('cfgHeader')}
              </Text>
            </View>
            <View
              style={[
                styles.statusPill,
                {
                  backgroundColor: isDarkMode ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.04)',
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
          </View>

          <View style={styles.formGroup}>
            <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
              {t('cfgHostLabel')}
            </Text>
            <TextInput
              style={inputStyle}
              value={host}
              onChangeText={setHost}
              placeholder="e.g. 192.168.1.15"
              placeholderTextColor={theme.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>

          <View style={styles.rowForm}>
            <View style={[styles.formGroup, { flex: 1 }]}>
              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                {t('cfgPortLabel')}
              </Text>
              <TextInput
                style={inputStyle}
                value={port}
                onChangeText={setPort}
                keyboardType="numeric"
                placeholder="8084"
                placeholderTextColor={theme.textMuted}
              />
            </View>

            <View style={[styles.formGroup, { flex: 1 }]}>
              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                {t('cfgPathLabel')}
              </Text>
              <TextInput
                style={inputStyle}
                value={path}
                onChangeText={setPath}
                placeholder="/mqtt"
                placeholderTextColor={theme.textMuted}
                autoCapitalize="none"
              />
            </View>
          </View>

          {/* Phase 5F (Task F2): WSS toggle — mirrors stored useSsl, applied on Save & Connect */}
          <SettingToggleRow
            title={t('cfgSslToggleTitle')}
            subtitle={t('cfgSslToggleSub')}
            value={useSsl}
            onToggle={() => {
              triggerFeedback('ui_selection');
              setUseSsl((v) => !v);
            }}
          />

          {/* Phase 5F (Task F2): masked MQTT credentials (EMQX auth) */}
          <View style={styles.formGroup}>
            <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
              {t('cfgUsernameLabel')}
            </Text>
            <TextInput
              style={inputStyle}
              value={username}
              onChangeText={setUsername}
              placeholder="emqx_app_user"
              placeholderTextColor={theme.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>

          <View style={styles.formGroup}>
            <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
              {t('cfgPasswordLabel')}
            </Text>
            <TextInput
              style={inputStyle}
              value={password}
              onChangeText={setPassword}
              secureTextEntry
              placeholder={hasStoredPassword ? t('cfgPasswordSavedPlaceholder') : ''}
              placeholderTextColor={theme.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>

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

        {/* Section 2: Server REST API endpoint + Bearer token (Phase 5F — Task F3) */}
        <View style={[styles.sectionCard, cardSurfaceStyle]}>
          <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
            {t('cfgServerHeader')}
          </Text>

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

          <View style={styles.formGroup}>
            <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
              {t('cfgServerUrlLabel')}
            </Text>
            <TextInput
              style={inputStyle}
              value={serverUrl}
              onChangeText={setServerUrl}
              placeholder={brokerConfig.host}
              placeholderTextColor={theme.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>

          <SegmentedPillGroup
            title={t('cfgServerSchemeLabel')}
            options={[
              { key: 'http' as ServerApiScheme, label: t('cfgServerSchemeHttp') },
              { key: 'https' as ServerApiScheme, label: t('cfgServerSchemeHttps') },
            ]}
            selected={serverApiConfig.scheme}
            onSelect={(scheme) => {
              triggerFeedback('ui_selection');
              updateServerApiConfig({ scheme });
            }}
          />

          <View style={styles.formGroup}>
            <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
              {t('cfgApiTokenLabel')}
            </Text>
            <TextInput
              style={inputStyle}
              value={apiToken}
              onChangeText={setApiToken}
              secureTextEntry
              placeholder={hasStoredApiToken ? t('cfgApiTokenSavedPlaceholder') : ''}
              placeholderTextColor={theme.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>

          <TouchableOpacity
            style={[
              styles.secondaryBtn,
              {
                backgroundColor: isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
                borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.12)',
              },
            ]}
            onPress={handleSaveServerApi}
            activeOpacity={0.8}
          >
            <Text style={[styles.secondaryBtnText, { color: isDarkMode ? '#FFFFFF' : '#111216' }]}>
              {t('btnSaveServerApi')}
            </Text>
          </TouchableOpacity>
        </View>

        {/* Section 2b: App Security — PIN + biometric unlock (Phase 5G — Task G2) */}
        <View style={[styles.sectionCard, cardSurfaceStyle]}>
          <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
            {t('securityHeader')}
          </Text>
          <Text
            style={[styles.sectionSub, { color: theme.textSecondary, marginBottom: spacing.sm }]}
          >
            {hasPin ? t('securityPinSetLabel') : t('securityPinMissingLabel')}
          </Text>

          {showPinChange ? (
            <PinEnrollmentForm
              mode={hasPin ? 'change' : 'enroll'}
              onDone={(enrolled) => {
                setShowPinChange(false);
                if (enrolled) {
                  triggerFeedback('gateway_unlock');
                  showToast({
                    type: 'success',
                    // Phase G H2: with an existing PIN the form verified the
                    // current one first — report it as a CHANGE, not a first set.
                    title: t(hasPin ? 'securityChangePinBtn' : 'authSetPinTitle'),
                    description: t(hasPin ? 'securityPinChangedLabel' : 'securityPinSetLabel'),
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
              onPress={() => setShowPinChange(true)}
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

        {/* Section 3: Notification Strategy (All 8 Options + Configurable Door Open Threshold) */}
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

        {/* Section 4: Sound Effects & Tactile Haptics (Sensory UX) */}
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

        {/* Section 5: Authorized RFID Whitelist */}
        <View style={[styles.sectionCard, cardSurfaceStyle]}>
          <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
            {t('whitelistHeader')}
          </Text>
          <Text
            style={[styles.sectionSub, { color: theme.textSecondary, marginBottom: spacing.md }]}
          >
            {t('whitelistDesc')}
          </Text>

          <View style={styles.whitelistItem}>
            <AppIcons.RfidCard size={20} color="#10B981" />
            <View style={styles.whitelistInfo}>
              <Text style={[styles.whitelistLabel, { color: theme.textPrimary }]}>
                {t('wlMasterLabel')}
              </Text>
              <Text style={styles.whitelistUid}>C4 4E 03 07 (Master Card • rules.json)</Text>
            </View>
          </View>

          <View style={styles.whitelistItem}>
            <AppIcons.RfidCard size={20} color="#919294" />
            <View style={styles.whitelistInfo}>
              <Text style={[styles.whitelistLabel, { color: theme.textPrimary }]}>
                {t('wlMemberLabel')}
              </Text>
              <Text style={styles.whitelistUid}>A1 B2 C3 D4 (Family Member)</Text>
            </View>
          </View>
        </View>

        {/* Section 6: Connection Diagnostics & Troubleshoot (Decision 4A) */}
        <TroubleshootCard />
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
  formGroup: {
    marginBottom: spacing.sm + 2,
  },
  rowForm: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  inputLabel: {
    fontSize: 11,
    fontWeight: '600',
    marginBottom: 4,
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
    borderRadius: radius.lg,
    borderWidth: 1,
  },
  secondaryBtnText: {
    fontSize: 13,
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
    justifyContent: 'center',
  },
  testNotifBtnText: {
    color: '#2563EB',
    fontSize: 13,
    fontWeight: '700',
  },
  whitelistItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 8,
  },
  whitelistInfo: {
    flex: 1,
  },
  whitelistLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  whitelistUid: {
    fontSize: 13,
    fontFamily: 'monospace',
    fontWeight: '700',
    color: '#10B981',
    marginTop: 1,
  },
  authRequiredBanner: {
    borderRadius: radius.md,
    borderWidth: 1,
    padding: spacing.sm,
    marginBottom: spacing.sm,
  },
  authRequiredTitle: {
    fontSize: 12,
    fontWeight: '800',
  },
  authRequiredDesc: {
    fontSize: 11,
    lineHeight: 15,
    marginTop: 2,
  },
});
