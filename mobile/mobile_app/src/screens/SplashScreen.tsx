import React, { useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTheme } from '../context/ThemeContext';
import { useI18n } from '../context/I18nContext';
import { useAuth } from '../context/AuthContext';
import { AppIcons } from '../components/common/AppIcons';
import { ModeToggle } from '../components/common/ModeToggle';
import { LanguageToggle } from '../components/common/LanguageToggle';
import { PinEnrollmentForm } from '../components/auth/PinEnrollmentForm';
import { radius, spacing } from '@repo/design-tokens';

/**
 * SplashScreen (Phase 5G — Task G2) entry modes:
 *  - 'enter'  : auth bootstrap still running — legacy hero, button disabled
 *               until the auth state resolves (no unverified fast-tap entry).
 *  - 'enroll' : first run / no PIN configured — PIN setup (4–8 digits, optional
 *               biometric) is REQUIRED before unlocking into the app.
 *  - 'verify' : PIN configured — entering the dashboard requires biometric or
 *               PIN verification via AuthContext.requireUnlock().
 * The persisted `APP_IS_UNLOCKED` boolean no longer bypasses this gate.
 */
export type SplashMode = 'enter' | 'verify' | 'enroll';

interface SplashScreenProps {
  onUnlock: () => void;
  mode?: SplashMode;
  /** Disables the enter button while the auth bootstrap resolves. */
  disabled?: boolean;
}

export const SplashScreen: React.FC<SplashScreenProps> = ({
  onUnlock,
  mode = 'enter',
  disabled = false,
}) => {
  const { theme, isDarkMode } = useTheme();
  const { t } = useI18n();
  const { requireUnlock } = useAuth();
  const [entryFailed, setEntryFailed] = useState(false);

  // Pure monochrome Dark/Light contrast
  const primaryMonochrome = isDarkMode ? '#FFFFFF' : '#111216';
  const oppositeMonochrome = isDarkMode ? '#111216' : '#FFFFFF';
  const secondaryMonochrome = isDarkMode ? '#94A3B8' : '#64748B';
  const subtleBorder = isDarkMode ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.1)';
  const subtleBg = isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)';

  const handleEnter = () => {
    if (disabled || mode !== 'verify') return;
    void requireUnlock().then((unlocked) => {
      if (unlocked) {
        onUnlock();
      } else {
        setEntryFailed(true);
      }
    });
  };

  return (
    <SafeAreaView style={[styles.safeArea, { backgroundColor: theme.appBackground }]}>
      {/* Top Bar with Language & Mode */}
      <View style={styles.topBar}>
        <View style={styles.brandRow}>
          <AppIcons.Microchip size={20} color={primaryMonochrome} />
          <Text style={[styles.brandText, { color: secondaryMonochrome }]}>ESP32 IoT Gateway</Text>
        </View>

        <View style={styles.topActions}>
          <LanguageToggle />
          <ModeToggle />
        </View>
      </View>

      {/* Main Content */}
      <View style={styles.content}>
        {/* Security Badge */}
        <View
          style={[
            styles.badgeWrapper,
            {
              backgroundColor: subtleBg,
              borderColor: subtleBorder,
            },
          ]}
        >
          <View style={[styles.badgeDot, { backgroundColor: primaryMonochrome }]} />
          <Text style={[styles.badgeText, { color: primaryMonochrome }]}>{t('splashBadge')}</Text>
        </View>

        {/* Hero Title */}
        <Text style={[styles.heroTitle, { color: theme.textPrimary }]}>{t('splashTitle')}</Text>
        <Text style={[styles.heroDesc, { color: theme.textSecondary }]}>{t('splashDesc')}</Text>

        {/* First-run enrolment form (mode 'enroll') replaces the free enter button */}
        {mode === 'enroll' ? (
          <View style={styles.enrollSlot}>
            <Text style={[styles.enrollTitle, { color: theme.textPrimary }]}>
              {t('authSetPinTitle')}
            </Text>
            <PinEnrollmentForm onDone={onUnlock} />
          </View>
        ) : null}
      </View>

      {/* Bottom Main Button */}
      {mode !== 'enroll' ? (
        <View style={styles.bottomSlot}>
          {entryFailed ? (
            <Text style={[styles.verifyHint, { color: theme.textSecondary }]}>
              {t('authVerifyDesc')}
            </Text>
          ) : null}
          <TouchableOpacity
            style={[
              styles.enterButton,
              {
                backgroundColor: primaryMonochrome,
                borderColor: primaryMonochrome,
                opacity: disabled ? 0.55 : 1,
              },
            ]}
            onPress={handleEnter}
            disabled={disabled}
            activeOpacity={0.88}
            testID="splashEnterButton"
          >
            <Text style={[styles.enterButtonText, { color: oppositeMonochrome }]}>
              {t('btnEnterDash')}
            </Text>
          </TouchableOpacity>
        </View>
      ) : null}
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    justifyContent: 'space-between',
  },
  topBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingTop: 20,
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  brandText: {
    color: '#94A3B8',
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  topActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  content: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: spacing.xl,
    paddingBottom: spacing.xl,
  },
  badgeWrapper: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.full,
    borderWidth: 1,
    marginBottom: spacing.md,
    gap: 6,
  },
  badgeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
  heroTitle: {
    fontSize: 32,
    fontWeight: '900',
    lineHeight: 40,
    letterSpacing: -0.5,
    marginBottom: spacing.sm,
  },
  heroDesc: {
    fontSize: 15,
    lineHeight: 22,
    fontWeight: '500',
    marginBottom: spacing.xl,
  },
  enrollSlot: {
    gap: spacing.md,
  },
  enrollTitle: {
    fontSize: 20,
    fontWeight: '800',
    textAlign: 'center',
  },
  verifyHint: {
    fontSize: 12,
    fontWeight: '600',
    textAlign: 'center',
    marginBottom: spacing.sm,
  },
  bottomSlot: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.lg,
  },
  enterButton: {
    paddingVertical: 16,
    borderRadius: radius.xl,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.2,
    shadowRadius: 12,
    elevation: 6,
  },
  enterButtonText: {
    fontSize: 16,
    fontWeight: '800',
  },
});
