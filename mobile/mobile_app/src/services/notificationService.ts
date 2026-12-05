/**
 * notificationService — thin, defensive wrapper around `expo-notifications`
 * and `expo-haptics` (Phase 4 — Task 3).
 *
 * Design rules:
 *  - NEVER throw and NEVER leave unhandled promise rejections behind: every
 *    exported entry point catches its own errors and resolves to `false`/void.
 *  - Web fallback: `Platform.OS === 'web'` short-circuits to a clean no-op so
 *    the in-app `InAppNotificationToast` stays the single source of feedback
 *    even when OS notifications / haptics hardware are unavailable or denied.
 */
import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import * as Haptics from 'expo-haptics';

// Register the OS presentation handler defensively (native only). A missing or
// throwing native module must never break app startup.
if (Platform.OS !== 'web' && typeof Notifications?.setNotificationHandler === 'function') {
  try {
    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: false,
        shouldSetBadge: false,
      }),
    });
  } catch (_) {
    // Best-effort only: ignore handler registration failures.
  }
}

export interface LocalNotificationInput {
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

/**
 * Resolves to `true` only when the OS granted notification permissions.
 * Resolves to `false` on web, with a missing native module, or on any error —
 * this promise never rejects.
 */
export async function requestNotificationPermissions(): Promise<boolean> {
  try {
    if (Platform.OS === 'web' || typeof Notifications?.getPermissionsAsync !== 'function') {
      return false;
    }
    const existing = await Notifications.getPermissionsAsync();
    if (existing?.status === 'granted') {
      return true;
    }
    if (typeof Notifications?.requestPermissionsAsync !== 'function') {
      return false;
    }
    const requested = await Notifications.requestPermissionsAsync();
    return requested?.status === 'granted';
  } catch (_) {
    // Permission bridge unavailable (denied, Expo Go, emulator...): degrade
    // gracefully instead of rejecting.
    return false;
  }
}

/**
 * Schedules an immediate local notification. Returns `true` when handed to the
 * OS, `false` on web / permission-denied / error, so callers can keep flowing
 * (the in-app toast always shows regardless of this result).
 */
export async function scheduleLocalNotification(input: LocalNotificationInput): Promise<boolean> {
  try {
    if (Platform.OS === 'web') {
      return false;
    }
    const granted = await requestNotificationPermissions();
    if (!granted) {
      // Permission denied: fall back gracefully (no throw, no unhandled
      // rejection) so the caller's InAppNotificationToast still works.
      return false;
    }
    await Notifications.scheduleNotificationAsync({
      content: {
        title: input.title,
        body: input.body,
        data: input.data ?? {},
      },
      trigger: null,
    });
    return true;
  } catch (_) {
    return false;
  }
}

export type HapticFeedbackKind = 'light' | 'medium' | 'heavy' | 'success' | 'warning' | 'error';

/**
 * Fires a haptic pattern for the given kind; silently resolves on web or when
 * the device lacks a haptics module so UI actions are never interrupted.
 */
export async function triggerHapticFeedback(kind?: HapticFeedbackKind): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      return;
    }
    if (kind === 'success' || kind === 'warning' || kind === 'error') {
      const notificationType =
        kind === 'success'
          ? Haptics.NotificationFeedbackType.Success
          : kind === 'warning'
            ? Haptics.NotificationFeedbackType.Warning
            : Haptics.NotificationFeedbackType.Error;
      await Haptics.notificationAsync(notificationType);
      return;
    }
    const impactStyle =
      kind === 'heavy'
        ? Haptics.ImpactFeedbackStyle.Heavy
        : kind === 'medium'
          ? Haptics.ImpactFeedbackStyle.Medium
          : Haptics.ImpactFeedbackStyle.Light;
    await Haptics.impactAsync(impactStyle);
  } catch (_) {
    // Haptics unavailable: keep the UI action flowing.
  }
}
