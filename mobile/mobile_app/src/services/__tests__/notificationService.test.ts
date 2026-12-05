import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import * as Haptics from 'expo-haptics';
import {
  requestNotificationPermissions,
  scheduleLocalNotification,
  triggerHapticFeedback,
} from '../notificationService';

/**
 * The setup.ts mock replaces the native bridges with controllable vi.fn()s.
 * `Platform.OS` is a plain object in the mocked react-native, so tests can
 * flip it between 'web' and 'ios' to exercise both delivery paths.
 */
type MockOS = 'web' | 'ios' | 'android';
const setPlatform = (os: MockOS) => {
  (Platform as unknown as { OS: MockOS }).OS = os;
};

type PermissionResult = Awaited<ReturnType<typeof Notifications.getPermissionsAsync>>;

function permissions(status: 'granted' | 'denied' | 'undetermined'): PermissionResult {
  return {
    granted: status === 'granted',
    canAskAgain: status !== 'denied',
    expires: 'never',
    status,
  } as PermissionResult;
}

const mockedGetPermissions = vi.mocked(Notifications.getPermissionsAsync);
const mockedRequestPermissions = vi.mocked(Notifications.requestPermissionsAsync);
const mockedSchedule = vi.mocked(Notifications.scheduleNotificationAsync);
const mockedNotificationAsync = vi.mocked(Haptics.notificationAsync);
const mockedImpactAsync = vi.mocked(Haptics.impactAsync);

