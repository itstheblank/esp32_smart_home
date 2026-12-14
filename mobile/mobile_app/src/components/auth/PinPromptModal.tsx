/**
 * PinPromptModal (Phase 5G — Task G2): global PIN verification sheet owned by
 * AuthProvider. Rendered whenever `requireUnlock()` falls back to PIN entry.
 * Shows the live lockout countdown and refuses submissions while locked.
 */
import React, { useEffect, useState } from 'react';
import { Modal, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useTheme } from '../../context/ThemeContext';
import { useI18n } from '../../context/I18nContext';
import { useAuth } from '../../context/AuthContext';
import { remainingLockoutMs } from '../../services/unlockGate';
import { radius, spacing } from '@repo/design-tokens';

export const PinPromptModal: React.FC = () => {
  const { theme } = useTheme();
  const { t } = useI18n();
  const { pinPromptVisible, verifyPin, closePinPrompt, lockout, lastVerifyFailed } = useAuth();
  const [pinInput, setPinInput] = useState('');
  // Ticker recomputed inside effects/intervals only (never during render).
  const [nowMs, setNowMs] = useState(0);

  useEffect(() => {
    if (!pinPromptVisible) return;
    setNowMs(Date.now());
    const ticker = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(ticker);
  }, [pinPromptVisible]);

  const lockedMs = pinPromptVisible ? remainingLockoutMs(lockout, nowMs) : 0;
  const locked = lockedMs > 0;

  const handleSubmit = () => {
    if (locked || pinInput.length === 0) return;
    void verifyPin(pinInput).finally(() => setPinInput(''));
  };

  return (
    <Modal visible={pinPromptVisible} transparent animationType="fade" testID="pinPromptModal">
      <View style={[styles.backdrop, { backgroundColor: 'rgba(0,0,0,0.55)' }]}>
        <View style={[styles.sheet, { backgroundColor: theme.surfaceCard }]}>
          <Text style={[styles.title, { color: theme.textPrimary }]}>{t('authVerifyTitle')}</Text>
          <Text style={[styles.desc, { color: theme.textSecondary }]}>{t('authVerifyDesc')}</Text>

          <TextInput
            style={[
              styles.pinInput,
              { borderColor: theme.textSecondary, color: theme.textPrimary },
            ]}
            value={pinInput}
            onChangeText={(v) => setPinInput(v.replace(/[^0-9]/g, ''))}
            placeholder={t('authPinPromptPlaceholder')}
            placeholderTextColor={theme.textSecondary}
            secureTextEntry
            keyboardType="number-pad"
            maxLength={8}
            editable={!locked}
            testID="pinPromptInput"
          />

          {locked ? (
            <Text style={[styles.error, { color: '#EF4444' }]}>
              {t('authLockedOut', { sec: Math.ceil(lockedMs / 1000) })}
            </Text>
          ) : lastVerifyFailed ? (
            <Text style={[styles.error, { color: '#EF4444' }]}>{t('authPinWrong')}</Text>
          ) : null}

          <View style={styles.actions}>
            <TouchableOpacity
              style={[styles.btn, styles.btnGhost, { borderColor: theme.textSecondary }]}
              onPress={closePinPrompt}
              activeOpacity={0.8}
              testID="pinPromptCancel"
            >
              <Text style={[styles.btnGhostText, { color: theme.textSecondary }]}>
                {t('authBtnCancel')}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[
                styles.btn,
                styles.btnPrimary,
                {
                  backgroundColor:
                    locked || pinInput.length === 0 ? theme.textSecondary : theme.textPrimary,
                },
              ]}
              onPress={handleSubmit}
              disabled={locked || pinInput.length === 0}
              activeOpacity={0.8}
              testID="pinPromptSubmit"
            >
              <Text style={[styles.btnPrimaryText, { color: theme.surfaceCard }]}>
                {t('authBtnUnlock')}
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.lg,
  },
  sheet: {
    width: '100%',
    maxWidth: 360,
    borderRadius: radius.xl,
    padding: spacing.lg,
  },
  title: {
    fontSize: 18,
    fontWeight: '800',
    marginBottom: spacing.xs,
  },
  desc: {
    fontSize: 13,
    fontWeight: '500',
    marginBottom: spacing.md,
  },
  pinInput: {
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    fontSize: 20,
    letterSpacing: 8,
    textAlign: 'center',
    marginBottom: spacing.sm,
  },
  error: {
    fontSize: 12,
    fontWeight: '700',
    marginBottom: spacing.sm,
  },
  actions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  btn: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: radius.lg,
    alignItems: 'center',
  },
  btnGhost: {
    borderWidth: 1,
  },
  btnGhostText: {
    fontSize: 14,
    fontWeight: '700',
  },
  btnPrimary: {},
  btnPrimaryText: {
    fontSize: 14,
    fontWeight: '800',
  },
});
