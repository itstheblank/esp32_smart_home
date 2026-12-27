// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { SettingsScreen } from '../screens/SettingsScreen';

const mocks = vi.hoisted(() => ({
  showToast: vi.fn((_request: { type: string }) => true),
  triggerFeedback: vi.fn(),
  saveApiToken: vi.fn(),
  updateServerApiConfig: vi.fn(),
  connect: vi.fn(),
  changePin: vi.fn(async () => true),
  setPin: vi.fn(async () => true),
}));

vi.mock('../context/FeedbackContext', () => ({
  useFeedback: () => ({
    activeToast: null,
    showToast: mocks.showToast,
    dismissToast: vi.fn(),
    triggerFeedback: mocks.triggerFeedback,
    enterSyncGrace: vi.fn(),
  }),
}));

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({
    authReady: true,
    hasPin: true,
    biometricAvailable: false,
    biometricEnabled: false,
    lockout: { failures: 0, lockedUntilMs: 0 },
    canAttemptNow: true,
    remainingLockoutMs: 0,
    pinPromptVisible: false,
    lastVerifyFailed: false,
    setPin: mocks.setPin,
    changePin: mocks.changePin,
    clearPin: vi.fn(async () => undefined),
    verifyPin: vi.fn(async () => true),
    setBiometricEnabled: vi.fn(),
    requireUnlock: vi.fn(async () => true),
    closePinPrompt: vi.fn(),
  }),
}));

vi.mock('../context/ServerApiContext', () => ({
  useServerApi: () => ({
    client: {},
    config: { scheme: 'https', serverPort: 8443, authTokenRef: 'sm_server_api_token' },
    updateServerApiConfig: mocks.updateServerApiConfig,
    saveApiToken: mocks.saveApiToken,
    serverAuthRequired: false,
    reportAuthRequired: vi.fn(),
    acknowledgeAuthRequired: vi.fn(),
  }),
}));

vi.mock('../context/MqttContext', () => ({
  useMqtt: () => ({
    status: 'DISCONNECTED',
    isConnected: false,
    isNetworkOffline: false,
    config: {
      host: '192.168.137.1',
      clientId: 'App_Mobile_test',
    },
    brokerConfig: {
      host: '192.168.137.1',
      clientId: 'App_Mobile_test',
    },
    lastError: null,
    lastDiagnosticError: null,
    reconnectAttempt: 0,
    nextRetryAtMs: null,
    reconnectCount: 0,
    sessionGen: 1,
    connect: mocks.connect,
    reconnect: vi.fn(),
    disconnect: vi.fn(),
    publish: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    updateConfig: vi.fn(),
  }),
  DEFAULT_BROKER_CONFIG: {
    host: '192.168.137.1',
    clientId: 'App_Mobile_test',
  },
}));

vi.mock('../context/DeviceContext', () => ({
  useDevice: () => ({
    esp32Online: null,
    lightFsm: 'OFF',
    doorFsm: 'CLOSED',
    diagnostics: {
      lastRttMs: null,
      lastTelemetryAtMs: null,
      malformedPayloadCount: 0,
      lightRetryCount: 0,
      conflictOverrideCount: 0,
    },
  }),
}));

vi.mock('../context/ThemeContext', () => ({
  useTheme: () => ({
    theme: {
      appBackground: '#FFFFFF',
      surfaceCard: '#FFFFFF',
      textPrimary: '#111216',
      textSecondary: '#4B5563',
      textMuted: '#9CA3AF',
    },
    isDarkMode: false,
  }),
}));

vi.mock('../context/I18nContext', () => ({
  useI18n: () => ({ t: (key: string) => key, lang: 'en' }),
}));

vi.mock('../context/PreferencesContext', () => ({
  usePreferences: () => ({
    notifCfg: {
      doorToggle: true,
      lightToggle: true,
      securityAck: true,
      brokerStatus: true,
      deniedAlert: true,
      doorOpen: true,
      doorOpenThresholdSec: 60,
      motionAlert: true,
      lwtAlert: true,
    },
    sensoryCfg: {
      hapticsEnabled: true,
      soundEnabled: true,
      uiClickSounds: false,
      soundVolume: 'normal',
    },
    toggleNotif: vi.fn(),
    setDoorOpenThresholdSec: vi.fn(),
    toggleSensoryFlag: vi.fn(),
    setSoundVolume: vi.fn(),
  }),
}));

