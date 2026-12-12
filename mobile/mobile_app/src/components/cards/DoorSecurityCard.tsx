import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  Animated,
} from 'react-native';
import { useDevice } from '../../context/DeviceContext';
import { usePreferences } from '../../context/PreferencesContext';
import { useMqttCommand } from '../../hooks/useMqttCommand';
import { useTheme } from '../../context/ThemeContext';
import { useI18n } from '../../context/I18nContext';
import { useShakeAnimation } from '../../hooks/useShakeAnimation';
import { formatOpenDuration } from '../../services/doorOpenMonitor';
import { AppIcons } from '../common/AppIcons';
import { radius, spacing, elevationStyles, motionTokens } from '@repo/design-tokens';

export const DoorSecurityCard: React.FC = () => {
  const {
    doorFsm,
    canSendCommands,
    resetDoorJam,
    doorOpenedAt,
    lastDoorOrigin,
    lastDoorChangedAt,
  } = useDevice();
  const { notifCfg } = usePreferences();
  const { sendDoorCommand } = useMqttCommand();
  const { theme, isDarkMode } = useTheme();
  const { t } = useI18n();
  const { translateX, triggerShake } = useShakeAnimation();

  const isPendingOpen = doorFsm === 'PENDING_OPEN';
  const isPendingClose = doorFsm === 'PENDING_CLOSE';
  const isPending = isPendingOpen || isPendingClose;
  const isOpen = doorFsm === 'OPEN' || isPendingClose;
  const isJammed = doorFsm === 'JAMMED';

  const [showExternalPulse, setShowExternalPulse] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);

  // Shake on jam/rollback; highlight pulse on external/RFID automation sync
  useEffect(() => {
    if (!lastDoorChangedAt) return;
    if (lastDoorOrigin === 'JAMMED' || lastDoorOrigin === 'ROLLBACK') {
      triggerShake();
      return;
    }
    if (lastDoorOrigin === 'EXTERNAL_SYNC' || lastDoorOrigin === 'EXTERNAL_OVERRIDE') {
      setShowExternalPulse(true);
      const timer = setTimeout(() => setShowExternalPulse(false), motionTokens.durationSyncPulse);
      return () => clearTimeout(timer);
    }
  }, [lastDoorOrigin, lastDoorChangedAt, triggerShake]);

  // Tick live elapsed open timer ONLY while door is actively open
  useEffect(() => {
    if (!doorOpenedAt || !canSendCommands) {
      setElapsedMs(0);
      return;
    }
    const update = () => setElapsedMs(Math.max(0, Date.now() - doorOpenedAt));
    update();
    const interval = setInterval(update, 1000);
    return () => clearInterval(interval);
  }, [doorOpenedAt, canSendCommands]);

  const isOvertime =
    isOpen &&
    !isPending &&
    Boolean(doorOpenedAt) &&
    elapsedMs >= notifCfg.doorOpenThresholdSec * 1000;

  const handleToggle = () => {
    const nextCmd = isOpen ? 'CLOSE' : 'OPEN';
    void sendDoorCommand(nextCmd).then((res) => {
      if (!res.success && res.reason !== 'PENDING_BUSY') {
        triggerShake();
      }
    });
  };

  const cardBorder = isJammed
    ? '#EF4444'
    : isOvertime
    ? '#F59E0B'
    : showExternalPulse
    ? '#2563EB'
    : isPending
    ? 'rgba(37, 99, 235, 0.5)'
    : isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)';

  const iconBg = isJammed
    ? 'rgba(239, 68, 68, 0.15)'
    : isOvertime
    ? 'rgba(245, 158, 11, 0.16)'
    : isOpen || isPendingOpen
    ? 'rgba(37, 99, 235, 0.15)'
    : isDarkMode ? 'rgba(255, 255, 255, 0.05)' : 'rgba(0, 0, 0, 0.04)';

  const pillBg = isJammed
    ? 'rgba(239, 68, 68, 0.15)'
    : isOvertime
    ? 'rgba(245, 158, 11, 0.18)'
    : isOpen || isPendingOpen
    ? 'rgba(37, 99, 235, 0.12)'
    : isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)';

  const pillText = isJammed
    ? '#EF4444'
    : isOvertime
    ? '#D97706'
    : isOpen || isPendingOpen
    ? '#2563EB'
    : theme.textSecondary;

  const statusLabel = isPendingOpen
    ? t('doorOpening').toUpperCase()
    : isPendingClose
    ? t('doorClosing').toUpperCase()
    : isJammed
    ? t('doorJammed').toUpperCase()
    : !canSendCommands
    ? `${isOpen ? t('open').toUpperCase() : t('closed').toUpperCase()} • ${t('badgeOfflineShort').toUpperCase()}`
    : isOpen && doorOpenedAt
    ? `${t('open').toUpperCase()} • ${formatOpenDuration(elapsedMs)}`
    : isOpen
    ? t('open').toUpperCase()
    : t('closed').toUpperCase();

  return (
    <Animated.View style={[styles.flexWrapper, { transform: [{ translateX }] }]}>
      <TouchableOpacity
        activeOpacity={0.85}
        onPress={handleToggle}
        style={[
          styles.card,
          isDarkMode ? elevationStyles.cardActiveDark : elevationStyles.cardLight,
          {
            backgroundColor: theme.surfaceCard,
            borderColor: cardBorder,
            borderWidth: isJammed || isOvertime || showExternalPulse ? 2 : 1,
            opacity: canSendCommands ? 1 : 0.65,
          },
        ]}
      >
        <View style={styles.headerRow}>
          <View style={[styles.iconWrapper, { backgroundColor: iconBg }]}>
            {isJammed ? (
              <AppIcons.AlertCircle size={26} color="#EF4444" />
            ) : isOpen || isPendingOpen ? (
              <AppIcons.DoorOpen size={26} color={isOvertime ? '#F59E0B' : '#2563EB'} />
            ) : (
              <AppIcons.DoorClosed size={26} color={theme.textSecondary} />
            )}
          </View>

          <View style={styles.actionSlot}>
            {isPending ? (
              <ActivityIndicator size="small" color="#2563EB" />
            ) : isJammed ? (
              <TouchableOpacity
                style={styles.jamResetBtn}
                onPress={(e) => {
                  e.stopPropagation();
                  resetDoorJam();
                }}
                activeOpacity={0.8}
              >
                <Text style={styles.jamResetText}>Reset</Text>
              </TouchableOpacity>
            ) : (
              <View
                style={[
                  styles.lockBadge,
                  {
                    backgroundColor: isOvertime
                      ? 'rgba(245, 158, 11, 0.16)'
                      : isOpen
                      ? 'rgba(37, 99, 235, 0.1)'
                      : 'rgba(16, 185, 129, 0.1)',
                  },
                ]}
              >
                {isOpen ? (
                  <AppIcons.LockOpen size={18} color={isOvertime ? '#F59E0B' : '#2563EB'} />
                ) : (
                  <AppIcons.LockClosed size={18} color="#10B981" />
                )}
              </View>
            )}
          </View>
        </View>

        <View style={styles.content}>
          <Text style={[styles.cardTitle, { color: theme.textPrimary }]} numberOfLines={1}>
            {t('devDoorTitle')}
          </Text>
          <Text style={[styles.cardSub, { color: isOvertime ? '#D97706' : theme.textSecondary }]} numberOfLines={1}>
            {isOvertime
              ? t('badgeDoorOvertime', { sec: notifCfg.doorOpenThresholdSec })
              : showExternalPulse
              ? t('badgeExternalSync')
              : t('devDoorSub')}
          </Text>

          <View style={styles.statusRow}>
            <View style={[styles.statusPill, { backgroundColor: pillBg }]}>
              <Text style={[styles.statusText, { color: pillText }]} numberOfLines={1}>
                {statusLabel}
              </Text>
            </View>
          </View>
        </View>
      </TouchableOpacity>
    </Animated.View>
  );
};

const styles = StyleSheet.create({
  flexWrapper: {
    flex: 1,
  },
  card: {
    flex: 1,
    minHeight: 165,
    borderRadius: radius.xl,
    padding: spacing.md,
    justifyContent: 'space-between',
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  iconWrapper: {
    width: 44,
    height: 44,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionSlot: {
    minWidth: 44,
    alignItems: 'flex-end',
  },
  lockBadge: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  jamResetBtn: {
    backgroundColor: '#EF4444',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: radius.sm,
  },
  jamResetText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '700',
  },
  content: {
    marginTop: spacing.md,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 2,
  },
  cardSub: {
    fontSize: 12,
    fontWeight: '500',
    marginBottom: spacing.xs + 2,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  statusPill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.sm,
  },
  statusText: {
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.5,
  },
});
