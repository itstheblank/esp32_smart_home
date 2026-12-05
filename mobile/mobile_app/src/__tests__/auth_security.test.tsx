// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React, { useEffect } from 'react';
import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/react';
import { ThemeProvider } from '../context/ThemeContext';
import { I18nProvider } from '../context/I18nContext';
import { MqttProvider, useMqtt, MqttContextValue } from '../context/MqttContext';
import { DeviceProvider } from '../context/DeviceContext';
import { LogProvider, useAppLogs } from '../context/LogContext';
import { SettingsScreen } from '../screens/SettingsScreen';
import { ActivityLogScreen } from '../screens/ActivityLogScreen';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { pahoMock } from './pahoMock';

vi.mock('paho-mqtt', async () => {
  const { MockPahoClient, MockPahoMessage } = await import('./pahoMock');
  return { default: { Client: MockPahoClient, Message: MockPahoMessage } };
});

// Session-only secrets used across every assertion below.
const MQTT_PASSWORD = 'mobile-pass-secret';
const API_TOKEN = 'api-token-secret';

// Server history sync + RFID whitelist must never hit the real network.
const fetchMock = vi.fn(async () => ({
  ok: true,
  status: 200,
  text: async () => '[]',
}));

let mqttControls: MqttContextValue | null = null;
// Module-level mirror of the LogContext ring buffer (props are frozen by
// React in dev mode, so the probe must live outside the element tree).
let latestLogs: unknown[] = [];

function MqttHarness() {
  const mqtt = useMqtt();
  useEffect(() => {
    mqttControls = mqtt;
  }, [mqtt]);
  return null;
}

function LogHarness() {
  const { logs } = useAppLogs();
  useEffect(() => {
    latestLogs = logs;
  }, [logs]);
  return null;
}

// Mirrors AppRoot's broker-status watcher: the organic path that produces
// ActivityLogScreen entries around MQTT connect/disconnect transitions.
function BrokerLogWatcher() {
  const { isConnected } = useMqtt();
  const { appendLog } = useAppLogs();
  useEffect(() => {
    if (isConnected) {
      appendLog('SYSTEM', 'INFO', 'LOG_BROKER_CONNECTED');
    }
  }, [isConnected, appendLog]);
  return null;
}

