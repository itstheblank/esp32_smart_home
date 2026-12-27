// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, waitFor, cleanup } from '@testing-library/react';
import AppRoot from '../AppRoot';

const mocks = vi.hoisted(() => ({
  migrateSecretsToSecureStorage: vi.fn(async () => undefined),
  migrateLegacyBrokerConfig: vi.fn(async () => undefined),
  loadUnlockedState: vi.fn(async () => null),
  loadSavedTab: vi.fn(async () => null),
  saveUnlockedState: vi.fn(async () => true),
  saveTab: vi.fn(async () => true),
}));

vi.mock('../services/appStorage', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    migrateSecretsToSecureStorage: mocks.migrateSecretsToSecureStorage,
    migrateLegacyBrokerConfig: mocks.migrateLegacyBrokerConfig,
    loadUnlockedState: mocks.loadUnlockedState,
    loadSavedTab: mocks.loadSavedTab,
    saveUnlockedState: mocks.saveUnlockedState,
    saveTab: mocks.saveTab,
  };
});

// Context providers: pass-through shells with minimal hooks for MainApp
type Children = { children: React.ReactNode };

vi.mock('../context/ThemeContext', () => ({
  ThemeProvider: ({ children }: Children) => children,
  useTheme: () => ({ isDarkMode: false, theme: { appBackground: '#FFFFFF' } }),
}));

vi.mock('../context/I18nContext', () => ({
  I18nProvider: ({ children }: Children) => children,
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('../context/AuthContext', () => ({
  AuthProvider: ({ children }: Children) => children,
  useAuth: () => ({ authReady: true, hasPin: true }),
}));

vi.mock('../context/PreferencesContext', () => ({
  PreferencesProvider: ({ children }: Children) =>
    React.createElement('div', null, children),
}));

vi.mock('../context/FeedbackContext', () => ({
  FeedbackProvider: ({ children }: Children) => children,
  useFeedback: () => ({ activeToast: null, dismissToast: vi.fn(), triggerFeedback: vi.fn() }),
}));

const mqttMocks = vi.hoisted(() => ({
  connect: vi.fn(),
  disconnect: vi.fn(),
}));

vi.mock('../context/MqttContext', () => ({
  MqttProvider: ({ children }: Children) => React.createElement('div', null, children),
  useMqtt: () => mqttMocks,
}));

vi.mock('../context/ServerApiContext', () => ({
  ServerApiProvider: ({ children }: Children) => React.createElement('div', null, children),
}));

vi.mock('../context/DeviceContext', () => ({
  DeviceProvider: ({ children }: Children) => React.createElement('div', null, children),
}));

vi.mock('../context/LogContext', () => ({
  LogProvider: ({ children }: Children) => React.createElement('div', null, children),
}));

// Screens & chrome: inert stubs (boot wiring is under test, not their rendering)
vi.mock('../screens/SplashScreen', () => ({ SplashScreen: () => null }));
vi.mock('../screens/DashboardScreen', () => ({ DashboardScreen: () => null }));
vi.mock('../screens/ActivityLogScreen', () => ({ ActivityLogScreen: () => null }));
vi.mock('../screens/SettingsScreen', () => ({ SettingsScreen: () => null }));
vi.mock('../components/navigation/AppHeader', () => ({ AppHeader: () => null }));
vi.mock('../components/navigation/FloatingDockBar', () => ({ FloatingDockBar: () => null }));
vi.mock('../components/common/InAppNotificationToast', () => ({
  InAppNotificationToast: () => null,
}));

describe('AppRoot boot-time legacy migrations (Round 1 review — WSS→SSE cleanup wiring)', () => {
  beforeEach(() => {
    mocks.migrateSecretsToSecureStorage.mockClear();
    mocks.migrateLegacyBrokerConfig.mockClear();
    mocks.loadUnlockedState.mockClear();
    mocks.loadSavedTab.mockClear();
    if (typeof window !== 'undefined' && window.localStorage) window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it('[Boot][LegacyBroker] invokes migrateLegacyBrokerConfig() on mount, right after migrateSecretsToSecureStorage()', async () => {
    render(<AppRoot />);

    await waitFor(() => {
      expect(mocks.migrateSecretsToSecureStorage).toHaveBeenCalledTimes(1);
      expect(mocks.migrateLegacyBrokerConfig).toHaveBeenCalledTimes(1);
    });

    expect(
      mocks.migrateSecretsToSecureStorage.mock.invocationCallOrder[0]
    ).toBeLessThan(mocks.migrateLegacyBrokerConfig.mock.invocationCallOrder[0]);
  });

  it('[Boot][LegacyBroker][BestEffort] a rejecting legacy migration never breaks boot', async () => {
    mocks.migrateLegacyBrokerConfig.mockRejectedValueOnce(
      new Error('securestore legacy cleanup failed')
    );

    render(<AppRoot />);

    await waitFor(() => expect(mocks.migrateSecretsToSecureStorage).toHaveBeenCalledTimes(1));
    // Let the rejected promise settle: no unhandled rejection escapes boot
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('[Boot][Security][H-6] never calls mqtt.connect() before SplashScreen verification completes', async () => {
    mqttMocks.connect.mockClear();
    render(<AppRoot />);
    await waitFor(() => expect(mocks.migrateSecretsToSecureStorage).toHaveBeenCalledTimes(1));
    expect(mqttMocks.connect).not.toHaveBeenCalled();
  });
});