const TOKEN_INPUT_PLACEHOLDER = 'cfgApiTokenSavedPlaceholder';
const SAVE_BUTTON_LABEL = 'btnSaveConnect';

async function fillTokenAndPressSave(token: string): Promise<void> {
  const input = screen.getByPlaceholderText(TOKEN_INPUT_PLACEHOLDER);
  fireEvent.change(input, { target: { value: token } });
  fireEvent.click(screen.getByText(SAVE_BUTTON_LABEL));
  // Save & Connect now awaits the config persist before reaching the token
  // save — let the async handler advance to the SecureStore write first.
  await waitFor(() => expect(mocks.saveApiToken).toHaveBeenCalledWith(token));
}

describe('SettingsScreen API token save feedback (Phase F review — Low #4)', () => {
  beforeEach(() => {
    mocks.showToast.mockClear();
    mocks.triggerFeedback.mockClear();
    mocks.saveApiToken.mockReset();
    mocks.updateServerApiConfig.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('[SaveToken][OrderedToast] shows the success toast only AFTER saveApiToken resolves and BEFORE connect() runs (M-2)', async () => {
    let resolveSave!: () => void;
    mocks.saveApiToken.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        })
    );

    render(<SettingsScreen />);
    const validToken = 'test-valid-'.padEnd(24, '0');
    await fillTokenAndPressSave(validToken);

    expect(mocks.saveApiToken).toHaveBeenCalledWith(validToken);
    // The SecureStore write is still in flight: no "Saved" feedback AND no connect() yet (M-2)
    expect(mocks.showToast).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();

    resolveSave();

    await waitFor(() => expect(mocks.showToast).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.connect).toHaveBeenCalledTimes(1));
    const [request] = mocks.showToast.mock.calls[0] ?? [];
    expect(request?.type).toBe('success');
    expect(mocks.saveApiToken.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.showToast.mock.invocationCallOrder[0]
    );
    expect(mocks.saveApiToken.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.connect.mock.invocationCallOrder[0]
    );
  });

  it('[SaveToken][ErrorFeedback] surfaces an error toast when SecureStore write fails and preserves input (M-2)', async () => {
    mocks.saveApiToken.mockRejectedValueOnce(new Error('securestore write failed'));

    render(<SettingsScreen />);
    const validToken = 'test-broken-'.padEnd(24, '0');
    await fillTokenAndPressSave(validToken);

    await waitFor(() => expect(mocks.showToast).toHaveBeenCalledTimes(1));
    const [request] = mocks.showToast.mock.calls[0] ?? [];
    expect(request?.type).toBe('error');
    const input = screen.getByPlaceholderText(TOKEN_INPUT_PLACEHOLDER) as HTMLInputElement;
    expect(input.value).toBe(validToken);
  });

  it('[SaveToken][Validation][M-4] rejects tokens shorter than 16 chars inline without calling saveApiToken or connect', async () => {
    render(<SettingsScreen />);
    const input = screen.getByPlaceholderText(TOKEN_INPUT_PLACEHOLDER);
    fireEvent.change(input, { target: { value: 'short-tok' } });
    fireEvent.click(screen.getByText(SAVE_BUTTON_LABEL));

    expect(await screen.findByText('cfgInvalidTokenError')).toBeDefined();
    expect(mocks.saveApiToken).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it('[SaveToken][FieldReset] clears the write-only token field after the save attempt succeeds', async () => {
    mocks.saveApiToken.mockResolvedValue(undefined);

    render(<SettingsScreen />);
    await fillTokenAndPressSave('tok-clear-me-1234567890');

    await waitFor(() => {
      const input = screen.getByPlaceholderText(TOKEN_INPUT_PLACEHOLDER) as HTMLInputElement;
      expect(input.value).toBe('');
    });
  });
});

