import React, { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useDevice } from '../../context/DeviceContext';
import { useMqtt } from '../../context/MqttContext';
import { useTheme } from '../../context/ThemeContext';
import { useI18n } from '../../context/I18nContext';
import { AppIcons } from '../common/AppIcons';
import { buildServerBaseUrl, EnergyStats, ServerApiClient } from '../../services/serverApiClient';
import { radius, spacing } from '@repo/design-tokens';

export interface EnergyBannerProps {
  /**
   * Explicit display override (legacy). When supplied, no telemetry fetch
   * happens and this string is rendered as the main figure.
   */
  percent?: string;
  /**
   * Explicit telemetry override (testing / pre-fetched data). When supplied,
   * no fetch happens and these stats are rendered directly.
   */
  stats?: EnergyStats | null;
}

/** Formats seconds as a compact bilingual-safe duration, e.g. 1850 -> '30m 50s'. */
export function formatOnDuration(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return `${seconds}s`;
}

/**
 * EnergyBanner Component
 * 100% Pixel-perfect implementation based on prototype.html (.energy-card lines 420-462 & 1547-1560)
 *
 * Phase 4 - Task 5: the hardcoded `+35%` placeholder is gone. The banner now
 * renders real duty-cycle / estimated-Wh telemetry from
 * `GET /api/stats/energy` (computed by the server from the SQLite LIGHT
 * ON/OFF log intervals) and falls back honestly to `-- Wh` when the server
 * is offline or has no telemetry yet.
 */
export const EnergyBanner: React.FC<EnergyBannerProps> = ({ percent, stats }) => {
  const { esp32Online, lightFsm } = useDevice();
  const { isConnected, brokerConfig } = useMqtt();
  const { theme, isDarkMode } = useTheme();
  const { t, currentLang } = useI18n();

  const [fetchedStats, setFetchedStats] = useState<EnergyStats | null>(null);

  // Mounted guard: a fetch resolving after unmount must never setState.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Explicit props disable fetching so overrides stay deterministic.
  const shouldFetch = percent === undefined && stats === undefined;

  // Fetch real telemetry on mount and whenever the broker host, the API
  // token, or the light state changes. Offline server errors are caught
  // silently and surface the honest fallback state; the token only travels
  // in the Authorization header and is never logged.
  useEffect(() => {
    if (!shouldFetch) return;
    let cancelled = false;
    const client = new ServerApiClient({
      baseUrl: buildServerBaseUrl(brokerConfig.host),
      authToken: brokerConfig.apiToken,
      timeoutMs: 4000,
    });
    client
      .getEnergyStats()
      .then((result) => {
        if (!cancelled && mountedRef.current) setFetchedStats(result);
      })
      .catch(() => {
        if (!cancelled && mountedRef.current) setFetchedStats(null);
      });
    return () => {
      cancelled = true;
    };
  }, [shouldFetch, brokerConfig.host, brokerConfig.apiToken, esp32Online, lightFsm]);

  const activeStats = stats !== undefined ? stats : fetchedStats;
  const hasData = Boolean(activeStats && activeStats.hasData);

  const mainValue =
    percent !== undefined
      ? percent
      : hasData && activeStats
        ? `${activeStats.estimatedWh.toFixed(1)} Wh`
        : t('energyFallbackValue');

  const metricSub =
    percent !== undefined
      ? t('energyToday')
      : hasData && activeStats
        ? `${activeStats.dutyCyclePercent.toFixed(1)}% ON (${formatOnDuration(
            activeStats.onSeconds
          )})`
        : t('energyFallbackSub');

  // Status mapping matching prototype logic:
  // if (!isBrokerConnected) espUnknown
  // else espState === 'ONLINE' ? espOnline : espOffline
  const isHealthy = isConnected && esp32Online;

  const getStatusBadge = () => {
    if (!isConnected) return currentLang === 'vi' ? 'KHÔNG RÕ' : 'UNKNOWN';
    if (esp32Online) return 'ONLINE';
    return 'OFFLINE';
  };

  const getStatusSuffix = () => {
    if (!isConnected) return currentLang === 'vi' ? '(Mất Broker)' : '(Broker Down)';
    if (esp32Online) return '(LWT OK)';
    return currentLang === 'vi' ? '(Mất kết nối)' : '(Disconnected)';
  };

  const statusColor = isHealthy
    ? isDarkMode
      ? '#4ADE80'
      : '#22C55E'
    : isDarkMode
      ? '#F87171'
      : '#EF4444';

  const energyGreen = isDarkMode ? '#4ADE80' : '#22C55E';
  const yellowLight = isDarkMode ? '#FACC15' : '#FFC700';

  return (
    <View
      style={[
        styles.energyCard,
        {
          backgroundColor: theme.surfaceCard,
          borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.04)',
          shadowOpacity: isDarkMode ? 0.35 : 0.05,
        },
      ]}
    >
      <View style={styles.energyInfo}>
        <Text style={[styles.label, { color: theme.textSecondary }]}>{t('energyTitle')}</Text>
        <Text style={[styles.value, { color: energyGreen }]}>{mainValue}</Text>
        <Text style={[styles.sub, { color: theme.textMuted }]}>{metricSub}</Text>
        <Text style={[styles.sub, { color: theme.textMuted }]}>
          ESP32:{' '}
          <Text style={[styles.statusHighlight, { color: statusColor }]}>{getStatusBadge()}</Text>{' '}
          {getStatusSuffix()}
        </Text>
      </View>

      <View style={styles.energyIconWrap}>
        <AppIcons.FlashEnergy size={28} color={yellowLight} />
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  energyCard: {
    borderRadius: radius.xl, // 24px (SSOT var(--radius-card))
    borderWidth: 1,
    paddingVertical: 18,
    paddingHorizontal: 20,
    marginHorizontal: spacing.lg,
    marginBottom: 20,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    // Shadow matching prototype: box-shadow: var(--shadow-card)
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 10 },
    shadowRadius: 30,
    elevation: 3,
  },
  energyInfo: {
    flex: 1,
    justifyContent: 'center',
  },
  label: {
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  value: {
    fontSize: 26,
    fontWeight: '800',
    marginVertical: 2,
    letterSpacing: -0.5,
  },
  sub: {
    fontSize: 12,
    fontWeight: '500',
  },
  statusHighlight: {
    fontWeight: '700',
  },
  energyIconWrap: {
    width: 52,
    height: 52,
    borderRadius: 26,
    backgroundColor: 'rgba(255, 199, 0, 0.14)',
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 16,
  },
});
