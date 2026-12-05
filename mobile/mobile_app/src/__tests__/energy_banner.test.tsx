// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import { ThemeProvider } from '../context/ThemeContext';
import { I18nProvider } from '../context/I18nContext';
import { MqttProvider } from '../context/MqttContext';
import { DeviceProvider } from '../context/DeviceContext';
import { LogProvider } from '../context/LogContext';
import { EnergyBanner } from '../components/cards/EnergyBanner';
import type { EnergyStats } from '../services/serverApiClient';

const BROKER_HOST = '192.168.1.77';
const SERVER_BASE = `http://${BROKER_HOST}:5000`;

/** Real telemetry shape served by GET /api/stats/energy (hasData: true). */
const realStats: EnergyStats = {
  windowHours: 24,
  onSeconds: 1850.4,
  windowSeconds: 86400,
  dutyCyclePercent: 5.14,
  estimatedWh: 12.345,
  powerWatts: 10,
  lightState: 'ON',
  sampleCount: 4,
  hasData: true,
};

/** Server reachable but has no LIGHT ON/OFF telemetry yet. */
const noDataStats: EnergyStats = {
  ...realStats,
  onSeconds: 0,
  dutyCyclePercent: 0,
  estimatedWh: 0,
  lightState: 'UNKNOWN',
  sampleCount: 0,
  hasData: false,
};

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function TestWrapper({
  children,
  initialLang = 'vi',
  initialDark = false,
  apiToken,
}: {
  children: React.ReactNode;
  initialLang?: 'vi' | 'en';
  initialDark?: boolean;
  apiToken?: string;
}) {
  return (
    <ThemeProvider initialDark={initialDark}>
      <I18nProvider initialLang={initialLang}>
        <MqttProvider initialConfig={{ host: BROKER_HOST, apiToken }}>
          <DeviceProvider>
            <LogProvider>{children}</LogProvider>
          </DeviceProvider>
        </MqttProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

describe('EnergyBanner — real energy telemetry (Phase 4 - Task 5)', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows the honest -- Wh fallback when the server is offline; +35% is gone', async () => {
    fetchSpy.mockImplementation(() => Promise.reject(new TypeError('fetch failed')));
    vi.stubGlobal('fetch', fetchSpy);

    render(
      <TestWrapper>
        <EnergyBanner />
      </TestWrapper>
    );

    expect(await screen.findByText('-- Wh')).toBeTruthy();
    expect(screen.getByText('Chưa có dữ liệu telemetry từ máy chủ')).toBeTruthy();
    expect(screen.queryByText('+35%')).toBeNull();
    expect(screen.getByText(/ESP32:/)).toBeTruthy();

    // The banner targeted the server energy endpoint derived from the broker host.
    const calledUrls = fetchSpy.mock.calls.map((call) => String(call[0]));
    expect(calledUrls).toContain(`${SERVER_BASE}/api/stats/energy`);
  });

  it('renders computed Wh & duty-cycle from the mocked /api/stats/energy response', async () => {
    fetchSpy.mockImplementation(async () => jsonResponse(realStats));
    vi.stubGlobal('fetch', fetchSpy);

    render(
      <TestWrapper apiToken="tok_energy_123">
        <EnergyBanner />
      </TestWrapper>
    );

    // 12.345 Wh -> "12.3 Wh"; 5.14% -> "5.1% ON (30m 50s)" for 1850.4s.
    expect(await screen.findByText('12.3 Wh')).toBeTruthy();
    expect(screen.getByText('5.1% ON (30m 50s)')).toBeTruthy();
    expect(screen.queryByText('+35%')).toBeNull();
    expect(screen.getByText(/ESP32:/)).toBeTruthy();

    // The session-only API token travels in the Authorization header only.
    const [, requestInit] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const headers = requestInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer tok_energy_123');
  });

  it('falls back to -- Wh when the server responds with hasData: false', async () => {
    fetchSpy.mockImplementation(async () => jsonResponse(noDataStats));
    vi.stubGlobal('fetch', fetchSpy);

    render(
      <TestWrapper>
        <EnergyBanner />
      </TestWrapper>
    );

    expect(await screen.findByText('-- Wh')).toBeTruthy();
    expect(screen.getByText('Chưa có dữ liệu telemetry từ máy chủ')).toBeTruthy();
    expect(screen.queryByText('+35%')).toBeNull();
  });

  it('renders explicit stats prop overrides without fetching', () => {
    vi.stubGlobal('fetch', fetchSpy);

    render(
      <TestWrapper>
        <EnergyBanner stats={realStats} />
      </TestWrapper>
    );

    expect(screen.getByText('12.3 Wh')).toBeTruthy();
    expect(screen.getByText('5.1% ON (30m 50s)')).toBeTruthy();
    expect(screen.queryByText('+35%')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('renders explicit stats prop with hasData: false as the fallback state', () => {
    vi.stubGlobal('fetch', fetchSpy);

    render(
      <TestWrapper>
        <EnergyBanner stats={noDataStats} />
      </TestWrapper>
    );

    expect(screen.getByText('-- Wh')).toBeTruthy();
    expect(screen.getByText('Chưa có dữ liệu telemetry từ máy chủ')).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps the explicit percent prop override working (no fetch)', () => {
    vi.stubGlobal('fetch', fetchSpy);

    render(
      <TestWrapper initialLang="en">
        <EnergyBanner percent="+42%" />
      </TestWrapper>
    );

    expect(screen.getByText('+42%')).toBeTruthy();
    expect(screen.getByText(/ESP32:/)).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('localizes the English fallback hint and still hides the +35% placeholder', async () => {
    fetchSpy.mockImplementation(() => Promise.reject(new TypeError('fetch failed')));
    vi.stubGlobal('fetch', fetchSpy);

    render(
      <TestWrapper initialLang="en">
        <EnergyBanner />
      </TestWrapper>
    );

    expect(await screen.findByText('-- Wh')).toBeTruthy();
    expect(screen.getByText('No telemetry data from the server yet')).toBeTruthy();
    expect(screen.queryByText('+35%')).toBeNull();
  });

  it('renders in dark mode with real stats and no +35% placeholder', async () => {
    fetchSpy.mockImplementation(async () => jsonResponse(realStats));
    vi.stubGlobal('fetch', fetchSpy);

    render(
      <TestWrapper initialDark>
        <EnergyBanner />
      </TestWrapper>
    );

    expect(await screen.findByText('12.3 Wh')).toBeTruthy();
    expect(screen.getByText('5.1% ON (30m 50s)')).toBeTruthy();
    expect(screen.queryByText('+35%')).toBeNull();
  });
});