function TestTree({ children }: { children?: React.ReactNode }) {
  return (
    <ThemeProvider>
      <I18nProvider initialLang="en">
        <MqttProvider>
          <DeviceProvider>
            <LogProvider>
              <MqttHarness />
              <LogHarness />
              <BrokerLogWatcher />
              {children}
            </LogProvider>
          </DeviceProvider>
        </MqttProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

beforeEach(async () => {
  pahoMock.reset('success');
  window.localStorage.clear();
  await AsyncStorage.clear();
  latestLogs = [];
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('MqttContext MQTT credentials (Task 4)', () => {
  it('passes userName/password/useSSL to Paho only when a username is set', () => {
    render(<TestTree />);
    expect(mqttControls).not.toBeNull();

    act(() => {
      mqttControls!.connect({
        host: '192.168.1.50',
        port: 8084,
        username: 'mobile',
        password: MQTT_PASSWORD,
        useSsl: true,
      });
    });

    const client = pahoMock.lastClient();
    expect(client.options?.userName).toBe('mobile');
    expect(client.options?.password).toBe(MQTT_PASSWORD);
    expect(client.options?.useSSL).toBe(true);
    expect(client.options?.password).not.toContain('undefined');
  });

  it('keeps the anonymous connect payload unchanged when no username is set', () => {
    render(<TestTree />);

    act(() => {
      mqttControls!.connect({ host: '192.168.1.50', port: 8083, useSsl: false });
    });

    const client = pahoMock.lastClient();
    expect(client.options?.userName).toBeUndefined();
    expect(client.options?.password).toBeUndefined();
    expect(client.options?.useSSL).toBe(false);

    act(() => {
      mqttControls!.connect({ host: '192.168.1.50', username: '   ' });
    });
    expect(pahoMock.lastClient().options?.userName).toBeUndefined();
  });

  it('never puts secrets into lastError on failed connects', () => {
    pahoMock.reset('fail');
    render(<TestTree />);

    act(() => {
      mqttControls!.connect({
        host: '192.168.1.50',
        username: 'mobile',
        password: MQTT_PASSWORD,
        apiToken: API_TOKEN,
      });
    });

    expect(mqttControls!.lastError).toBe('amqtt: connection refused');
    expect(mqttControls!.lastError).not.toContain(MQTT_PASSWORD);
    expect(mqttControls!.lastError).not.toContain(API_TOKEN);
  });
});

describe('Secret persistence exclusion (Task 4)', () => {
  it('persists username/useSsl but excludes password/apiToken from localStorage', () => {
    render(<TestTree />);

    act(() => {
      mqttControls!.connect({
        host: '10.0.0.5',
        port: 8084,
        username: 'mobile',
        password: MQTT_PASSWORD,
        apiToken: API_TOKEN,
        useSsl: true,
      });
    });

    const raw = window.localStorage.getItem('MQTT_BROKER_CONFIG');
    expect(raw).not.toBeNull();
    const stored = JSON.parse(raw!);
    expect(stored.host).toBe('10.0.0.5');
    expect(stored.username).toBe('mobile');
    expect(stored.useSsl).toBe(true);
    expect(stored.password).toBeUndefined();
    expect(stored.apiToken).toBeUndefined();
    // Defense in depth: raw serialized payload must not contain the secrets.
    expect(raw).not.toContain(MQTT_PASSWORD);
    expect(raw).not.toContain(API_TOKEN);
  });

  it('persists username but never secrets via AsyncStorage (updateConfig path)', async () => {
    render(<TestTree />);

    act(() => {
      mqttControls!.updateConfig({
        username: 'esp32',
        password: MQTT_PASSWORD,
        apiToken: API_TOKEN,
      });
    });

    await waitFor(async () => {
      const raw = await AsyncStorage.getItem('MQTT_BROKER_CONFIG');
      expect(raw).not.toBeNull();
      expect(raw).toContain('esp32');
      expect(raw).not.toContain(MQTT_PASSWORD);
      expect(raw).not.toContain(API_TOKEN);
    });

    // The in-memory context still carries the secrets for this session.
    expect(mqttControls!.brokerConfig.password).toBe(MQTT_PASSWORD);
    expect(mqttControls!.apiToken).toBe(API_TOKEN);
  });
});

describe('SettingsScreen auth inputs (Task 4)', () => {
  it('renders username/password/WSS/API-token fields and connects with them', async () => {
    render(
      <TestTree>
        <SettingsScreen />
      </TestTree>
    );

    const usernameInput = screen.getByTestId('cfg-username-input');
    const passwordInput = screen.getByTestId('cfg-password-input');
    const sslSwitch = screen.getByTestId('cfg-ssl-switch');
    const apiTokenInput = screen.getByTestId('cfg-api-token-input');

    fireEvent.change(usernameInput, { target: { value: 'mobile' } });
    fireEvent.change(passwordInput, { target: { value: MQTT_PASSWORD } });
    fireEvent.click(sslSwitch);
    fireEvent.change(apiTokenInput, { target: { value: API_TOKEN } });

    fireEvent.click(screen.getByText('Save & Connect'));

    await waitFor(() => {
      expect(mqttControls!.brokerConfig.username).toBe('mobile');
    });
    expect(mqttControls!.brokerConfig.password).toBe(MQTT_PASSWORD);
    expect(mqttControls!.brokerConfig.useSsl).toBe(true);
    expect(mqttControls!.brokerConfig.apiToken).toBe(API_TOKEN);

    const client = pahoMock.lastClient();
    expect(client.options?.userName).toBe('mobile');
    expect(client.options?.password).toBe(MQTT_PASSWORD);
    expect(client.options?.useSSL).toBe(true);

    // Secrets still excluded from persistence after the Settings save flow.
    const raw = window.localStorage.getItem('MQTT_BROKER_CONFIG') ?? '';
    expect(raw).not.toContain(MQTT_PASSWORD);
    expect(raw).not.toContain(API_TOKEN);
    const stored = JSON.parse(raw || '{}');
    expect(stored.username).toBe('mobile');
    expect(stored.useSsl).toBe(true);
  });

  it('masks the secret inputs (secureTextEntry)', () => {
    render(
      <TestTree>
        <SettingsScreen />
      </TestTree>
    );
    const passwordInput = screen.getByTestId('cfg-password-input') as HTMLInputElement;
    const apiTokenInput = screen.getByTestId('cfg-api-token-input') as HTMLInputElement;
    expect(passwordInput.getAttribute('type')).toBe('password');
    expect(apiTokenInput.getAttribute('type')).toBe('password');
  });
});

describe('Credential leak guards (Task 4)', () => {
  it('never logs password/apiToken through console during connect flows', async () => {
    const consoleSpies = ['log', 'info', 'warn', 'error', 'debug'].map((level) =>
      vi.spyOn(console, level as 'log').mockImplementation(() => {})
    );

    try {
      render(<TestTree />);
      act(() => {
        mqttControls!.connect({
          host: '192.168.1.50',
          username: 'mobile',
          password: MQTT_PASSWORD,
          apiToken: API_TOKEN,
        });
      });
      // Failure path exercises onFailure -> setLastError.
      pahoMock.reset('fail');
      act(() => {
        mqttControls!.connect({
          host: '192.168.1.60',
          username: 'mobile',
          password: MQTT_PASSWORD,
        });
      });

      const allCalls = consoleSpies.flatMap((spy) =>
        spy.mock.calls.map((c) => c.map(String).join(' '))
      );
      expect(allCalls.length).toBeGreaterThanOrEqual(0); // spies active; assert below
      for (const line of allCalls) {
        expect(line).not.toContain(MQTT_PASSWORD);
        expect(line).not.toContain(API_TOKEN);
      }
    } finally {
      consoleSpies.forEach((spy) => spy.mockRestore());
    }
  });

  it('never surfaces password/apiToken in LogContext or ActivityLogScreen', async () => {
    render(
      <TestTree>
        <ActivityLogScreen />
      </TestTree>
    );

    // Broker connect + LWT transitions generate the log entries organically.
    act(() => {
      mqttControls!.connect({
        host: '192.168.1.50',
        username: 'mobile',
        password: MQTT_PASSWORD,
        apiToken: API_TOKEN,
      });
    });

    await waitFor(() => {
      expect(latestLogs.length).toBeGreaterThan(0);
    });

    const serialized = JSON.stringify(latestLogs);
    expect(serialized).not.toContain(MQTT_PASSWORD);
    expect(serialized).not.toContain(API_TOKEN);

    // Rendered Events screen must not show the secrets either.
    expect(document.body.textContent).not.toContain(MQTT_PASSWORD);
    expect(document.body.textContent).not.toContain(API_TOKEN);
  });
});
