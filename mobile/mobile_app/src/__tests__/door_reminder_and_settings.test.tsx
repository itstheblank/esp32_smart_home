// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React, { useEffect } from 'react';
import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/react';
import { ThemeProvider } from '../context/ThemeContext';
import { I18nProvider } from '../context/I18nContext';
import { MqttProvider, useMqtt } from '../context/MqttContext';
import { DeviceProvider, useDevice } from '../context/DeviceContext';
import { LogProvider } from '../context/LogContext';
import { MainApp, DOOR_OPEN_REMINDER_MS } from '../AppRoot';
import { SettingsScreen } from '../screens/SettingsScreen';
import { MQTT_TOPICS } from '@repo/contracts';
import { pahoMock } from './pahoMock';
import { scheduleLocalNotification, triggerHapticFeedback } from '../services/notificationService';

vi.mock('paho-mqtt', async () => {
  const { MockPahoClient, MockPahoMessage } = await import('./pahoMock');
  return { default: { Client: MockPahoClient, Message: MockPahoMessage } };
});

// Observe (not replace) the notification/haptics side-effects so the tests can
// assert the exact payloads AppRoot/SettingsScreen hand to the service.
vi.mock('../services/notificationService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/notificationService')>()),
  scheduleLocalNotification: vi.fn(async () => false),
  triggerHapticFeedback: vi.fn(async () => undefined),
}));

// The server history sync must never hit the real network in tests.
const fetchMock = vi.fn(async () => ({
  ok: true,
  status: 200,
  text: async () => '[]',
}));

let mqttControls: { connect: (host: string) => void } | null = null;
let deviceControls: { resolveSecurityAlert: () => void } | null = null;

function MqttHarness() {
  const { connect } = useMqtt();
  useEffect(() => {
    mqttControls = { connect };
  }, [connect]);
  return null;
}

function DeviceHarness() {
  const { resolveSecurityAlert } = useDevice();
  useEffect(() => {
    deviceControls = { resolveSecurityAlert };
  }, [resolveSecurityAlert]);
  return null;
}

