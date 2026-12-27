import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { useMqtt } from '../../context/MqttContext';
import { useServerApi } from '../../context/ServerApiContext';
import { useDevice } from '../../context/DeviceContext';
import { useTheme } from '../../context/ThemeContext';
import { useI18n } from '../../context/I18nContext';
import { useFeedback } from '../../context/FeedbackContext';
import { isStorageDegraded } from '../../services/appStorage';
import { buildDiagnosticSnapshot, formatDiagnosticJson } from '../../services/diagnostics';
import { resolveServerApiBaseUrl } from '../../services/serverApiClient';
import { TOAST_PRIORITY } from '../../services/toastQueue';
import { radius, spacing } from '@repo/design-tokens';

export const TroubleshootCard: React.FC = () => {
  const {
    brokerConfig,
    status: brokerStatus,
    isNetworkOffline,
    lastDiagnosticError,
    reconnectAttempt,
    reconnectCount,
    sessionGen,
  } = useMqtt();
  const { config: serverApiConfig } = useServerApi();
  const { esp32Online, lightFsm, doorFsm, diagnostics } = useDevice();
  const { theme, isDarkMode } = useTheme();
  const { t } = useI18n();
  const { triggerFeedback, showToast } = useFeedback();

  const snapshot = buildDiagnosticSnapshot({
    serverUrl: resolveServerApiBaseUrl(serverApiConfig, brokerConfig.host),
    brokerStatus,
    isNetworkOffline,
    sessionClientId: brokerConfig.clientId,
    sessionGen,
    reconnectAttempt,
    reconnectCount,
    esp32Online,
    lightFsm,
    doorFsm,
    lastRttMs: diagnostics.lastRttMs,
    lastTelemetryAtMs: diagnostics.lastTelemetryAtMs,
    malformedPayloadCount: diagnostics.malformedPayloadCount,
    lightRetryCount: diagnostics.lightRetryCount,
    conflictOverrideCount: diagnostics.conflictOverrideCount,
    storageDegraded: isStorageDegraded(),
    lastError: lastDiagnosticError,
  });

  const handleCopyDiagnostics = () => {
    const json = formatDiagnosticJson(snapshot);
    triggerFeedback('ui_primary_action');
    const clipboard =
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
        ? navigator.clipboard
        : null;

    if (!clipboard) {
      showToast(
        {
          type: 'error',
          priority: TOAST_PRIORITY.ACTION,
          title: t('diagCopyFailedTitle'),
          description: t('diagCopyFailedDesc'),
          dedupeKey: 'diag-copy-failed',
          durationMs: 3200,
        },
        'always'
      );
      return;
    }

    void clipboard
      .writeText(json)
      .then(() => {
        showToast(
          {
            type: 'info',
            priority: TOAST_PRIORITY.ACTION,
            title: t('diagCopiedToastTitle'),
            description: t('diagCopiedToastDesc'),
            dedupeKey: 'diag-copied',
            durationMs: 3000,
          },
          'always'
        );
      })
      .catch(() => {
        showToast(
          {
            type: 'error',
            priority: TOAST_PRIORITY.ACTION,
            title: t('diagCopyFailedTitle'),
            description: t('diagCopyFailedDesc'),
            dedupeKey: 'diag-copy-failed',
            durationMs: 3200,
          },
          'always'
        );
      });
  };

  const healthColor =
    snapshot.healthLevel === 'HEALTHY'
      ? '#10B981'
      : snapshot.healthLevel === 'DEGRADED'
      ? '#F59E0B'
      : '#EF4444';

  const dividerColor = isDarkMode ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.04)';

  const brokerLabel = isNetworkOffline
    ? t('statusPausedOffline')
    : brokerStatus === 'CONNECTING'
    ? t('statusConnecting')
    : brokerStatus === 'CONNECTED'
    ? t('statusOnline')
    : t('statusOffline');

  return (
    <View
      style={[
        styles.sectionCard,
        {
          backgroundColor: theme.surfaceCard,
          borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
        },
      ]}
    >
      <View style={styles.headerRow}>
        <View style={styles.headerText}>
          <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
            {t('diagHeader')}
          </Text>
          <Text style={[styles.sectionSub, { color: theme.textSecondary }]}>
            {t('diagSub')}
          </Text>
        </View>
        <View style={[styles.healthPill, { backgroundColor: `${healthColor}20` }]}>
          <Text style={[styles.healthText, { color: healthColor }]}>
            {snapshot.healthLevel}
          </Text>
        </View>
      </View>

      <View style={[styles.metricRow, { borderBottomColor: dividerColor }]}>
        <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
          {t('diagSessionId')}
        </Text>
        <Text style={[styles.metricMono, { color: theme.textPrimary }]} numberOfLines={1}>
          {snapshot.sessionClientId}
        </Text>
      </View>

      <View style={[styles.metricRow, { borderBottomColor: dividerColor }]}>
        <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
          {t('diagBrokerState')}
        </Text>
        <Text style={[styles.metricValue, { color: healthColor }]}>
          {`${brokerLabel} (#${snapshot.sessionGen})`}
        </Text>
      </View>

      <View style={[styles.metricRow, { borderBottomColor: dividerColor }]}>
        <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
          {t('diagLastRtt')}
        </Text>
        <Text style={[styles.metricMono, { color: theme.textPrimary }]}>
          {snapshot.lastRttMs !== null ? `${snapshot.lastRttMs} ms` : t('diagNoData')}
        </Text>
      </View>

      <View style={[styles.metricRow, { borderBottomColor: dividerColor }]}>
        <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
          {t('diagLastTelemetry')}
        </Text>
        <Text style={[styles.metricMono, { color: theme.textPrimary }]}>
          {snapshot.lastTelemetryAgeSec !== null
            ? `${snapshot.lastTelemetryAgeSec}s`
            : t('diagNoData')}
        </Text>
      </View>

      <View style={[styles.metricRow, { borderBottomColor: dividerColor }]}>
        <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
          {t('diagMalformedLogs')}
        </Text>
        <Text
          style={[
            styles.metricMono,
            { color: snapshot.malformedPayloadCount > 0 ? '#F59E0B' : theme.textPrimary },
          ]}
        >
          {String(snapshot.malformedPayloadCount)}
        </Text>
      </View>

      <View style={[styles.metricRow, { borderBottomColor: dividerColor }]}>
        <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
          {t('diagStorageHealth')}
        </Text>
        <Text
          style={[
            styles.metricValue,
            { color: snapshot.storageDegraded ? '#F59E0B' : '#10B981' },
          ]}
        >
          {snapshot.storageDegraded ? t('diagDegraded') : t('diagOk')}
        </Text>
      </View>

      {lastDiagnosticError && (
        <View
          style={[
            styles.errorBox,
            {
              backgroundColor: isDarkMode ? 'rgba(239, 68, 68, 0.12)' : 'rgba(239, 68, 68, 0.06)',
              borderColor: 'rgba(239, 68, 68, 0.3)',
            },
          ]}
        >
          <Text style={styles.errorCode}>
            {`${t('diagLastError')}: ${lastDiagnosticError.code}`}
          </Text>
          <Text style={[styles.errorMsg, { color: theme.textPrimary }]}>
            {t(lastDiagnosticError.messageKey)}
          </Text>
          <Text style={[styles.errorHint, { color: theme.textSecondary }]}>
            {`${t('diagHintLabel')}: ${t(lastDiagnosticError.hintKey)}`}
          </Text>
        </View>
      )}

      <TouchableOpacity
        style={[
          styles.copyBtn,
          {
            backgroundColor: isDarkMode ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.04)',
            borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.08)',
          },
        ]}
        onPress={handleCopyDiagnostics}
        activeOpacity={0.78}
      >
        <Text style={[styles.copyBtnText, { color: theme.textPrimary }]}>
          {t('diagCopyBtn')}
        </Text>
      </TouchableOpacity>
    </View>
  );
};

