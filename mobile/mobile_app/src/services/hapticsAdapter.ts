import { Platform } from 'react-native';
import * as Haptics from 'expo-haptics';
import type { HapticPattern, HapticsPort } from './feedbackEngine';

const WEB_VIBRATE_PATTERNS: Record<HapticPattern, number | number[]> = {
  selection: 10,
  impactLight: 16,
  impactMedium: 26,
  impactHeavy: 38,
  notificationSuccess: [16, 36, 20],
  notificationWarning: [32, 48, 32],
  notificationError: [48, 38, 48, 38, 72],
};

/**
 * Cross-platform Haptics edge adapter:
 * - iOS / Android: `expo-haptics` tactile engine
 * - Mobile Web (Android Chrome): `navigator.vibrate` graceful fallback
 * - Desktop Web / Node test runtime: safe no-op
 */
export function createHapticsAdapter(): HapticsPort {
  return {
    trigger(pattern: HapticPattern): void {
      if (Platform.OS === 'web') {
        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
          try {
            navigator.vibrate(WEB_VIBRATE_PATTERNS[pattern]);
          } catch {
            // Browser blocked vibration before gesture or unsupported platform
          }
        }
        return;
      }

      switch (pattern) {
        case 'selection':
          void Haptics.selectionAsync();
          break;
        case 'impactLight':
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          break;
        case 'impactMedium':
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
          break;
        case 'impactHeavy':
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
          break;
        case 'notificationSuccess':
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          break;
        case 'notificationWarning':
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
          break;
        case 'notificationError':
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
          break;
      }
    },
  };
}
