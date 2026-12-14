import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { StructuredLogEvent } from '@repo/contracts';
import App from '../../App';
import { ThemeProvider } from '../context/ThemeContext';
import { I18nProvider } from '../context/I18nContext';
import { AuthProvider } from '../context/AuthContext';
import { PreferencesProvider } from '../context/PreferencesContext';
import { FeedbackProvider } from '../context/FeedbackContext';
import { MqttProvider } from '../context/MqttContext';
import { ServerApiProvider } from '../context/ServerApiContext';
import { DeviceProvider } from '../context/DeviceContext';
import { LogProvider } from '../context/LogContext';
import { SettingsScreen } from '../screens/SettingsScreen';
import { ActivityLogScreen } from '../screens/ActivityLogScreen';
import { DashboardScreen } from '../screens/DashboardScreen';
import { FloatingDockBar } from '../components/navigation/FloatingDockBar';
import { AppHeader } from '../components/navigation/AppHeader';
import { STORAGE_KEYS } from '../services/appStorage';
import { mapMqttLogToActivityLog } from '../services/activityLogMapper';

function TestWrapper({
  children,
  initialLang = 'vi',
}: {
  children: React.ReactNode;
  initialLang?: 'vi' | 'en';
}) {
  return (
    <ThemeProvider>
      <I18nProvider initialLang={initialLang}>
        <AuthProvider>
          <PreferencesProvider>
            <FeedbackProvider>
              <LogProvider>
                <MqttProvider>
                  <ServerApiProvider>
                    <DeviceProvider>{children}</DeviceProvider>
                  </ServerApiProvider>
                </MqttProvider>
              </LogProvider>
            </FeedbackProvider>
          </PreferencesProvider>
        </AuthProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

describe('Screen Definitions & Full App Render Verification', () => {
  beforeEach(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.clear();
    }
  });

  afterEach(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.clear();
    }
  });

  it('renders full <App /> initially to SplashScreen without any runtime errors', () => {
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain('ESP32 IoT Gateway');
    expect(html).toContain('BẢO MẬT &amp; THÔNG MINH');
    expect(html).toContain('Vào Dashboard');
  });

  it('renders global AppHeader with robot avatar, greeting, date, and toggles', () => {
    const html = renderToStaticMarkup(
      <TestWrapper>
        <AppHeader />
      </TestWrapper>
    );
    expect(html).toContain('Xin chào Limi');
    expect(html).toContain('VI');
  });

  it('renders DashboardScreen + AppHeader + FloatingDockBar inside full provider tree without errors', () => {
    const html = renderToStaticMarkup(
      <TestWrapper>
        <AppHeader />
        <DashboardScreen />
        <FloatingDockBar currentTab="home" onSelectTab={() => {}} />
      </TestWrapper>
    );
    expect(html).toContain('Xin chào Limi');
    expect(html).toContain('+35%');
    expect(html).toContain('Đèn Chiếu Sáng');
    expect(html).toContain('Cửa Thông Minh');
    // Hardware pin labels must match docs/contracts/pin-contract.md
    expect(html).toContain('GPIO 39');
    expect(html).toContain('SPI 14/17/35/32/33');
    expect(html).not.toContain('GPIO 13');
    expect(html).not.toContain('GPIO 5/18/19/21');
  });

  it('renders ActivityLogScreen with SystemAuditCard inside full provider tree without errors', () => {
    const html = renderToStaticMarkup(
      <TestWrapper>
        <ActivityLogScreen />
      </TestWrapper>
    );
    expect(html).toContain('Nhật Ký Sự Kiện');
    expect(html).toContain('GIÁM SÁT HỆ THỐNG');
    expect(html).toContain('Chưa có sự kiện nào');
  });

  it('[ActivityLog][I18n] renders LIGHT, DOOR, MOTION, and RFID GRANTED/DENIED events cleanly in both VI and EN', () => {
    const samples = [
      mapMqttLogToActivityLog({ device: 'LIGHT', id: 1, action: 'ON', success: true, data: {} })!,
      mapMqttLogToActivityLog({ device: 'DOOR', id: 1, action: 'CLOSE', success: true, data: {} })!,
      mapMqttLogToActivityLog({
        device: 'MOTION_SENSOR',
        id: 1,
        action: 'MOTION_DETECTED',
        success: true,
        data: {},
      })!,
      mapMqttLogToActivityLog({
        device: 'RFID_READER',
        id: 1,
        action: 'RFID_TAG_DETECTED',
        success: true,
        data: { tagId: 'C44E0307', tagLen: 4 },
      })!,
    ];

    const persisted: StructuredLogEvent[] = samples.map((draft, i) => ({
      id: `evt_${i}`,
      timestamp: '2026-12-12T20:00:00.000Z',
      timeFormatted: '20:00:00',
      ...draft,
    }));

    window.localStorage.setItem(STORAGE_KEYS.LOGS_CACHE, JSON.stringify(persisted));

    const viHtml = renderToStaticMarkup(
      <TestWrapper initialLang="vi">
        <ActivityLogScreen />
      </TestWrapper>
    );
    expect(viHtml).toContain('Trạng thái đèn xác nhận: ON');
    expect(viHtml).toContain('Trạng thái cửa xác nhận: CLOSED');
    expect(viHtml).toContain('Cảm biến PIR phát hiện có chuyển động trong phòng!');
    expect(viHtml).toContain('Quẹt thẻ UID: C44E0307 — Kết quả: GRANTED');

    const enHtml = renderToStaticMarkup(
      <TestWrapper initialLang="en">
        <ActivityLogScreen />
      </TestWrapper>
    );
    expect(enHtml).toContain('Lighting state confirmed: ON');
    expect(enHtml).toContain('Door state confirmed: CLOSED');
    expect(enHtml).toContain('PIR motion sensor detected movement in room!');
    expect(enHtml).toContain('Card UID: C44E0307 scanned — Result: GRANTED');
  });

  it('renders SettingsScreen with all 8 notification controls, configurable door threshold, sensory UX card, test button, and real master UID', () => {
    const html = renderToStaticMarkup(
      <TestWrapper>
        <SettingsScreen />
      </TestWrapper>
    );
    expect(html).toContain('Cài Đặt Hệ Thống');
    expect(html).toContain('Cấu Hình MQTT Broker EMQX');
    // Previously missing 3 notification switches + configurable 30s/60s/120s threshold + test button
    expect(html).toContain('Thông báo Xác nhận An toàn');
    expect(html).toContain('Thông báo Kết Nối Broker MQTT');
    expect(html).toContain('Cảnh báo Cửa mở lâu');
    expect(html).toContain('30s');
    expect(html).toContain('60s');
    expect(html).toContain('120s');
    expect(html).toContain('Bắn Thông Báo Thử');
    // New Sensory UX configuration section
    expect(html).toContain('Âm Thanh &amp; Phản Hồi Xúc Giác');
    expect(html).toContain('Phản hồi rung (Haptics)');
    expect(html).toContain('Âm thanh trạng thái &amp; cảnh báo');
    // Synced with live server/data/rules.json master card
    expect(html).toContain('C4 4E 03 07');
    // Slice 5 Troubleshoot & Diagnostics card (Decision 4A)
    expect(html).toContain('Chẩn Đoán &amp; Khắc Phục Sự Cố');
    expect(html).toContain('Phiên Client ID');
    expect(html).toContain('Sao chép JSON chẩn đoán');
    // Phase 5F (Task F2): masked MQTT credentials + SSL/WSS toggle in broker card
    expect(html).toContain('Tên người dùng MQTT');
    expect(html).toContain('Mật khẩu MQTT');
    expect(html).toContain('Mã hóa SSL/WSS');
    // Phase 5F (Task F3): Server REST API section with masked token field
    expect(html).toContain('Máy Chủ REST API');
    expect(html).toContain('URL / IP Máy chủ API');
    expect(html).toContain('API Token (Bearer)');
    expect(html).toContain('Lưu Cấu Hình API');
  });

  it('AppErrorBoundary captures render errors via getDerivedStateFromError and renders bilingual recovery UI', async () => {
    const { AppErrorBoundary } = await import('../components/common/AppErrorBoundary');
    const derived = AppErrorBoundary.getDerivedStateFromError(new Error('Simulated card crash'));
    expect(derived.hasError).toBe(true);
    expect(derived.errorMessage).toBe('Simulated card crash');

    const html = renderToStaticMarkup(
      <TestWrapper>
        <AppErrorBoundary scopeLabel="Dashboard" initialError="Simulated card crash">
          <DashboardScreen />
        </AppErrorBoundary>
      </TestWrapper>
    );
    expect(html).toContain('Đã xảy ra sự cố hiển thị ngoài ý muốn');
    expect(html).toContain('Khôi phục giao diện');
    expect(html).toContain('DASHBOARD');
  });
});
