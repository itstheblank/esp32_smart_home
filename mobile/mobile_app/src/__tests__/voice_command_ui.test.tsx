// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { ThemeProvider } from '../context/ThemeContext';
import { I18nProvider } from '../context/I18nContext';
import { MqttProvider } from '../context/MqttContext';
import { DeviceProvider } from '../context/DeviceContext';
import { LogProvider } from '../context/LogContext';
import { DashboardScreen } from '../screens/DashboardScreen';

// MQTT publishing is external I/O: observe it with spies (never real broker I/O).
const { lightSpy, doorSpy } = vi.hoisted(() => ({
  lightSpy: vi.fn(async () => ({ success: true })),
  doorSpy: vi.fn(async () => ({ success: true })),
}));

vi.mock('../hooks/useMqttCommand', () => ({
  useMqttCommand: () => ({
    sendLightCommand: lightSpy,
    sendDoorCommand: doorSpy,
    confirmLightState: vi.fn(),
    confirmDoorState: vi.fn(),
    isLightPending: false,
    isDoorPending: false,
    isDoorJammed: false,
  }),
}));

// EnergyBanner performs its own telemetry fetch — stub it out to keep this
// file focused on the voice command flow.
vi.mock('../components/cards/EnergyBanner', () => ({
  EnergyBanner: () => React.createElement('div', { 'data-testid': 'energy-banner-mock' }),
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

function openVoiceModal() {
  fireEvent.click(screen.getByTestId('btn-voice-mic'));
  expect(screen.getByTestId('voice-input')).toBeTruthy();
}

function submitPhrase(phrase: string) {
  fireEvent.change(screen.getByTestId('voice-input'), { target: { value: phrase } });
  fireEvent.click(screen.getByTestId('voice-submit-btn'));
}

describe('Voice command UI — mic modal & DOOR OPEN confirmation guard', () => {
  beforeEach(() => {
    lightSpy.mockClear();
    doorSpy.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('opens the voice command modal from btn-voice-mic with typed input fallback', () => {
    renderDashboard();

    expect(screen.queryByTestId('voice-input')).toBeNull();

    fireEvent.click(screen.getByTestId('btn-voice-mic'));

    expect(screen.getByTestId('voice-input')).toBeTruthy();
    expect(screen.getByTestId('voice-submit-btn')).toBeTruthy();
    // Headless/happy-dom platform: Web Speech API absent -> typed-input hint,
    // no tap-to-listen button.
    expect(screen.queryByTestId('voice-listen-btn')).toBeNull();
    expect(screen.getByText(/nhập cụm từ bên dưới/i)).toBeTruthy();
  });

  it('publishes LIGHT ON immediately for "bật đèn" (no confirmation needed)', async () => {
    renderDashboard();
    openVoiceModal();

    submitPhrase('bật đèn');

    await waitFor(() => expect(lightSpy).toHaveBeenCalledWith('ON'));
    expect(doorSpy).not.toHaveBeenCalled();
    expect(lightSpy).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Đã gửi lệnh qua MQTT')).toBeTruthy();
    expect(screen.queryByTestId('voice-confirm-panel')).toBeNull();
  });

  it('publishes LIGHT OFF immediately for "tắt đèn"', async () => {
    renderDashboard();
    openVoiceModal();

    submitPhrase('tắt đèn');

    await waitFor(() => expect(lightSpy).toHaveBeenCalledWith('OFF'));
    expect(doorSpy).not.toHaveBeenCalled();
  });

  it('stages "mở cửa" behind the confirmation panel and publishes OPEN only on confirm', async () => {
    renderDashboard();
    openVoiceModal();

    submitPhrase('mở cửa');

    // Confirmation card is shown; nothing has been published yet.
    expect(screen.getByTestId('voice-confirm-panel')).toBeTruthy();
    expect(screen.getByText(/MỞ KHÓA CỬA/)).toBeTruthy();
    expect(doorSpy).not.toHaveBeenCalled();
    expect(lightSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId('voice-feedback')).toBeNull();

    fireEvent.click(screen.getByTestId('voice-confirm-btn'));

    await waitFor(() => expect(doorSpy).toHaveBeenCalledWith('OPEN'));
    expect(lightSpy).not.toHaveBeenCalled();
    expect(doorSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('voice-confirm-panel')).toBeNull();
    expect(await screen.findByText('Đã gửi lệnh qua MQTT')).toBeTruthy();
  });

  it('guards English "open door" behind confirmation as well', async () => {
    renderDashboard();
    openVoiceModal();

    submitPhrase('open door');

    expect(screen.getByTestId('voice-confirm-panel')).toBeTruthy();
    expect(doorSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('voice-confirm-btn'));

    await waitFor(() => expect(doorSpy).toHaveBeenCalledWith('OPEN'));
  });

  it('cancel aborts the staged DOOR OPEN without publishing anything', async () => {
    renderDashboard();
    openVoiceModal();

    submitPhrase('mở cửa');
    expect(screen.getByTestId('voice-confirm-panel')).toBeTruthy();

    fireEvent.click(screen.getByTestId('voice-cancel-btn'));

    expect(screen.queryByTestId('voice-confirm-panel')).toBeNull();
    expect(doorSpy).not.toHaveBeenCalled();
    expect(lightSpy).not.toHaveBeenCalled();
  });

  it('shows the unrecognized hint for ambient speech and never publishes', () => {
    renderDashboard();
    openVoiceModal();

    submitPhrase('xin chào');

    expect(screen.getByText(/Không nhận diện được lệnh/)).toBeTruthy();
    expect(lightSpy).not.toHaveBeenCalled();
    expect(doorSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId('voice-confirm-panel')).toBeNull();
  });

  it('shows the unrecognized hint for conflicting intents without publishing', () => {
    renderDashboard();
    openVoiceModal();

    submitPhrase('bật đèn tắt đèn');

    expect(screen.getByText(/Không nhận diện được lệnh/)).toBeTruthy();
    expect(lightSpy).not.toHaveBeenCalled();
    expect(doorSpy).not.toHaveBeenCalled();
  });

  it('fills the input from the quick sample phrase chips', () => {
    renderDashboard();
    openVoiceModal();

    fireEvent.click(screen.getByTestId('voice-chip-Mở cửa'));

    const input = screen.getByTestId('voice-input') as HTMLInputElement;
    expect(input.value).toBe('Mở cửa');

    fireEvent.click(screen.getByTestId('voice-submit-btn'));
    expect(screen.getByTestId('voice-confirm-panel')).toBeTruthy();
    expect(doorSpy).not.toHaveBeenCalled();
  });
});
