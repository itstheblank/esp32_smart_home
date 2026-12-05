import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TextInput,
  TouchableOpacity,
  Switch,
  Platform,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useMqtt } from '../context/MqttContext';
import { useTheme } from '../context/ThemeContext';
import { useI18n } from '../context/I18nContext';
import { AppIcons } from '../components/common/AppIcons';
import { LiveStatusDot } from '../components/common/LiveStatusDot';
import { radius, spacing } from '@repo/design-tokens';
import { RfidCardView } from '@repo/contracts';
import { ServerApiClient, ServerApiError, buildServerBaseUrl } from '../services/serverApiClient';
import { scheduleLocalNotification, triggerHapticFeedback } from '../services/notificationService';

const STORAGE_NOTIF_PREFIX = 'SMARTHOME_NOTIF_CFG_';
const STORAGE_GUIDE_KEY = 'esp32_guide_dismissed';

export interface SettingsScreenProps {
  /** Fired by the "Test Notification" button (wired to AppRoot toast state). */
  onTestNotification?: () => void;
}

export const SettingsScreen: React.FC<SettingsScreenProps> = ({ onTestNotification } = {}) => {
  const { brokerConfig, isConnected, connect, disconnect } = useMqtt();
  const { theme, isDarkMode } = useTheme();
  const { t } = useI18n();

  // Broker form state
  const [host, setHost] = useState(brokerConfig.host);
  const [port, setPort] = useState(String(brokerConfig.port));
  const [path, setPath] = useState(brokerConfig.path);
  // Task 4: optional auth credentials. Password / API token are session-only
  // secrets: they live in MqttContext memory, are never persisted to
  // storage and never logged.
  const [username, setUsername] = useState(brokerConfig.username ?? '');
  const [password, setPassword] = useState(brokerConfig.password ?? '');
  const [useSsl, setUseSsl] = useState(brokerConfig.useSsl);
  const [apiToken, setApiToken] = useState(brokerConfig.apiToken ?? '');
  const [showGuide, setShowGuide] = useState<boolean>(() => {
    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage.getItem(STORAGE_GUIDE_KEY) !== 'true';
    }
    return true;
  });

  // Keep form fields synced if brokerConfig changes externally
  useEffect(() => {
    setHost(brokerConfig.host);
    setPort(String(brokerConfig.port));
    setPath(brokerConfig.path);
    setUsername(brokerConfig.username ?? '');
    setPassword(brokerConfig.password ?? '');
    setUseSsl(brokerConfig.useSsl);
    setApiToken(brokerConfig.apiToken ?? '');
  }, [
    brokerConfig.host,
    brokerConfig.port,
    brokerConfig.path,
    brokerConfig.username,
    brokerConfig.password,
    brokerConfig.useSsl,
    brokerConfig.apiToken,
  ]);

  // Notification toggles state (8 options)
  const [notifCfg, setNotifCfg] = useState(() => {
    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(`${STORAGE_NOTIF_PREFIX}STATE`);
      if (saved) {
        try {
          return JSON.parse(saved);
        } catch (_) {}
      }
    }
    return {
      doorToggle: true,
      lightToggle: true,
      securityAck: true,
      brokerStatus: true,
      deniedAlert: true,
      doorOpen: true,
      motionAlert: true,
      lwtAlert: true,
    };
  });

  // Guard every async setState against "update after unmount".
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    AsyncStorage.getItem(`${STORAGE_NOTIF_PREFIX}STATE`).then((data) => {
      if (data && mountedRef.current) {
        try {
          setNotifCfg(JSON.parse(data));
        } catch (_) {}
      }
    });

    AsyncStorage.getItem(STORAGE_GUIDE_KEY).then((data) => {
      if (data === 'true' && mountedRef.current) {
        setShowGuide(false);
      }
    });
  }, []);

  const toggleNotif = (key: keyof typeof notifCfg) => {
    void triggerHapticFeedback('light');
    setNotifCfg((prev: any) => {
      const updated = { ...prev, [key]: !prev[key] };
      const str = JSON.stringify(updated);
      AsyncStorage.setItem(`${STORAGE_NOTIF_PREFIX}STATE`, str).catch(() => {});
      if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(`${STORAGE_NOTIF_PREFIX}STATE`, str);
      }
      return updated;
    });
  };

  const handleToggleGuide = (visible: boolean) => {
    setShowGuide(visible);
    const dismissed = (!visible).toString();
    AsyncStorage.setItem(STORAGE_GUIDE_KEY, dismissed).catch(() => {});
    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STORAGE_GUIDE_KEY, dismissed);
    }
  };

  // Task 4: "Save & Connect" now submits the full broker configuration,
  // including the optional auth credentials. `connect` merges the object into
  // MqttContext and persists only the non-secret fields.
  const handleSaveAndConnect = () => {
    const parsedPort = parseInt(port, 10) || 8083;
    connect({
      host: host.trim(),
      port: parsedPort,
      path: path.trim(),
      username: username.trim(),
      password,
      useSsl,
      apiToken: apiToken.trim(),
    });
  };

  // ------------------------------------------------------------------
  // Dynamic RFID Whitelist (synced with the Web /rules page via /api/rfid)
  // ------------------------------------------------------------------
  const [rfidCards, setRfidCards] = useState<RfidCardView[]>([]);
  const [rfidLoading, setRfidLoading] = useState(true);
  const [rfidError, setRfidError] = useState<string | null>(null);
  const [rfidSubmitting, setRfidSubmitting] = useState(false);
  const [rfidUid, setRfidUid] = useState('');
  const [rfidCardName, setRfidCardName] = useState('');
  const [rfidOwnerName, setRfidOwnerName] = useState('');
  const [rfidFormError, setRfidFormError] = useState<string | null>(null);

  const serverHost = brokerConfig.host;
  const serverApiToken = brokerConfig.apiToken ?? '';
  const rfidClientRef = useRef<ServerApiClient | null>(null);
  useEffect(() => {
    rfidClientRef.current = new ServerApiClient({
      baseUrl: buildServerBaseUrl(serverHost),
      // Task 4: RFID card writes are protected endpoints when the server
      // enables SERVER_AUTH_TOKEN; the token is attached in the
      // Authorization header only and never logged.
      authToken: serverApiToken,
    });
  }, [serverHost, serverApiToken]);

  const loadRfidCards = useCallback(async () => {
    setRfidLoading(true);
    setRfidError(null);
    try {
      const cards = await rfidClientRef.current?.listRfidCards();
      if (!mountedRef.current) return;
      setRfidCards(cards ?? []);
    } catch (error) {
      if (!mountedRef.current) return;
      setRfidCards([]);
      // Network failures (no HTTP status) show the translated notice; HTTP
      // errors show the server-provided message.
      setRfidError(
        error instanceof ServerApiError && error.status !== undefined
          ? error.message
          : t('wlLoadError')
      );
    } finally {
      if (mountedRef.current) {
        setRfidLoading(false);
      }
    }
  }, [t]);

  // Re-fetch whenever the broker host changes (new server :5000 target).
  useEffect(() => {
    loadRfidCards();
  }, [loadRfidCards, serverHost]);

  const handleAddRfidCard = async () => {
    setRfidFormError(null);
    const uid = rfidUid.trim();
    const cardName = rfidCardName.trim();
    const ownerName = rfidOwnerName.trim();
    if (!uid) {
      setRfidFormError(`${t('wlUidLabel').replace(':', '')} — required`);
      return;
    }
    if (!cardName) {
      setRfidFormError(`${t('wlCardNameLabel').replace(':', '')} — required`);
      return;
    }

    setRfidSubmitting(true);
    try {
      await rfidClientRef.current?.addRfidCard({
        uid,
        cardName,
        ownerName: ownerName || undefined,
        isActive: true,
      });
      if (!mountedRef.current) return;
      setRfidUid('');
      setRfidCardName('');
      setRfidOwnerName('');
      await loadRfidCards();
    } catch (error) {
      if (!mountedRef.current) return;
      // Server validation errors (invalid hex, duplicate 409) surface inline;
      // network failures show the translated notice.
      setRfidFormError(
        error instanceof ServerApiError && error.status !== undefined
          ? error.message
          : t('wlLoadError')
      );
    } finally {
      if (mountedRef.current) {
        setRfidSubmitting(false);
      }
    }
  };

  const handleToggleRfidCard = async (card: RfidCardView) => {
    setRfidError(null);
    try {
      const result = await rfidClientRef.current?.updateRfidCard(card.uid, {
        isActive: !card.isActive,
      });
      if (!mountedRef.current) return;
      if (result?.card) {
        setRfidCards((prev) => prev.map((c) => (c.uid === card.uid ? result.card : c)));
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setRfidError(
        error instanceof ServerApiError && error.status !== undefined
          ? error.message
          : t('wlLoadError')
      );
    }
  };

  const handleDeleteRfidCard = async (card: RfidCardView) => {
    setRfidError(null);
    try {
      await rfidClientRef.current?.deleteRfidCard(card.uid);
      if (!mountedRef.current) return;
      setRfidCards((prev) => prev.filter((c) => c.uid !== card.uid));
    } catch (error) {
      if (!mountedRef.current) return;
      setRfidError(
        error instanceof ServerApiError && error.status !== undefined
          ? error.message
          : t('wlLoadError')
      );
    }
  };

  // "Trigger Test Notification" button: prefer the AppRoot-provided callback
  // (wired to the global toast); fall back to a direct OS notification so the
  // button still works when the screen renders standalone.
  const handleTestNotificationPress = () => {
    if (onTestNotification) {
      onTestNotification();
      return;
    }
    void scheduleLocalNotification({
      title: t('notifPopupTestTitle'),
      body: t('notifPopupTestDesc'),
      data: { prefKey: 'test', type: 'info' },
    });
    void triggerHapticFeedback('success');
  };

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
        <View
          style={[
            styles.sectionCard,
            {
              backgroundColor: theme.surfaceCard,
              borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
            },
          ]}
        >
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
              <LiveStatusDot status={isConnected ? 'online' : 'offline'} size={8} />
              <Text style={[styles.statusPillText, { color: isConnected ? '#6ae6bd' : '#f58f8f' }]}>
                {isConnected ? t('statusOnline') : t('statusOffline')}
              </Text>
            </View>
          </View>

          <View style={styles.formGroup}>
            <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
              {t('cfgHostLabel')}
            </Text>
            <TextInput
              style={[
                styles.textInput,
                {
                  backgroundColor: isDarkMode ? 'rgba(0,0,0,0.3)' : '#F9FAFB',
                  color: theme.textPrimary,
                  borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.1)' : '#E5E7EB',
                },
              ]}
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
                style={[
                  styles.textInput,
                  {
                    backgroundColor: isDarkMode ? 'rgba(0,0,0,0.3)' : '#F9FAFB',
                    color: theme.textPrimary,
                    borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.1)' : '#E5E7EB',
                  },
                ]}
                value={port}
                onChangeText={setPort}
                keyboardType="numeric"
                placeholder="8083"
                placeholderTextColor={theme.textMuted}
              />
            </View>

            <View style={[styles.formGroup, { flex: 1 }]}>
              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                {t('cfgPathLabel')}
              </Text>
              <TextInput
                style={[
                  styles.textInput,
                  {
                    backgroundColor: isDarkMode ? 'rgba(0,0,0,0.3)' : '#F9FAFB',
                    color: theme.textPrimary,
                    borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.1)' : '#E5E7EB',
                  },
                ]}
                value={path}
                onChangeText={setPath}
                placeholder="/mqtt"
                placeholderTextColor={theme.textMuted}
                autoCapitalize="none"
              />
            </View>
          </View>

          {/* Task 4: Optional authentication credentials (EMQX + HTTP API) */}
          <View style={styles.rowForm}>
            <View style={[styles.formGroup, { flex: 1 }]}>
              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                {t('cfgUsernameLabel')}
              </Text>
              <TextInput
                style={[
                  styles.textInput,
                  {
                    backgroundColor: isDarkMode ? 'rgba(0,0,0,0.3)' : '#F9FAFB',
                    color: theme.textPrimary,
                    borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.1)' : '#E5E7EB',
                  },
                ]}
                value={username}
                onChangeText={setUsername}
                placeholder="mobile"
                placeholderTextColor={theme.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                testID="cfg-username-input"
              />
            </View>

            <View style={[styles.formGroup, { flex: 1 }]}>
              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                {t('cfgPasswordLabel')}
              </Text>
              <TextInput
                style={[
                  styles.textInput,
                  {
                    backgroundColor: isDarkMode ? 'rgba(0,0,0,0.3)' : '#F9FAFB',
                    color: theme.textPrimary,
                    borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.1)' : '#E5E7EB',
                  },
                ]}
                value={password}
                onChangeText={setPassword}
                placeholder="••••••••"
                placeholderTextColor={theme.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
                testID="cfg-password-input"
              />
            </View>
          </View>

          <View style={styles.toggleRow}>
            <View style={styles.toggleInfo}>
              <Text style={[styles.toggleTitle, { color: theme.textPrimary }]}>
                {t('cfgUseSslLabel')}
              </Text>
              <Text style={[styles.toggleSub, { color: theme.textSecondary }]}>
                {t('cfgUseSslSub')}
              </Text>
            </View>
            <Switch
              value={useSsl}
              onValueChange={setUseSsl}
              testID="cfg-ssl-switch"
              thumbColor={useSsl ? '#2563EB' : '#9CA3AF'}
            />
          </View>

          <View style={styles.formGroup}>
            <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
              {t('cfgApiTokenLabel')}
            </Text>
            <TextInput
              style={[
                styles.textInput,
                {
                  backgroundColor: isDarkMode ? 'rgba(0,0,0,0.3)' : '#F9FAFB',
                  color: theme.textPrimary,
                  borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.1)' : '#E5E7EB',
                },
              ]}
              value={apiToken}
              onChangeText={setApiToken}
              placeholder="Bearer token"
              placeholderTextColor={theme.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
              testID="cfg-api-token-input"
            />
          </View>

          <Text style={[styles.whitelistSyncHint, { color: theme.textMuted }]}>
            {t('cfgSecretSessionHint')}
          </Text>

          {/* Action Buttons */}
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
                onPress={disconnect}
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

        {/* Section 2: Setup Guide */}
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

        {/* Section 3: Notification Strategy (8 Options) */}
        <View
          style={[
            styles.sectionCard,
            {
              backgroundColor: theme.surfaceCard,
              borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
            },
          ]}
        >
          <Text
            style={[styles.sectionTitle, { color: theme.textPrimary, marginBottom: spacing.md }]}
          >
            {t('notifHeader')}
          </Text>

          {/* Group 1: Controls */}
          <Text style={[styles.groupSubtitle, { color: theme.textSecondary }]}>
            {t('notifSubGroupControls')}
          </Text>

          <View style={styles.toggleRow}>
            <View style={styles.toggleInfo}>
              <Text style={[styles.toggleTitle, { color: theme.textPrimary }]}>
                {t('notifDoorToggleTitle')}
              </Text>
              <Text style={[styles.toggleSub, { color: theme.textSecondary }]}>
                {t('notifDoorToggleSub')}
              </Text>
            </View>
            <Switch
              value={notifCfg.doorToggle}
              onValueChange={() => toggleNotif('doorToggle')}
              testID="notif-switch-doorToggle"
              thumbColor={notifCfg.doorToggle ? '#2563EB' : '#9CA3AF'}
            />
          </View>

          <View style={styles.toggleRow}>
            <View style={styles.toggleInfo}>
              <Text style={[styles.toggleTitle, { color: theme.textPrimary }]}>
                {t('notifLightToggleTitle')}
              </Text>
              <Text style={[styles.toggleSub, { color: theme.textSecondary }]}>
                {t('notifLightToggleSub')}
              </Text>
            </View>
            <Switch
              value={notifCfg.lightToggle}
              onValueChange={() => toggleNotif('lightToggle')}
              testID="notif-switch-lightToggle"
              thumbColor={notifCfg.lightToggle ? '#2563EB' : '#9CA3AF'}
            />
          </View>

          <View style={styles.toggleRow}>
            <View style={styles.toggleInfo}>
              <Text style={[styles.toggleTitle, { color: theme.textPrimary }]}>
                {t('notifSecurityAckTitle')}
              </Text>
              <Text style={[styles.toggleSub, { color: theme.textSecondary }]}>
                {t('notifSecurityAckSub')}
              </Text>
            </View>
            <Switch
              value={notifCfg.securityAck}
              onValueChange={() => toggleNotif('securityAck')}
              testID="notif-switch-securityAck"
              thumbColor={notifCfg.securityAck ? '#2563EB' : '#9CA3AF'}
            />
          </View>

          <View style={styles.toggleRow}>
            <View style={styles.toggleInfo}>
              <Text style={[styles.toggleTitle, { color: theme.textPrimary }]}>
                {t('notifBrokerStatusTitle')}
              </Text>
              <Text style={[styles.toggleSub, { color: theme.textSecondary }]}>
                {t('notifBrokerStatusSub')}
              </Text>
            </View>
            <Switch
              value={notifCfg.brokerStatus}
              onValueChange={() => toggleNotif('brokerStatus')}
              testID="notif-switch-brokerStatus"
              thumbColor={notifCfg.brokerStatus ? '#2563EB' : '#9CA3AF'}
            />
          </View>

          {/* Group 2: Security & Network */}
          <Text
            style={[styles.groupSubtitle, { color: theme.textSecondary, marginTop: spacing.md }]}
          >
            {t('notifSubGroupSecurity')}
          </Text>

          <View style={styles.toggleRow}>
            <View style={styles.toggleInfo}>
              <Text style={[styles.toggleTitle, { color: theme.textPrimary }]}>
                {t('notifDeniedTitle')}
              </Text>
              <Text style={[styles.toggleSub, { color: theme.textSecondary }]}>
                {t('notifDeniedSub')}
              </Text>
            </View>
            <Switch
              value={notifCfg.deniedAlert}
              onValueChange={() => toggleNotif('deniedAlert')}
              testID="notif-switch-deniedAlert"
              thumbColor={notifCfg.deniedAlert ? '#EF4444' : '#9CA3AF'}
            />
          </View>

          <View style={styles.toggleRow}>
            <View style={styles.toggleInfo}>
              <Text style={[styles.toggleTitle, { color: theme.textPrimary }]}>
                {t('notifDoorOpenTitle')}
              </Text>
              <Text style={[styles.toggleSub, { color: theme.textSecondary }]}>
                {t('notifDoorOpenSub')}
              </Text>
            </View>
            <Switch
              value={notifCfg.doorOpen}
              onValueChange={() => toggleNotif('doorOpen')}
              testID="notif-switch-doorOpen"
              thumbColor={notifCfg.doorOpen ? '#EF4444' : '#9CA3AF'}
            />
          </View>

          <View style={styles.toggleRow}>
            <View style={styles.toggleInfo}>
              <Text style={[styles.toggleTitle, { color: theme.textPrimary }]}>
                {t('notifLwtTitle')}
              </Text>
              <Text style={[styles.toggleSub, { color: theme.textSecondary }]}>
                {t('notifLwtSub')}
              </Text>
            </View>
            <Switch
              value={notifCfg.lwtAlert}
              onValueChange={() => toggleNotif('lwtAlert')}
              testID="notif-switch-lwtAlert"
              thumbColor={notifCfg.lwtAlert ? '#EF4444' : '#9CA3AF'}
            />
          </View>

          <View style={styles.toggleRow}>
            <View style={styles.toggleInfo}>
              <Text style={[styles.toggleTitle, { color: theme.textPrimary }]}>
                {t('notifMotionTitle')}
              </Text>
              <Text style={[styles.toggleSub, { color: theme.textSecondary }]}>
                {t('notifMotionSub')}
              </Text>
            </View>
            <Switch
              value={notifCfg.motionAlert}
              onValueChange={() => toggleNotif('motionAlert')}
              testID="notif-switch-motionAlert"
              thumbColor={notifCfg.motionAlert ? '#F97316' : '#9CA3AF'}
            />
          </View>

          {/* Test Notification launcher (wired to AppRoot toast + OS channel) */}
          <TouchableOpacity
            style={[
              styles.primaryBtn,
              {
                backgroundColor: isDarkMode ? '#FFFFFF' : '#111216',
                borderColor: isDarkMode ? '#FFFFFF' : '#111216',
                marginTop: spacing.md,
              },
            ]}
            onPress={handleTestNotificationPress}
            testID="btn-test-notif"
            activeOpacity={0.8}
          >
            <AppIcons.AlertCircle size={16} color={isDarkMode ? '#111216' : '#FFFFFF'} />
            <Text style={[styles.primaryBtnText, { color: isDarkMode ? '#111216' : '#FFFFFF' }]}>
              {t('btnTestNotif')}
            </Text>
          </TouchableOpacity>
        </View>

        {/* Section 4: Authorized RFID Whitelist (dynamic, synced with Web /rules) */}
        <View
          style={[
            styles.sectionCard,
            {
              backgroundColor: theme.surfaceCard,
              borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
            },
          ]}
        >
          <View style={styles.whitelistHeaderRow}>
            <View style={styles.whitelistHeaderText}>
              <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
                {t('whitelistHeader')}
              </Text>
              <Text style={[styles.toggleSub, { color: theme.textSecondary, marginTop: 2 }]}>
                {t('whitelistDesc')}
              </Text>
            </View>
            <TouchableOpacity
              style={[
                styles.whitelistRefreshBtn,
                {
                  backgroundColor: isDarkMode ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.04)',
                },
              ]}
              onPress={loadRfidCards}
              disabled={rfidLoading}
              activeOpacity={0.7}
            >
              <AppIcons.Refresh size={14} color="#2563EB" />
            </TouchableOpacity>
          </View>

          <Text style={[styles.whitelistSyncHint, { color: theme.textMuted }]}>
            {t('wlSyncedHint')}
          </Text>

          {rfidError && (
            <View style={[styles.rfidNoticeBox, { borderColor: 'rgba(239, 68, 68, 0.4)' }]}>
              <AppIcons.AlertCircle size={15} color="#EF4444" />
              <Text style={[styles.rfidNoticeText, { color: theme.textPrimary }]}>{rfidError}</Text>
            </View>
          )}

          {rfidLoading ? (
            <Text style={[styles.whitelistSyncHint, { color: theme.textSecondary }]}>...</Text>
          ) : rfidCards.length === 0 && !rfidError ? (
            <Text style={[styles.whitelistSyncHint, { color: theme.textSecondary }]}>
              {t('wlEmpty')}
            </Text>
          ) : (
            rfidCards.map((card) => (
              <View key={card.uid} style={styles.whitelistItem}>
                <AppIcons.RfidCard size={20} color={card.isActive ? '#10B981' : '#919294'} />
                <View style={styles.whitelistInfo}>
                  <Text
                    style={[styles.whitelistLabel, { color: theme.textPrimary }]}
                    numberOfLines={1}
                  >
                    {card.cardName}
                    {card.ownerName ? ` — ${card.ownerName}` : ''}
                  </Text>
                  <Text
                    style={[styles.whitelistUid, { color: card.isActive ? '#10B981' : '#9CA3AF' }]}
                  >
                    {card.uid} · {card.isActive ? t('wlActiveLabel') : t('wlInactiveLabel')}
                  </Text>
                </View>
                <Switch
                  value={card.isActive}
                  onValueChange={() => handleToggleRfidCard(card)}
                  testID={`rfid-switch-${card.uid}`}
                  thumbColor={card.isActive ? '#10B981' : '#9CA3AF'}
                />
                <TouchableOpacity
                  style={styles.rfidDeleteBtn}
                  onPress={() => handleDeleteRfidCard(card)}
                  testID={`rfid-delete-${card.uid}`}
                  activeOpacity={0.7}
                >
                  <AppIcons.Close size={13} color="#EF4444" />
                </TouchableOpacity>
              </View>
            ))
          )}

          {/* Add-card form (UID + Card Name + optional Owner Name) */}
          <Text
            style={[styles.groupSubtitle, { color: theme.textSecondary, marginTop: spacing.md }]}
          >
            {t('wlAddTitle')}
          </Text>
          <View style={styles.rowForm}>
            <View style={[styles.formGroup, { flex: 1 }]}>
              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                {t('wlUidLabel')}
              </Text>
              <TextInput
                style={[
                  styles.textInput,
                  {
                    backgroundColor: isDarkMode ? 'rgba(0,0,0,0.3)' : '#F9FAFB',
                    color: theme.textPrimary,
                    borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.1)' : '#E5E7EB',
                  },
                ]}
                value={rfidUid}
                onChangeText={setRfidUid}
                placeholder="C4 4E 03 07"
                placeholderTextColor={theme.textMuted}
                autoCapitalize="characters"
                autoCorrect={false}
              />
            </View>
          </View>
          <View style={styles.rowForm}>
            <View style={[styles.formGroup, { flex: 1 }]}>
              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                {t('wlCardNameLabel')}
              </Text>
              <TextInput
                style={[
                  styles.textInput,
                  {
                    backgroundColor: isDarkMode ? 'rgba(0,0,0,0.3)' : '#F9FAFB',
                    color: theme.textPrimary,
                    borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.1)' : '#E5E7EB',
                  },
                ]}
                value={rfidCardName}
                onChangeText={setRfidCardName}
                placeholder="Master Card"
                placeholderTextColor={theme.textMuted}
              />
            </View>
            <View style={[styles.formGroup, { flex: 1 }]}>
              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                {t('wlOwnerLabel')}
              </Text>
              <TextInput
                style={[
                  styles.textInput,
                  {
                    backgroundColor: isDarkMode ? 'rgba(0,0,0,0.3)' : '#F9FAFB',
                    color: theme.textPrimary,
                    borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.1)' : '#E5E7EB',
                  },
                ]}
                value={rfidOwnerName}
                onChangeText={setRfidOwnerName}
                placeholder="Admin"
                placeholderTextColor={theme.textMuted}
              />
            </View>
          </View>

          {rfidFormError && (
            <View style={[styles.rfidNoticeBox, { borderColor: 'rgba(239, 68, 68, 0.4)' }]}>
              <AppIcons.AlertCircle size={15} color="#EF4444" />
              <Text style={[styles.rfidNoticeText, { color: theme.textPrimary }]}>
                {rfidFormError}
              </Text>
            </View>
          )}

          <TouchableOpacity
            style={[
              styles.primaryBtn,
              {
                backgroundColor: isDarkMode ? '#FFFFFF' : '#111216',
                borderColor: isDarkMode ? '#FFFFFF' : '#111216',
                marginTop: spacing.sm,
              },
            ]}
            onPress={handleAddRfidCard}
            disabled={rfidSubmitting}
            activeOpacity={0.8}
          >
            <AppIcons.RfidCard size={16} color={isDarkMode ? '#111216' : '#FFFFFF'} />
            <Text style={[styles.primaryBtnText, { color: isDarkMode ? '#111216' : '#FFFFFF' }]}>
              {t('wlAddBtn')}
            </Text>
          </TouchableOpacity>
        </View>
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
  statusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.full,
    alignSelf: 'flex-start',
  },
  statusPillText: {
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.3,
  },
  formGroup: {
    marginBottom: spacing.sm,
  },
  rowForm: {
    flexDirection: 'row',
    gap: 10,
  },
  inputLabel: {
    fontSize: 12,
    fontWeight: '600',
    marginBottom: 4,
  },
  textInput: {
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    fontFamily: 'monospace',
  },
  actionBtnRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: spacing.sm,
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: radius.md,
    borderWidth: 1,
    gap: 6,
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: '700',
  },
  secondaryBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: radius.md,
    borderWidth: 1,
  },
  secondaryBtnText: {
    fontSize: 14,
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
  toggleRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(0, 0, 0, 0.04)',
  },
  toggleInfo: {
    flex: 1,
    marginRight: 10,
  },
  toggleTitle: {
    fontSize: 13,
    fontWeight: '600',
  },
  toggleSub: {
    fontSize: 11,
    marginTop: 2,
  },
  whitelistItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 8,
  },
  whitelistHeaderRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
  },
  whitelistHeaderText: {
    flex: 1,
  },
  whitelistRefreshBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    width: 30,
    height: 30,
    borderRadius: radius.sm,
  },
  whitelistSyncHint: {
    fontSize: 11,
    marginTop: 2,
    marginBottom: spacing.xs,
  },
  rfidNoticeBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: spacing.sm,
    borderRadius: radius.md,
    borderWidth: 1,
    marginTop: spacing.xs,
  },
  rfidNoticeText: {
    flex: 1,
    fontSize: 11,
    lineHeight: 16,
    fontWeight: '600',
  },
  rfidDeleteBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    width: 28,
    height: 28,
    borderRadius: radius.sm,
    backgroundColor: 'rgba(239, 68, 68, 0.08)',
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
});
