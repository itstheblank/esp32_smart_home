// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ThemeProvider } from '../context/ThemeContext';
import { I18nProvider } from '../context/I18nContext';
import { MqttProvider } from '../context/MqttContext';
import { DeviceProvider } from '../context/DeviceContext';
import { LogProvider } from '../context/LogContext';
import {
  DashboardScreen,
  ROOM_DEVICES,
  DEVICE_ROOM_META,
  DeviceKind,
  RoomTabKey,
} from '../screens/DashboardScreen';
import { triggerHapticFeedback } from '../services/notificationService';

// Observe the haptic side-effect without altering the card rendering.
vi.mock('../services/notificationService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/notificationService')>()),
  triggerHapticFeedback: vi.fn(async () => undefined),
}));

function renderDashboard() {
  return render(
    <ThemeProvider>
      <I18nProvider>
        <MqttProvider>
          <DeviceProvider>
            <LogProvider>
              <DashboardScreen />
            </LogProvider>
          </DeviceProvider>
        </MqttProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

const CARD_TITLES: Record<DeviceKind, string> = {
  light: 'Đèn Chiếu Sáng',
  door: 'Cửa Thông Minh',
  motion: 'Cảm Biến PIR',
  rfid: 'Thẻ Từ RFID',
};

const ROOM_TABS: readonly RoomTabKey[] = ['all', 'living', 'security', 'bedroom', 'kitchen'];

describe('DashboardScreen — room tab filtering (Phase 4 Task 3)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.mocked(triggerHapticFeedback).mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('exposes the 5 room tabs with stable testIDs and shows every card on "all" (default)', () => {
    renderDashboard();

    for (const tab of ROOM_TABS) {
      expect(screen.getByTestId(`room-tab-${tab}`)).toBeTruthy();
    }
    expect(screen.getByText(CARD_TITLES.light)).toBeTruthy();
    expect(screen.getByText(CARD_TITLES.door)).toBeTruthy();
    expect(screen.getByText(CARD_TITLES.motion)).toBeTruthy();
    expect(screen.getByText(CARD_TITLES.rfid)).toBeTruthy();
  });

  it('renders only the light + motion cards on the living tab', () => {
    renderDashboard();

    fireEvent.click(screen.getByTestId('room-tab-living'));

    expect(screen.getByText(CARD_TITLES.light)).toBeTruthy();
    expect(screen.getByText(CARD_TITLES.motion)).toBeTruthy();
    expect(screen.queryByText(CARD_TITLES.door)).toBeNull();
    expect(screen.queryByText(CARD_TITLES.rfid)).toBeNull();
    expect(triggerHapticFeedback).toHaveBeenCalledWith('light');
  });

  it('renders only the door + motion + rfid cards on the security tab', () => {
    renderDashboard();

    fireEvent.click(screen.getByTestId('room-tab-security'));

    expect(screen.getByText(CARD_TITLES.door)).toBeTruthy();
    expect(screen.getByText(CARD_TITLES.motion)).toBeTruthy();
    expect(screen.getByText(CARD_TITLES.rfid)).toBeTruthy();
    expect(screen.queryByText(CARD_TITLES.light)).toBeNull();
  });

  it('renders only the light card on the bedroom tab', () => {
    renderDashboard();

    fireEvent.click(screen.getByTestId('room-tab-bedroom'));

    expect(screen.getByText(CARD_TITLES.light)).toBeTruthy();
    expect(screen.queryByText(CARD_TITLES.door)).toBeNull();
    expect(screen.queryByText(CARD_TITLES.motion)).toBeNull();
    expect(screen.queryByText(CARD_TITLES.rfid)).toBeNull();
    expect(triggerHapticFeedback).toHaveBeenCalledWith('light');
  });

  it('renders the bilingual empty-room state on the kitchen tab instead of cards', () => {
    renderDashboard();

    fireEvent.click(screen.getByTestId('room-tab-kitchen'));

    expect(screen.getByTestId('room-empty-state')).toBeTruthy();
    expect(screen.getByText('Phòng này chưa có thiết bị')).toBeTruthy();
    expect(
      screen.getByText('Chuyển sang phòng khác hoặc thêm thiết bị mới để điều khiển tại đây.')
    ).toBeTruthy();
    expect(screen.queryByText(CARD_TITLES.light)).toBeNull();
    expect(screen.queryByText(CARD_TITLES.door)).toBeNull();
    expect(screen.queryByText(CARD_TITLES.motion)).toBeNull();
    expect(screen.queryByText(CARD_TITLES.rfid)).toBeNull();
  });

  it('restores the full 4-card grid when switching back to the "all" tab', () => {
    renderDashboard();

    fireEvent.click(screen.getByTestId('room-tab-kitchen'));
    expect(screen.queryByText(CARD_TITLES.light)).toBeNull();

    fireEvent.click(screen.getByTestId('room-tab-all'));
    expect(screen.getByText(CARD_TITLES.light)).toBeTruthy();
    expect(screen.getByText(CARD_TITLES.door)).toBeTruthy();
    expect(screen.getByText(CARD_TITLES.motion)).toBeTruthy();
    expect(screen.getByText(CARD_TITLES.rfid)).toBeTruthy();
  });

  it('exports a distinct filtered device subset per room (metadata contract)', () => {
    const expectedMatrix: Record<RoomTabKey, readonly DeviceKind[]> = {
      all: ['light', 'door', 'motion', 'rfid'],
      living: ['light', 'motion'],
      security: ['door', 'motion', 'rfid'],
      bedroom: ['light'],
      kitchen: [],
    };

    for (const room of ROOM_TABS) {
      expect([...ROOM_DEVICES[room]]).toEqual([...expectedMatrix[room]]);
    }

    // Every mapped device kind carries presentation metadata
    for (const devices of Object.values(ROOM_DEVICES)) {
      for (const kind of devices) {
        expect(DEVICE_ROOM_META[kind].titleKey).toBeDefined();
      }
    }
  });
});
