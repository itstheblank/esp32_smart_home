import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ThemeProvider } from '../context/ThemeContext';
import { I18nProvider } from '../context/I18nContext';
import { PreferencesProvider } from '../context/PreferencesContext';
import { FeedbackProvider } from '../context/FeedbackContext';
import { MqttProvider } from '../context/MqttContext';
import { ServerApiProvider } from '../context/ServerApiContext';
import { DeviceProvider } from '../context/DeviceContext';
import { LogProvider } from '../context/LogContext';
import { EnergyBanner } from '../components/cards/EnergyBanner';

function TestWrapper({
  children,
  initialLang = 'vi',
  initialDark = false,
}: {
  children: React.ReactNode;
  initialLang?: 'vi' | 'en';
  initialDark?: boolean;
}) {
  return (
    <ThemeProvider initialDark={initialDark}>
      <I18nProvider initialLang={initialLang}>
        <PreferencesProvider>
          <FeedbackProvider>
            <LogProvider>
              <ServerApiProvider>
                <MqttProvider>
                  <DeviceProvider>{children}</DeviceProvider>
                </MqttProvider>
              </ServerApiProvider>
            </LogProvider>
          </FeedbackProvider>
        </PreferencesProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

describe('EnergyBanner Real Telemetry Component Tests', () => {
  it('renders honest disconnected state (no hardcoded fake +35%) in Vietnamese', () => {
    const html = renderToStaticMarkup(
      <TestWrapper initialLang="vi">
        <EnergyBanner />
      </TestWrapper>
    );

    expect(html).toContain('Năng Lượng Chiếu Sáng (24h)');
    expect(html).not.toContain('+35%');
    expect(html).toContain('—');
    expect(html).toContain('ESP32:');
  });

  it('renders explicit override value in English cleanly', () => {
    const html = renderToStaticMarkup(
      <TestWrapper initialLang="en">
        <EnergyBanner percent="12.4 Wh" />
      </TestWrapper>
    );

    expect(html).toContain('Lighting Energy (24h)');
    expect(html).toContain('12.4 Wh');
    expect(html).toContain('ESP32:');
  });

  it('renders correctly in dark mode', () => {
    const html = renderToStaticMarkup(
      <TestWrapper initialDark={true}>
        <EnergyBanner />
      </TestWrapper>
    );

    expect(html).toBeDefined();
    expect(html).toContain('ESP32:');
  });
});