describe('SettingsScreen Save & Connect ordering race (Round 1 review — WSS→SSE migration)', () => {
  beforeEach(() => {
    mocks.showToast.mockClear();
    mocks.triggerFeedback.mockClear();
    mocks.saveApiToken.mockReset();
    mocks.updateServerApiConfig.mockReset();
    mocks.connect.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('[SaveConnect][Ordering] connect() runs only AFTER the updateServerApiConfig persist resolves', async () => {
    let resolvePersist!: () => void;
    mocks.updateServerApiConfig.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePersist = resolve;
        })
    );

    render(<SettingsScreen />);
    fireEvent.change(screen.getByPlaceholderText('e.g. 192.168.1.15:8443'), {
      target: { value: '10.0.0.9:8443' },
    });
    fireEvent.click(screen.getByText(SAVE_BUTTON_LABEL));

    // The persist is still in flight: connect must NOT have run yet
    expect(mocks.updateServerApiConfig).toHaveBeenCalledTimes(1);
    expect(mocks.connect).not.toHaveBeenCalled();

    resolvePersist();
    await waitFor(() => expect(mocks.connect).toHaveBeenCalledTimes(1));
    expect(mocks.updateServerApiConfig.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.connect.mock.invocationCallOrder[0]
    );
    expect(mocks.connect).toHaveBeenCalledWith({ host: '10.0.0.9' });
  });

  it('[SaveConnect][Ordering][Resolved] connect() follows a resolved persist in the same tick', async () => {
    mocks.updateServerApiConfig.mockResolvedValue(undefined);

    render(<SettingsScreen />);
    fireEvent.click(screen.getByText(SAVE_BUTTON_LABEL));

    await waitFor(() => expect(mocks.connect).toHaveBeenCalledTimes(1));
    expect(mocks.updateServerApiConfig.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.connect.mock.invocationCallOrder[0]
    );
    // The mocked fallback broker host + default port feeds parseServerUrlInput → host & port
    expect(mocks.connect).toHaveBeenCalledWith({ host: '192.168.137.1' });
    expect(mocks.updateServerApiConfig).toHaveBeenCalledWith({
      scheme: 'https',
      serverHost: '192.168.137.1',
      serverPort: 8443,
    });
  });
});

describe('SettingsScreen Change PIN flow (Phase G review — H2)', () => {
  beforeEach(() => {
    mocks.showToast.mockClear();
    mocks.triggerFeedback.mockClear();
    mocks.changePin.mockClear();
    mocks.setPin.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('[ChangePin][CurrentPinFirst] with a configured PIN, Change PIN reveals the current-PIN field and saving routes through changePin(current, new)', async () => {
    render(<SettingsScreen />);

    // hasPin=true in the mock → the button label is the change-PIN key
    fireEvent.click(screen.getByText('securityChangePinBtn'));

    // The change-mode form demands the CURRENT PIN before anything else
    expect(await screen.findByTestId('pinEnrollCurrent')).toBeDefined();

    fireEvent.change(screen.getByTestId('pinEnrollCurrent'), { target: { value: '246810' } });
    fireEvent.change(screen.getByTestId('pinEnrollInput'), { target: { value: '135790' } });
    fireEvent.change(screen.getByTestId('pinEnrollConfirm'), { target: { value: '135790' } });
    fireEvent.click(screen.getByText('authBtnSavePin'));

    await waitFor(() => expect(mocks.changePin).toHaveBeenCalledTimes(1));
    expect(mocks.changePin).toHaveBeenCalledWith('246810', '135790');
    expect(mocks.setPin).not.toHaveBeenCalled();
  });

  it('[ChangePin][FailedAttempt] a rejected change (wrong current PIN) keeps the form open with the error and skips the success toast', async () => {
    mocks.changePin.mockResolvedValueOnce(false);

    render(<SettingsScreen />);
    fireEvent.click(screen.getByText('securityChangePinBtn'));
    await screen.findByTestId('pinEnrollCurrent');

    fireEvent.change(screen.getByTestId('pinEnrollCurrent'), { target: { value: '000000' } });
    fireEvent.change(screen.getByTestId('pinEnrollInput'), { target: { value: '135790' } });
    fireEvent.change(screen.getByTestId('pinEnrollConfirm'), { target: { value: '135790' } });
    fireEvent.click(screen.getByText('authBtnSavePin'));

    await waitFor(() => expect(screen.getByText('authPinChangeFailed')).toBeDefined());
    expect(mocks.showToast).not.toHaveBeenCalled();
  });
});
