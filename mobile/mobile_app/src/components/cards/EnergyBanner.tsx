import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useDevice } from '../../context/DeviceContext';
import { useMqtt } from '../../context/MqttContext';
import { useServerApi } from '../../context/ServerApiContext';
import { useTheme } from '../../context/ThemeContext';
import { useI18n } from '../../context/I18nContext';
import { ServerApiError, type EnergyStats } from '../../services/serverApiClient';
import { AppIcons } from '../common/AppIcons';
import { radius, spacing } from '@repo/design-tokens';

export interface EnergyBannerProps {
  /** Optional explicit override (primarily for tests/previews); omits live fetch when set. */
  percent?: string;
}

/**
 * EnergyBanner Component
 * Hydrates real 24h lighting duty-cycle / energy telemetry from `GET /api/stats/energy`
 * when connected to the Smart Home server instead of displaying a hardcoded fake figure.
 */
export const EnergyBanner: React.FC<EnergyBannerProps> = ({ percent }) => {
  const { esp32Online, lightFsm } = useDevice();
  const { isConnected } = useMqtt();
  const { client, reportAuthRequired } = useServerApi();
  const { theme, isDarkMode } = useTheme();
  const { t, currentLang } = useI18n();
  const [stats, setStats] = useState<EnergyStats | null>(null);

  useEffect(() => {
    if (percent !== undefined) return;
    if (!isConnected) {
      setStats(null);
      return;
    }
    let active = true;
    void client
      .getEnergyStats({ hours: 24 })
      .then((data) => {
        if (active) setStats(data);
      })
      .catch((err: unknown) => {
        if (!active) return;
        if (err instanceof ServerApiError && err.status === 401) {
          reportAuthRequired();
        }
        setStats(null);
      });
    return () => {
      active = false;
    };
  }, [client, isConnected, lightFsm, percent, reportAuthRequired]);

  const isHealthy = isConnected && esp32Online;

  const getStatusBadge = () => {
    if (!isConnected) return currentLang === 'vi' ? 'CHƯA KẾT NỐI' : 'DISCONNECTED';
    if (esp32Online) return currentLang === 'vi' ? 'TRỰC TUYẾN' : 'ONLINE';
    return currentLang === 'vi' ? 'NGOẠI TUYẾN' : 'OFFLINE';
  };

  const getStatusSuffix = () => {
    if (!isConnected) return currentLang === 'vi' ? '(Máy chủ)' : '(Server)';
    if (esp32Online) return '';
    return currentLang === 'vi' ? '(Mất thiết bị)' : '(Device Offline)';
  };

  const primaryDisplay = (() => {
    if (percent !== undefined) return percent;
    if (!isConnected) return '—';
    if (!stats || !stats.hasData) return '0.0 Wh';
    return `${stats.estimatedWh.toFixed(1)} Wh`;
  })();

  const telemetrySub = (() => {
    if (percent !== undefined) return null;
    if (!isConnected) return t('energyOffline');
    if (!stats || !stats.hasData) return t('energyNoData');
    return t('energyDutySummary', {
      pct: stats.dutyCyclePercent.toFixed(1),
      wh: stats.estimatedWh.toFixed(1),
    });
  })();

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
        <Text style={[styles.value, { color: isConnected || percent !== undefined ? energyGreen : theme.textSecondary }]}>
          {primaryDisplay}
        </Text>
        {telemetrySub ? (
          <Text style={[styles.telemetrySub, { color: theme.textSecondary }]}>{telemetrySub}</Text>
        ) : null}
        <Text style={[styles.sub, { color: theme.textMuted }]}>
          ESP32:{' '}
          <Text style={[styles.statusHighlight, { color: statusColor }]}>{getStatusBadge()}</Text>
          {getStatusSuffix() ? ` ${getStatusSuffix()}` : ''}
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
  telemetrySub: {
    fontSize: 11.5,
    fontWeight: '600',
    marginBottom: 2,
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
