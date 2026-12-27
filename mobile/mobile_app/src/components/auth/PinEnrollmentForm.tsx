/**
 * PinEnrollmentForm (Phase 5G — Task G2; Phase G H2): 4–8 digit PIN setup +
 * optional biometric enrolment. Used by SplashScreen (first run) and
 * SettingsScreen (change PIN). Validation SSOT is @repo/validators PinSchema;
 * the plaintext PIN only lives in local component state until
 * AuthContext.setPin (first enrolment) or AuthContext.changePin (change mode —
 * requires the CURRENT PIN) stores the stretched hash in SecureStore, then it
 * is cleared from memory.
 */
import React, { useEffect, useState } from 'react';
import { StyleSheet, Switch, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { PinSchema, isWeakPin } from '@repo/validators';
import { useTheme } from '../../context/ThemeContext';
import { useI18n } from '../../context/I18nContext';
import { useAuth } from '../../context/AuthContext';
import { remainingLockoutMs } from '../../services/unlockGate';
import { radius, spacing } from '@repo/design-tokens';

export const PinEnrollmentForm: React.FC<{
  onDone: (enrolled: boolean) => void;
  /** 'change' requires verifying the current PIN before the new one is stored (Phase G H2). */
  mode?: 'enroll' | 'change';
}> = ({ onDone, mode = 'enroll' }) => {
  const { theme } = useTheme();
  const { t } = useI18n();
  const { setPin, changePin, biometricAvailable, biometricEnabled, setBiometricEnabled, lockout } =
    useAuth();
  const isChange = mode === 'change';

  const [currentPin, setCurrentPin] = useState('');
  const [pin, setPinValue] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isChange || lockout.lockedUntilMs <= Date.now()) return;
    setNowMs(Date.now());
    const ticker = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(ticker);
  }, [isChange, lockout.lockedUntilMs]);

  const lockedMs = isChange ? remainingLockoutMs(lockout, nowMs) : 0;
  const locked = lockedMs > 0;

  const handleSave = () => {
    if (submitting || locked) return;
    if (isChange && !PinSchema.safeParse(currentPin).success) {
      setError(t('authPinWrong'));
      return;
    }
    if (!PinSchema.safeParse(pin).success) {
      setError(t('authPinInvalid'));
      return;
    }
    if (isWeakPin(pin)) {
      setError(t('authPinWeak'));
      return;
    }
    if (pin !== confirm) {
      setError(t('authPinMismatch'));
      return;
    }
    setError(null);
    setSubmitting(true);
    const operation = isChange ? changePin(currentPin, pin) : setPin(pin);
    void operation
      .then((ok) => {
        if (!ok) {
          setError(isChange ? t('authPinChangeFailed') : t('authPinInvalid'));
          return;
        }
        setCurrentPin('');
        setPinValue('');
        setConfirm('');
        onDone(true);
      })
      .finally(() => setSubmitting(false));
  };

  return (
    <View style={styles.form}>
      <Text style={[styles.desc, { color: theme.textSecondary }]}>
        {isChange ? t('authPinChangeDesc') : t('authSetPinDesc')}
      </Text>

      {isChange ? (
        <TextInput
          style={[styles.input, { borderColor: theme.textSecondary, color: theme.textPrimary }]}
          value={currentPin}
          onChangeText={(v) => setCurrentPin(v.replace(/[^0-9]/g, ''))}
          placeholder={t('authPinCurrentInputLabel')}
          placeholderTextColor={theme.textSecondary}
          secureTextEntry
          keyboardType="number-pad"
          maxLength={8}
          testID="pinEnrollCurrent"
        />
      ) : null}

      <TextInput
        style={[styles.input, { borderColor: theme.textSecondary, color: theme.textPrimary }]}
        value={pin}
        onChangeText={(v) => setPinValue(v.replace(/[^0-9]/g, ''))}
        placeholder={t('authPinInputLabel')}
        placeholderTextColor={theme.textSecondary}
        secureTextEntry
        keyboardType="number-pad"
        maxLength={8}
        testID="pinEnrollInput"
      />
      <TextInput
        style={[styles.input, { borderColor: theme.textSecondary, color: theme.textPrimary }]}
        value={confirm}
        onChangeText={(v) => setConfirm(v.replace(/[^0-9]/g, ''))}
        placeholder={t('authPinConfirmLabel')}
        placeholderTextColor={theme.textSecondary}
        secureTextEntry
        keyboardType="number-pad"
        maxLength={8}
        testID="pinEnrollConfirm"
      />

      {locked ? (
        <Text style={[styles.error, { color: '#EF4444' }]}>
          {t('authLockedOut', { sec: Math.ceil(lockedMs / 1000) })}
        </Text>
      ) : error ? (
        <Text style={[styles.error, { color: '#EF4444' }]}>{error}</Text>
      ) : null}

      {biometricAvailable ? (
        <View style={styles.bioRow}>
          <View style={styles.bioTexts}>
            <Text style={[styles.bioTitle, { color: theme.textPrimary }]}>
              {t('authBiometricTitle')}
            </Text>
            <Text style={[styles.bioSub, { color: theme.textSecondary }]}>
              {t('authBiometricSub')}
            </Text>
          </View>
          <Switch
            value={biometricEnabled}
            onValueChange={setBiometricEnabled}
            testID="pinEnrollBiometric"
          />
        </View>
      ) : null}

      <TouchableOpacity
        style={[
          styles.saveBtn,
          {
            backgroundColor:
              pin.length === 0 || submitting ? theme.textSecondary : theme.textPrimary,
          },
        ]}
        onPress={handleSave}
        disabled={locked || pin.length === 0 || submitting}
        activeOpacity={0.85}
        testID="pinEnrollSave"
      >
        <Text style={[styles.saveText, { color: theme.surfaceCard }]}>{t('authBtnSavePin')}</Text>
      </TouchableOpacity>
    </View>
  );
};

const styles = StyleSheet.create({
  form: {
    width: '100%',
    gap: spacing.sm,
  },
  desc: {
    fontSize: 13,
    fontWeight: '500',
    textAlign: 'center',
  },
  input: {
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    fontSize: 20,
    letterSpacing: 8,
    textAlign: 'center',
  },
  error: {
    fontSize: 12,
    fontWeight: '700',
    textAlign: 'center',
  },
  bioRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  bioTexts: {
    flex: 1,
  },
  bioTitle: {
    fontSize: 13,
    fontWeight: '700',
  },
  bioSub: {
    fontSize: 11,
    fontWeight: '500',
  },
  saveBtn: {
    paddingVertical: 14,
    borderRadius: radius.lg,
    alignItems: 'center',
  },
  saveText: {
    fontSize: 15,
    fontWeight: '800',
  },
});