function TestWrapper({ children }: { children: React.ReactNode }) {
  return (
    <ThemeProvider>
      <I18nProvider>
        <MqttProvider>
          <DeviceProvider>
            <LogProvider>
              <MqttHarness />
              <DeviceHarness />
              {children}
            </LogProvider>
          </DeviceProvider>
        </MqttProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

function renderMainApp() {
  return render(
    <TestWrapper>
      <MainApp />
    </TestWrapper>
  );
}

function renderSettingsScreen(props: Parameters<typeof SettingsScreen>[0] = {}) {
  return render(
    <TestWrapper>
      <SettingsScreen {...props} />
    </TestWrapper>
  );
}

function receiveLog(payload: Record<string, unknown>) {
  pahoMock.lastClient().receiveMessage(MQTT_TOPICS.LOGS, JSON.stringify(payload));
}

function openDoorViaBroker() {
  receiveLog({ device: 'DOOR', id: 1, action: 'OPEN', success: true, data: {} });
}

const NOTIF_TOGGLE_KEYS = [
  'doorToggle',
  'lightToggle',
  'securityAck',
  'brokerStatus',
  'deniedAlert',
  'doorOpen',
  'motionAlert',
  'lwtAlert',
] as const;

describe('AppRoot — 60s Door-Open Reminder & notification wiring (Phase 4 Task 3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    pahoMock.reset('success');
    window.localStorage.clear();
    window.localStorage.setItem('APP_IS_UNLOCKED', 'true');
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    pahoMock.reset();
    mqttControls = null;
    deviceControls = null;
  });

  async function renderConnectedAndOpenDoor() {
    renderMainApp();
    act(() => {
      mqttControls!.connect('192.0.2.10');
    });
    act(() => {
      openDoorViaBroker();
    });
    // Flush the async context updates (AsyncStorage prefs, server history sync)
    // inside act so no state update lands outside of it.
    await act(async () => {
      await Promise.resolve();
    });
  }

  it('exports the 60s reminder constant and fires the reminder after the door stays OPEN', async () => {
    expect(DOOR_OPEN_REMINDER_MS).toBe(60_000);
    await renderConnectedAndOpenDoor();

    // Just before the deadline: no reminder yet
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DOOR_OPEN_REMINDER_MS - 1);
    });
    expect(screen.queryByText('Cửa Chưa Đóng Quá Lâu')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(screen.getByText('Cửa Chưa Đóng Quá Lâu')).toBeTruthy();
    expect(
      screen.getByText('Cửa chính đã mở hơn 60 giây. Vui lòng kiểm tra và đóng cửa!')
    ).toBeTruthy();
    expect(vi.mocked(scheduleLocalNotification)).toHaveBeenCalledWith({
      title: 'Cửa Chưa Đóng Quá Lâu',
      body: 'Cửa chính đã mở hơn 60 giây. Vui lòng kiểm tra và đóng cửa!',
      data: { prefKey: 'doorOpen', type: 'warning' },
    });
    expect(vi.mocked(triggerHapticFeedback)).toHaveBeenCalledWith('warning');
  });

  it('cancels the reminder without firing when the door closes before 60s', async () => {
    await renderConnectedAndOpenDoor();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    act(() => {
      receiveLog({ device: 'DOOR', id: 2, action: 'CLOSE', success: true, data: {} });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DOOR_OPEN_REMINDER_MS);
    });

    expect(screen.queryByText('Cửa Chưa Đóng Quá Lâu')).toBeNull();
    const doorOpenCalls = vi
      .mocked(scheduleLocalNotification)
      .mock.calls.filter(
        ([input]) => (input?.data as { prefKey?: string } | undefined)?.prefKey === 'doorOpen'
      );
    expect(doorOpenCalls).toHaveLength(0);
  });

  it('suppresses the reminder toast + OS notification when the doorOpen pref is disabled', async () => {
    window.localStorage.setItem('SMARTHOME_NOTIF_CFG_STATE', JSON.stringify({ doorOpen: false }));
    await renderConnectedAndOpenDoor();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(DOOR_OPEN_REMINDER_MS);
    });

    expect(screen.queryByText('Cửa Chưa Đóng Quá Lâu')).toBeNull();
    const doorOpenCalls = vi
      .mocked(scheduleLocalNotification)
      .mock.calls.filter(
        ([input]) => (input?.data as { prefKey?: string } | undefined)?.prefKey === 'doorOpen'
      );
    expect(doorOpenCalls).toHaveLength(0);
  });

  it('shows the security-acknowledged toast when the security alert clears', async () => {
    renderMainApp();
    act(() => {
      mqttControls!.connect('192.0.2.10');
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      receiveLog({
        device: 'RFID_READER',
        id: 7,
        action: 'RFID_TAG_DETECTED',
        success: false,
        data: { tagId: 'DEADBEEF', result: 'DENIED' },
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    // Precondition: the denied-card alert is active
    expect(screen.getByText('Cảnh Báo Thẻ Lạ (DENIED)')).toBeTruthy();

    act(() => {
      deviceControls!.resolveSecurityAlert();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(screen.getByText('Đã Khôi Phục An Toàn')).toBeTruthy();
    expect(vi.mocked(scheduleLocalNotification)).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Đã Khôi Phục An Toàn',
        data: { prefKey: 'securityAck', type: 'success' },
      })
    );
    expect(vi.mocked(triggerHapticFeedback)).toHaveBeenCalledWith('success');
  });
});

describe('SettingsScreen — 8 notification toggles & btnTestNotif (Phase 4 Task 3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    window.localStorage.clear();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders all 8 SMARTHOME_NOTIF_CFG_STATE toggles with stable testIDs', () => {
    renderSettingsScreen();

    for (const key of NOTIF_TOGGLE_KEYS) {
      expect(screen.getByTestId(`notif-switch-${key}`)).toBeTruthy();
    }
    expect(screen.getByTestId('btn-test-notif')).toBeTruthy();
  });

  it('persists toggle changes into SMARTHOME_NOTIF_CFG_STATE with a light haptic', async () => {
    renderSettingsScreen();

    fireEvent.click(screen.getByTestId('notif-switch-doorOpen'));

    await waitFor(() => {
      const saved = JSON.parse(window.localStorage.getItem('SMARTHOME_NOTIF_CFG_STATE') ?? '{}');
      expect(saved.doorOpen).toBe(false);
    });
    expect(triggerHapticFeedback).toHaveBeenCalledWith('light');
  });

  it('btnTestNotif triggers the onTestNotification callback when provided', () => {
    const onTestNotification = vi.fn();
    renderSettingsScreen({ onTestNotification });

    fireEvent.click(screen.getByTestId('btn-test-notif'));

    expect(onTestNotification).toHaveBeenCalledTimes(1);
    expect(scheduleLocalNotification).not.toHaveBeenCalled();
  });

  it('btnTestNotif falls back to scheduleLocalNotification + success haptic standalone', () => {
    renderSettingsScreen();

    fireEvent.click(screen.getByTestId('btn-test-notif'));

    expect(vi.mocked(scheduleLocalNotification)).toHaveBeenCalledWith({
      title: 'Thông Báo Thử',
      body: 'Đây là thông báo thử nghiệm từ ứng dụng Smart Home. Kênh hệ điều hành hoạt động!',
      data: { prefKey: 'test', type: 'info' },
    });
    expect(triggerHapticFeedback).toHaveBeenCalledWith('success');
  });
});
