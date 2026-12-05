import React, { useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Modal,
  TouchableOpacity,
  TouchableWithoutFeedback,
  TextInput,
} from 'react-native';
import { useTheme } from '../../context/ThemeContext';
import { useI18n } from '../../context/I18nContext';
import { useMqttCommand } from '../../hooks/useMqttCommand';
import { AppIcons } from './AppIcons';
import { parseVoiceCommand, VoiceParseResult } from '../../services/voiceCommandParser';
import { triggerHapticFeedback } from '../../services/notificationService';
import { radius, spacing } from '@repo/design-tokens';

interface VoiceCommandModalProps {
  visible: boolean;
  onClose: () => void;
}

/** Minimal structural type for the browser Web Speech API recognizer. */
interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  start: () => void;
  stop: () => void;
  onresult: ((event: { results?: { transcript?: string }[][] }) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

/**
 * Detects the browser Web Speech API (SpeechRecognition / webkitSpeechRecognition).
 * Returns null on Android/Expo Go/headless environments without the API so the
 * UI can gracefully fall back to typed phrase input — no external native
 * speech dependency required.
 */
function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/** Quick sample phrases (kept literal so both languages see real commands). */
const SAMPLE_PHRASES = ['Bật đèn', 'Tắt đèn', 'Đóng cửa', 'Mở cửa'] as const;

type MatchedVoiceResult = Extract<VoiceParseResult, { matched: true }>;

/**
 * Voice command modal (Phase 4 - Task 5).
 *
 * Accepts dictated (Web Speech API when available) or typed phrases, parses
 * them with `parseVoiceCommand` and dispatches via `useMqttCommand`:
 * - LIGHT ON/OFF and DOOR CLOSE publish immediately.
 * - DOOR OPEN NEVER publishes until the explicit confirm button is pressed,
 *   so ambient audio or accidental speech cannot unlock the door.
 * - Unrecognized input shows an inline hint and never touches MQTT.
 */
export const VoiceCommandModal: React.FC<VoiceCommandModalProps> = ({ visible, onClose }) => {
  const { sendLightCommand, sendDoorCommand } = useMqttCommand();
  const { theme, isDarkMode } = useTheme();
  const { t, currentLang } = useI18n();

  const [transcript, setTranscript] = useState('');
  const [pendingDoor, setPendingDoor] = useState<MatchedVoiceResult | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; isError: boolean } | null>(null);
  const [speechSupported, setSpeechSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);

  // Reset the modal state whenever it is dismissed so reopening starts clean.
  useEffect(() => {
    if (!visible) {
      setTranscript('');
      setPendingDoor(null);
      setFeedback(null);
      setListening(false);
    }
  }, [visible]);

  // Web Speech API detection per platform + clean teardown of any active
  // recognition session when the modal closes.
  useEffect(() => {
    if (!visible) return;
    setSpeechSupported(getSpeechRecognitionCtor() !== null);
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch (_) {
        // Recognition already ended — nothing to tear down.
      }
      recognitionRef.current = null;
    };
  }, [visible]);

  const handleListen = () => {
    const RecognitionCtor = getSpeechRecognitionCtor();
    if (!RecognitionCtor) return;
    try {
      const recognition = new RecognitionCtor();
      recognition.lang = currentLang === 'vi' ? 'vi-VN' : 'en-US';
      recognition.interimResults = false;
      recognition.maxAlternatives = 1;
      recognition.onresult = (event) => {
        const dictated = event?.results?.[0]?.[0]?.transcript ?? '';
        if (dictated) setTranscript(dictated);
      };
      recognition.onend = () => setListening(false);
      recognition.onerror = () => setListening(false);
      recognitionRef.current = recognition;
      setListening(true);
      void triggerHapticFeedback('light');
      recognition.start();
    } catch (_) {
      setListening(false);
    }
  };

  const handleDispatchResult = (result: { success: boolean; error?: string }) => {
    if (result.success) {
      setFeedback({ text: t('voiceDispatched'), isError: false });
    } else {
      // Keep the offline guard / jam / pending errors from useMqttCommand.
      setFeedback({ text: result.error ?? t('voiceUnrecognized'), isError: true });
    }
  };

  const handleSubmit = () => {
    const result = parseVoiceCommand(transcript);
    if (!result.matched) {
      // Never publish on empty/unrecognized/ambiguous input.
      setPendingDoor(null);
      setFeedback({ text: t('voiceUnrecognized'), isError: true });
      return;
    }
    setFeedback(null);
    if (result.requiresConfirmation) {
      // SECURITY: DOOR OPEN is staged — nothing is published until the
      // explicit confirm button below is pressed.
      setPendingDoor(result);
      return;
    }
    switch (result.intentKey) {
      case 'LIGHT_ON':
        void sendLightCommand('ON').then(handleDispatchResult);
        break;
      case 'LIGHT_OFF':
        void sendLightCommand('OFF').then(handleDispatchResult);
        break;
      case 'DOOR_CLOSE':
        void sendDoorCommand('CLOSE').then(handleDispatchResult);
        break;
      case 'DOOR_OPEN':
      default:
        // requiresConfirmation handles DOOR OPEN; unreachable here.
        setPendingDoor(result);
        break;
    }
  };

  const handleConfirmDoorOpen = () => {
    if (pendingDoor?.intentKey !== 'DOOR_OPEN') return;
    setPendingDoor(null);
    void sendDoorCommand('OPEN').then(handleDispatchResult);
  };

  const handleCancelDoor = () => {
    // Abort: clear the staged command without publishing anything.
    setPendingDoor(null);
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <TouchableWithoutFeedback onPress={onClose}>
        <View style={styles.backdrop}>
          <TouchableWithoutFeedback>
            <View
              style={[
                styles.modalCard,
                {
                  backgroundColor: theme.surfaceCard,
                  borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.05)',
                },
              ]}
            >
              <View style={styles.header}>
                <Text style={[styles.title, { color: theme.textPrimary }]}>
                  {t('voiceCommandTitle')}
                </Text>
                <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
                  <AppIcons.Close size={20} color={theme.textSecondary} />
                </TouchableOpacity>
              </View>

              {speechSupported ? (
                <TouchableOpacity
                  testID="voice-listen-btn"
                  style={[
                    styles.micBtn,
                    {
                      backgroundColor: isDarkMode
                        ? 'rgba(255, 255, 255, 0.06)'
                        : 'rgba(0, 0, 0, 0.04)',
                      borderColor: listening ? '#EF4444' : 'transparent',
                    },
                  ]}
                  onPress={handleListen}
                  activeOpacity={0.7}
                >
                  <AppIcons.Mic size={20} color={listening ? '#EF4444' : theme.textPrimary} />
                  <Text style={[styles.micBtnText, { color: theme.textPrimary }]}>
                    {listening ? t('voiceListening') : t('voiceTapToSpeak')}
                  </Text>
                </TouchableOpacity>
              ) : (
                <Text style={[styles.speechFallback, { color: theme.textMuted }]}>
                  {t('voiceSpeechUnavailable')}
                </Text>
              )}

              <TextInput
                testID="voice-input"
                style={[
                  styles.input,
                  {
                    backgroundColor: isDarkMode ? 'rgba(0, 0, 0, 0.3)' : '#F3F4F6',
                    color: theme.textPrimary,
                    borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.08)',
                  },
                ]}
                value={transcript}
                onChangeText={setTranscript}
                placeholder={t('voiceInputPlaceholder')}
                placeholderTextColor={theme.textMuted}
                onSubmitEditing={handleSubmit}
              />

              <View style={styles.chipsRow}>
                {SAMPLE_PHRASES.map((phrase) => (
                  <TouchableOpacity
                    key={phrase}
                    testID={`voice-chip-${phrase}`}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: isDarkMode
                          ? 'rgba(255, 255, 255, 0.06)'
                          : 'rgba(0, 0, 0, 0.04)',
                      },
                    ]}
                    onPress={() => setTranscript(phrase)}
                    activeOpacity={0.7}
                  >
                    <Text style={[styles.chipText, { color: theme.textSecondary }]}>{phrase}</Text>
                  </TouchableOpacity>
                ))}
              </View>

              {pendingDoor && (
                <View
                  testID="voice-confirm-panel"
                  style={[
                    styles.confirmPanel,
                    {
                      backgroundColor: isDarkMode
                        ? 'rgba(239, 68, 68, 0.12)'
                        : 'rgba(239, 68, 68, 0.08)',
                      borderColor: isDarkMode
                        ? 'rgba(248, 113, 113, 0.4)'
                        : 'rgba(239, 68, 68, 0.35)',
                    },
                  ]}
                >
                  <View style={styles.confirmHeader}>
                    <AppIcons.ShieldAlert size={18} color="#EF4444" />
                    <Text style={[styles.confirmTitle, { color: theme.textPrimary }]}>
                      {t('voiceDoorConfirmTitle')}
                    </Text>
                  </View>
                  <Text style={[styles.confirmDesc, { color: theme.textSecondary }]}>
                    {t('voiceDoorConfirmDesc')}
                  </Text>
                  <View style={styles.confirmActions}>
                    <TouchableOpacity
                      testID="voice-cancel-btn"
                      style={[
                        styles.cancelBtn,
                        {
                          backgroundColor: isDarkMode
                            ? 'rgba(255, 255, 255, 0.08)'
                            : 'rgba(0, 0, 0, 0.05)',
                        },
                      ]}
                      onPress={handleCancelDoor}
                      activeOpacity={0.7}
                    >
                      <Text style={[styles.cancelText, { color: theme.textSecondary }]}>
                        {t('btnCancel')}
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      testID="voice-confirm-btn"
                      style={styles.confirmBtn}
                      onPress={handleConfirmDoorOpen}
                      activeOpacity={0.7}
                    >
                      <Text style={styles.confirmText}>{t('voiceConfirmBtn')}</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              )}

              {feedback && (
                <Text
                  testID="voice-feedback"
                  style={[
                    styles.feedback,
                    { color: feedback.isError ? '#EF4444' : isDarkMode ? '#4ADE80' : '#22C55E' },
                  ]}
                >
                  {feedback.text}
                </Text>
              )}

              <TouchableOpacity
                testID="voice-submit-btn"
                style={styles.submitBtn}
                onPress={handleSubmit}
                activeOpacity={0.7}
              >
                <Text style={styles.submitText}>{t('voiceSubmitBtn')}</Text>
              </TouchableOpacity>
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    justifyContent: 'flex-end',
  },
  modalCard: {
    borderTopLeftRadius: radius.xxl,
    borderTopRightRadius: radius.xxl,
    padding: spacing.lg,
    paddingBottom: spacing.xl + 10,
    borderWidth: 1,
    gap: spacing.md,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  title: {
    fontSize: 18,
    fontWeight: '800',
  },
  closeBtn: {
    padding: 6,
  },
  micBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm + 2,
    borderRadius: radius.lg,
    borderWidth: 1,
  },
  micBtnText: {
    fontSize: 14,
    fontWeight: '600',
  },
  speechFallback: {
    fontSize: 12,
    textAlign: 'center',
  },
  input: {
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    fontSize: 14,
  },
  chipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  chip: {
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.full,
  },
  chipText: {
    fontSize: 12,
    fontWeight: '600',
  },
  confirmPanel: {
    borderRadius: radius.lg,
    borderWidth: 1,
    padding: spacing.md,
    gap: spacing.sm,
  },
  confirmHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  confirmTitle: {
    fontSize: 14,
    fontWeight: '800',
  },
  confirmDesc: {
    fontSize: 12,
  },
  confirmActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  cancelBtn: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
  },
  cancelText: {
    fontSize: 13,
    fontWeight: '600',
  },
  confirmBtn: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: '#EF4444',
  },
  confirmText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#FFFFFF',
  },
  feedback: {
    fontSize: 12,
    fontWeight: '600',
  },
  submitBtn: {
    alignItems: 'center',
    paddingVertical: spacing.md,
    borderRadius: radius.lg,
    backgroundColor: '#FFC700',
  },
  submitText: {
    fontSize: 15,
    fontWeight: '800',
    color: '#111216',
  },
});
