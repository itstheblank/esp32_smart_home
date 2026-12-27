// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import AsyncStorage from '@react-native-async-storage/async-storage';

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
import { STORAGE_KEYS } from '../services/appStorage';

const streamUrls: string[] = [];

vi.mock('../services/serverStreamClient', () => ({
  ServerStreamClient: class {
    readonly url: string;
    constructor(options: { url: string }) {
      this.url = options.url;
      streamUrls.push(options.url);
    }
    start(): void {}
    stop(): void {}
    getStatus(): 'CONNECTING' {
      return 'CONNECTING';
    }
  },
}));

function Wrapper({ children }: { children: React.ReactNode }) {
  return (
    <ThemeProvider>
      <I18nProvider initialLang="vi">
        <AuthProvider>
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
        </AuthProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

describe('SettingsScreen Save & Connect — persist lands before the first connect reads storage (Round 1 review)', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    // appStorage.safeSetItem also writes to window.localStorage as a web
    // fallback (readServerApiConfigSync hydrates from it on first render);
    // without this clear the previous test's persisted config leaks into the
    // next test's ServerApiContext initial state (Round 1 — web fallback fix).
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.clear();
    }
    streamUrls.length = 0;
  });

  afterEach(() => {
    cleanup();
  });

  it('[SaveConnect][PersistFirst] the first ServerStreamClient session uses the NEWLY saved host/scheme/port, not the previous session config', async () => {
    // Previous session: plain http :5000, no dedicated serverHost
    await AsyncStorage.setItem(
      STORAGE_KEYS.SERVER_API_CONFIG,
      JSON.stringify({ scheme: 'http', serverPort: 5000 })
    );

    render(
      <Wrapper>
        <SettingsScreen />
      </Wrapper>
    );

    fireEvent.change(screen.getByPlaceholderText('e.g. 192.168.1.15:8443'), {
      target: { value: 'https://10.0.0.9:8443' },
    });
    fireEvent.click(screen.getByText('Lưu & Kết Nối'));

    // The first connect must already see the new endpoint: the persist was
    // awaited before connect() → connectInternal → loadServerApiConfig().
    await waitFor(() => expect(streamUrls.length).toBeGreaterThan(0));
    expect(streamUrls[0]).toBe('https://10.0.0.9:8443/api/stream');

    // And the new config is what storage now holds for every later session
    const saved = JSON.parse(
      (await AsyncStorage.getItem(STORAGE_KEYS.SERVER_API_CONFIG)) ?? '{}'
    );
    expect(saved).toEqual({ scheme: 'https', serverPort: 8443, serverHost: '10.0.0.9' });
  });

  it('[SaveConnect][PersistFirst][BareHost] a bare-host save persists the host and connects against it with hardened HTTPS :8443 defaults', async () => {
    render(
      <Wrapper>
        <SettingsScreen />
      </Wrapper>
    );

    fireEvent.change(screen.getByPlaceholderText('e.g. 192.168.1.15:8443'), {
      target: { value: '192.168.1.50' },
    });
    fireEvent.click(screen.getByText('Lưu & Kết Nối'));

    await waitFor(() => expect(streamUrls.length).toBeGreaterThan(0));
    // Hardened default (https :8443) with the new dedicated serverHost
    expect(streamUrls[0]).toBe('https://192.168.1.50:8443/api/stream');

    const saved = JSON.parse(
      (await AsyncStorage.getItem(STORAGE_KEYS.SERVER_API_CONFIG)) ?? '{}'
    );
    expect(saved.serverHost).toBe('192.168.1.50');
  });

  it('[QuickSetup][1Paste] applying a smarthome://setup link fills endpoint + token and clears the paste input', async () => {
    render(
      <Wrapper>
        <SettingsScreen />
      </Wrapper>
    );

    fireEvent.click(screen.getByTestId('quickSetupToggle'));
    const token = '0123456789abcdef0123456789abcdef';
    const payload = `smarthome://setup?url=${encodeURIComponent('https://192.168.102.160:8443')}&token=${token}`;
    fireEvent.change(screen.getByTestId('quickSetupInput'), { target: { value: payload } });
    fireEvent.click(screen.getByTestId('btnApplyQuickSetup'));

    await waitFor(() => {
      const urlInput = screen.getByPlaceholderText('e.g. 192.168.1.15:8443') as HTMLInputElement;
      expect(urlInput.value).toBe('192.168.102.160:8443');
    });
    // Quick setup box collapses & clears raw setup link after apply
    expect(screen.queryByTestId('quickSetupInput')).toBeNull();

    // Tap Save & Connect -> connects to the parsed HTTPS :8443 endpoint
    fireEvent.click(screen.getByText('Lưu & Kết Nối'));
    await waitFor(() => expect(streamUrls.length).toBeGreaterThan(0));
    expect(streamUrls[0]).toBe('https://192.168.102.160:8443/api/stream');
  });

  it('[QuickSetup][RejectInvalid] malformed quick setup payload surfaces inline error without mutating config', async () => {
    render(
      <Wrapper>
        <SettingsScreen />
      </Wrapper>
    );

    fireEvent.click(screen.getByTestId('quickSetupToggle'));
    fireEvent.change(screen.getByTestId('quickSetupInput'), {
      target: { value: 'not-a-valid-setup-link' },
    });
    fireEvent.click(screen.getByTestId('btnApplyQuickSetup'));

    expect(screen.getByText(/Chuỗi cấu hình không hợp lệ/)).toBeTruthy();
    expect(streamUrls).toHaveLength(0);
  });

  it('[SecureOnly][RejectHttp] unencrypted http:// endpoints are rejected in Secure-Only SettingsScreen', async () => {
    render(
      <Wrapper>
        <SettingsScreen />
      </Wrapper>
    );

    fireEvent.change(screen.getByPlaceholderText('e.g. 192.168.1.15:8443'), {
      target: { value: 'http://192.168.1.50:5000' },
    });
    fireEvent.click(screen.getByText('Lưu & Kết Nối'));

    expect(screen.getByText(/chỉ hỗ trợ kết nối Bảo mật \(HTTPS :8443\)/)).toBeTruthy();
    expect(streamUrls).toHaveLength(0);
  });
});
