import React, { useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  Animated,
  Platform,
} from 'react-native';
import { useDevice } from '../../context/DeviceContext';
import { useMqttCommand } from '../../hooks/useMqttCommand';
import { useTheme } from '../../context/ThemeContext';
import { useI18n } from '../../context/I18nContext';
import { useShakeAnimation } from '../../hooks/useShakeAnimation';
import { AppIcons } from '../common/AppIcons';
import { radius, spacing, elevationStyles, motionTokens } from '@repo/design-tokens';

export const LightControlCard: React.FC = () => {
  const { lightFsm, canSendCommands, lastLightOrigin, lastLightChangedAt } = useDevice();
  const { sendLightCommand } = useMqttCommand();
  const { theme, isDarkMode } = useTheme();
  const { t } = useI18n();
  const { translateX, triggerShake } = useShakeAnimation();

  const isPendingOn = lightFsm === 'PENDING_ON';
  const isPendingOff = lightFsm === 'PENDING_OFF';
  const isPending = isPendingOn || isPendingOff;
  const isOn = lightFsm === 'ON' || isPendingOff;

  const switchAnim = useRef(new Animated.Value(isOn ? 1 : 0)).current;
  const [showExternalPulse, setShowExternalPulse] = useState(false);

  // Smooth spring thumb slide on state change
  useEffect(() => {
    Animated.spring(switchAnim, {
      toValue: isOn ? 1 : 0,
      friction: 7,
      tension: 70,
      useNativeDriver: Platform.OS !== 'web',
    }).start();
  }, [isOn, switchAnim]);

  // Shake on rollback; subtle highlight pulse on external/automation sync
  useEffect(() => {
    if (!lastLightChangedAt) return;
    if (lastLightOrigin === 'ROLLBACK') {
      triggerShake();
      return;
    }
    if (lastLightOrigin === 'EXTERNAL_SYNC' || lastLightOrigin === 'EXTERNAL_OVERRIDE') {
      setShowExternalPulse(true);
      const timer = setTimeout(() => setShowExternalPulse(false), motionTokens.durationSyncPulse);
      return () => clearTimeout(timer);
    }
  }, [lastLightOrigin, lastLightChangedAt, triggerShake]);

  const handleToggle = () => {
    const nextState = isOn ? 'OFF' : 'ON';
    void sendLightCommand(nextState).then((res) => {
      if (!res.success && res.reason !== 'PENDING_BUSY') {
        triggerShake();
      }
    });
  };

  const thumbTranslateX = switchAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0, 18],
  });

  // Card theme styling
  const cardBg = isOn
    ? isDarkMode ? '#090D16' : '#111216'
    : theme.surfaceCard;

  const cardBorder = showExternalPulse
    ? '#F59E0B'
    : isPending
    ? 'rgba(251, 191, 36, 0.55)'
    : isOn
    ? isDarkMode ? 'rgba(251, 191, 36, 0.4)' : 'transparent'
    : isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)';

  const primaryTextColor = isOn ? '#FFFFFF' : theme.textPrimary;
  const secondaryTextColor = isOn ? '#9CA3AF' : theme.textSecondary;

  const statusLabel = isPendingOn
    ? t('lightTurningOn').toUpperCase()
    : isPendingOff
    ? t('lightTurningOff').toUpperCase()
    : !canSendCommands
    ? `${isOn ? t('on').toUpperCase() : t('off').toUpperCase()} • ${t('badgeOfflineShort').toUpperCase()}`
    : isOn
    ? t('on').toUpperCase()
    : t('off').toUpperCase();

  return (
    <Animated.View style={[styles.flexWrapper, { transform: [{ translateX }] }]}>
      <TouchableOpacity
        activeOpacity={0.85}
        onPress={handleToggle}
        style={[
          styles.card,
          isDarkMode ? elevationStyles.cardActiveDark : elevationStyles.cardLight,
          {
            backgroundColor: cardBg,
            borderColor: cardBorder,
            borderWidth: showExternalPulse ? 1.5 : 1,
            opacity: canSendCommands ? 1 : 0.65,
          },
        ]}
      >
        <View style={styles.headerRow}>
          <View
            style={[
              styles.iconWrapper,
              {
                backgroundColor: isOn || isPendingOn
                  ? 'rgba(251, 191, 36, 0.2)'
                  : isDarkMode
                  ? 'rgba(255, 255, 255, 0.05)'
                  : 'rgba(0, 0, 0, 0.04)',
              },
            ]}
          >
            {isOn || isPendingOn ? (
              <AppIcons.LightbulbOn size={26} color="#FFC700" />
            ) : (
              <AppIcons.LightbulbOff size={26} color="#9CA3AF" />
            )}
          </View>

          {/* Animated Switch / Spinner */}
          <View style={styles.actionSlot}>
            {isPending ? (
              <ActivityIndicator size="small" color={isOn || isPendingOn ? '#FFC700' : theme.textPrimary} />
            ) : (
              <View
                style={[
                  styles.switchTrack,
                  {
                    backgroundColor: isOn
                      ? '#FFFFFF'
                      : isDarkMode
                      ? '#334155'
                      : '#D1D5DB',
                  },
                ]}
              >
                <Animated.View
                  style={[
                    styles.switchThumb,
                    {
                      backgroundColor: isOn ? '#111216' : '#FFFFFF',
                      transform: [{ translateX: thumbTranslateX }],
                    },
                  ]}
                />
              </View>
            )}
          </View>
        </View>

        <View style={styles.content}>
          <Text style={[styles.cardTitle, { color: primaryTextColor }]} numberOfLines={1}>
            {t('devLightTitle')}
          </Text>
          <Text style={[styles.cardSub, { color: secondaryTextColor }]} numberOfLines={1}>
            {showExternalPulse ? t('badgeExternalSync') : t('devLightSub')}
          </Text>

          <View style={styles.statusRow}>
            <View
              style={[
                styles.statusPill,
                {
                  backgroundColor: isOn || isPendingOn
                    ? 'rgba(251, 191, 36, 0.2)'
                    : isDarkMode
                    ? 'rgba(255, 255, 255, 0.08)'
                    : 'rgba(0, 0, 0, 0.05)',
                },
              ]}
            >
              <Text
                style={[
                  styles.statusText,
                  { color: isOn || isPendingOn ? '#FBBF24' : secondaryTextColor },
                ]}
                numberOfLines={1}
              >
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
  switchTrack: {
    width: 42,
    height: 24,
    borderRadius: radius.full,
    padding: 2,
    justifyContent: 'center',
  },
  switchThumb: {
    width: 20,
    height: 20,
    borderRadius: 10,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.15,
    shadowRadius: 2,
    elevation: 2,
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