describe('notificationService — defensive expo-notifications / expo-haptics wrapper', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setPlatform('ios');
    mockedGetPermissions.mockResolvedValue(permissions('granted'));
    mockedRequestPermissions.mockResolvedValue(permissions('granted'));
    mockedSchedule.mockResolvedValue('notification-id');
  });

  afterEach(() => {
    setPlatform('web');
  });

  describe('requestNotificationPermissions', () => {
    it('returns true without re-prompting when permissions are already granted', async () => {
      mockedGetPermissions.mockResolvedValue(permissions('granted'));

      await expect(requestNotificationPermissions()).resolves.toBe(true);
      expect(mockedGetPermissions).toHaveBeenCalledTimes(1);
      expect(mockedRequestPermissions).not.toHaveBeenCalled();
    });

    it('prompts the OS when undetermined and returns the request outcome', async () => {
      mockedGetPermissions.mockResolvedValue(permissions('undetermined'));
      mockedRequestPermissions.mockResolvedValue(permissions('granted'));
      await expect(requestNotificationPermissions()).resolves.toBe(true);

      mockedRequestPermissions.mockResolvedValue(permissions('denied'));
      await expect(requestNotificationPermissions()).resolves.toBe(false);
    });

    it('returns false on permission denial without throwing', async () => {
      mockedGetPermissions.mockResolvedValue(permissions('denied'));
      mockedRequestPermissions.mockResolvedValue(permissions('denied'));

      await expect(requestNotificationPermissions()).resolves.toBe(false);
      expect(mockedRequestPermissions).toHaveBeenCalledTimes(1);
    });

    it('swallows native bridge errors and resolves false (never rejects)', async () => {
      mockedGetPermissions.mockRejectedValue(new Error('native module crashed'));

      await expect(requestNotificationPermissions()).resolves.toBe(false);
    });

    it('falls back cleanly on web without touching the native bridge', async () => {
      setPlatform('web');

      await expect(requestNotificationPermissions()).resolves.toBe(false);
      expect(mockedGetPermissions).not.toHaveBeenCalled();
      expect(mockedRequestPermissions).not.toHaveBeenCalled();
    });
  });

  describe('scheduleLocalNotification', () => {
    it('schedules an immediate notification with content + data and returns true', async () => {
      const result = await scheduleLocalNotification({
        title: 'Cửa Chưa Đóng Quá Lâu',
        body: 'Vui lòng kiểm tra và đóng cửa!',
        data: { prefKey: 'doorOpen', type: 'warning' },
      });

      expect(result).toBe(true);
      expect(mockedSchedule).toHaveBeenCalledWith({
        content: {
          title: 'Cửa Chưa Đóng Quá Lâu',
          body: 'Vui lòng kiểm tra và đóng cửa!',
          data: { prefKey: 'doorOpen', type: 'warning' },
        },
        trigger: null,
      });
    });

    it('defaults missing data to an empty object', async () => {
      await scheduleLocalNotification({ title: 'Test', body: 'Body' });

      expect(mockedSchedule).toHaveBeenCalledWith({
        content: { title: 'Test', body: 'Body', data: {} },
        trigger: null,
      });
    });

    it('returns false without scheduling when permissions are denied (graceful fallback)', async () => {
      mockedGetPermissions.mockResolvedValue(permissions('denied'));
      mockedRequestPermissions.mockResolvedValue(permissions('denied'));

      await expect(scheduleLocalNotification({ title: 'x', body: 'y' })).resolves.toBe(false);
      expect(mockedSchedule).not.toHaveBeenCalled();
    });

    it('returns false when the scheduler throws (no unhandled rejection)', async () => {
      mockedSchedule.mockRejectedValue(new Error('scheduler exploded'));

      await expect(scheduleLocalNotification({ title: 'x', body: 'y' })).resolves.toBe(false);
    });

    it('returns false on web without touching the bridge', async () => {
      setPlatform('web');

      await expect(scheduleLocalNotification({ title: 'x', body: 'y' })).resolves.toBe(false);
      expect(mockedGetPermissions).not.toHaveBeenCalled();
      expect(mockedSchedule).not.toHaveBeenCalled();
    });
  });

  describe('triggerHapticFeedback', () => {
    it('maps success / warning / error to notification patterns on native', async () => {
      await triggerHapticFeedback('success');
      await triggerHapticFeedback('warning');
      await triggerHapticFeedback('error');

      expect(mockedNotificationAsync).toHaveBeenNthCalledWith(
        1,
        Haptics.NotificationFeedbackType.Success
      );
      expect(mockedNotificationAsync).toHaveBeenNthCalledWith(
        2,
        Haptics.NotificationFeedbackType.Warning
      );
      expect(mockedNotificationAsync).toHaveBeenNthCalledWith(
        3,
        Haptics.NotificationFeedbackType.Error
      );
      expect(mockedImpactAsync).not.toHaveBeenCalled();
    });

    it('maps light / medium / heavy (and the default) to impact styles on native', async () => {
      await triggerHapticFeedback('light');
      await triggerHapticFeedback('medium');
      await triggerHapticFeedback('heavy');
      await triggerHapticFeedback(); // no kind → light tap fallback

      expect(mockedImpactAsync).toHaveBeenNthCalledWith(1, Haptics.ImpactFeedbackStyle.Light);
      expect(mockedImpactAsync).toHaveBeenNthCalledWith(2, Haptics.ImpactFeedbackStyle.Medium);
      expect(mockedImpactAsync).toHaveBeenNthCalledWith(3, Haptics.ImpactFeedbackStyle.Heavy);
      expect(mockedImpactAsync).toHaveBeenNthCalledWith(4, Haptics.ImpactFeedbackStyle.Light);
      expect(mockedNotificationAsync).not.toHaveBeenCalled();
    });

    it('never rejects when the haptics hardware errors out', async () => {
      mockedNotificationAsync.mockRejectedValue(new Error('no haptics hardware'));
      mockedImpactAsync.mockRejectedValue(new Error('no haptics hardware'));

      await expect(triggerHapticFeedback('error')).resolves.toBeUndefined();
      await expect(triggerHapticFeedback('heavy')).resolves.toBeUndefined();
    });

    it('is a clean no-op on web', async () => {
      setPlatform('web');

      await triggerHapticFeedback('success');
      await triggerHapticFeedback('medium');

      expect(mockedNotificationAsync).not.toHaveBeenCalled();
      expect(mockedImpactAsync).not.toHaveBeenCalled();
    });
  });
});