const styles = StyleSheet.create({
  sectionCard: {
    borderRadius: radius.xl,
    padding: spacing.md,
    borderWidth: 1,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: spacing.sm,
  },
  headerText: {
    flex: 1,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  sectionSub: {
    fontSize: 11,
    marginTop: 2,
  },
  healthPill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.full,
  },
  healthText: {
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.4,
  },
  metricRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 8,
    borderBottomWidth: 1,
    gap: 10,
  },
  metricLabel: {
    fontSize: 12,
    fontWeight: '500',
  },
  metricValue: {
    fontSize: 12,
    fontWeight: '700',
  },
  metricMono: {
    fontSize: 11,
    fontFamily: 'monospace',
    fontWeight: '600',
    flexShrink: 1,
    textAlign: 'right',
  },
  errorBox: {
    marginTop: spacing.sm,
    padding: spacing.sm + 2,
    borderRadius: radius.md,
    borderWidth: 1,
  },
  errorCode: {
    color: '#EF4444',
    fontSize: 11,
    fontWeight: '800',
    fontFamily: 'monospace',
    marginBottom: 3,
  },
  errorMsg: {
    fontSize: 12,
    fontWeight: '600',
    marginBottom: 3,
  },
  errorHint: {
    fontSize: 11,
    lineHeight: 16,
  },
  copyBtn: {
    marginTop: spacing.md,
    paddingVertical: 10,
    borderRadius: radius.lg,
    borderWidth: 1,
    alignItems: 'center',
  },
  copyBtnText: {
    fontSize: 12,
    fontWeight: '700',
  },
});
