// @vitest-environment happy-dom
/**
 * Door unlock gate — Phase 5G (Task G2) UI suite.
 *
 * Safety + security invariants:
 *  - DOOR OPEN tap while locked → gate appears, NO MQTT command published
 *  - DOOR OPEN after unlock (correct PIN) → command published
 *  - DOOR CLOSE is ALWAYS ungated (user can always close the door), even locked
 *  - voice "mở cửa" (DOOR OPEN, requiresConfirmation) passes the same gate
 *  - SplashScreen enforces first-run PIN enrolment and verify-on-entry
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { ThemeProvider } from '../context/ThemeContext';
import { I18nProvider } from '../context/I18nContext';
import { AuthProvider } from '../context/AuthContext';
import { DeviceProvider } from '../context/DeviceContext';
import { LogProvider } from '../context/LogContext';
import { MqttProvider } from '../context/MqttContext';
import { ServerApiProvider } from '../context/ServerApiContext';
import { PreferencesProvider } from '../context/PreferencesContext';
import { FeedbackProvider } from '../context/FeedbackContext';
import { useMqttCommand } from '../hooks/useMqttCommand';
import { parseVoiceCommand } from '../services/voiceCommandParser';
import { DoorSecurityCard } from '../components/cards/DoorSecurityCard';
import { SplashScreen } from '../screens/SplashScreen';
import { SECURE_KEYS } from '../services/secureStorage';
import { hashPinAsync } from '../services/unlockGate';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { CommandExecutionResult } from '../services/commandOrchestrator';

const TEST_PIN = '246810';
const TEST_SALT = 'aabbccddeeff0011';
const UNLOCK_BTN_VI = 'Mở Khóa';
const CANCEL_BTN_VI = 'Hủy';
const ENTER_BTN_VI = 'Vào Dashboard →';

async function seedPin(): Promise<void> {
  const hash = await hashPinAsync(TEST_PIN, TEST_SALT);
  await SecureStore.setItemAsync(
    SECURE_KEYS.AUTH_PIN_CREDENTIAL,
    JSON.stringify({ version: 1, salt: TEST_SALT, hash })
  );
}

async function resetStorages(): Promise<void> {
  (
    SecureStore as unknown as { __clearSecureStoreMockStore?: () => void }
  ).__clearSecureStoreMockStore?.();
  await AsyncStorage.clear();
  if (typeof window !== 'undefined' && window.localStorage) window.localStorage.clear();
}

const originalOs = Platform.OS;

/** Route secureGetItem/secureSetItem through the SecureStore mock (native path). */
const useNativeSecureStore = () => {
  beforeEach(async () => {
    await resetStorages();
    Platform.OS = 'ios';
  });
  afterEach(() => {
    Platform.OS = originalOs;
    cleanup();
  });
};

vi.mock('../context/DeviceContext', () => ({
  useDevice: () => ({
    doorFsm: (globalThis as any).__testDoorFsm ?? 'CLOSED',
    lightFsm: 'OFF',
    canSendCommands: (globalThis as any).__testCanSendCommands ?? true,
    brokerConnected: (globalThis as any).__testBrokerConnected ?? true,
    esp32Online: (globalThis as any).__testEsp32Online ?? true,
    resetDoorJam: vi.fn(),
    doorOpenedAt: null,
    lastDoorOrigin: null,
    lastDoorChangedAt: null,
    sendLightCommand: vi.fn(),
    sendDoorCommand: (globalThis as any).__testSendDoorCommand ?? vi.fn(),
    confirmLightState: vi.fn(),
    confirmDoorState: vi.fn(),
  }),
}));

vi.mock('../context/PreferencesContext', () => ({
  PreferencesProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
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

function TestWrapper({ children }: { children: React.ReactNode }) {
  return (
    <ThemeProvider>
      <I18nProvider>
        <FeedbackProvider>
          <AuthProvider>
            <LogProvider>
              <ServerApiProvider>
                <MqttProvider>
                  <PreferencesProvider>{children}</PreferencesProvider>
                </MqttProvider>
              </ServerApiProvider>
            </LogProvider>
          </AuthProvider>
        </FeedbackProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

async function typePinAndUnlock(pin: string = TEST_PIN): Promise<void> {
  const input = await screen.findByPlaceholderText('Nhập mã PIN');
  fireEvent.change(input, { target: { value: pin } });
  fireEvent.click(screen.getByText(UNLOCK_BTN_VI));
}

describe('DoorSecurityCard — DOOR OPEN gate (Phase 5G)', () => {
  useNativeSecureStore();

  let sendDoorCommand: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    sendDoorCommand = vi.fn().mockResolvedValue({ success: true });
    (globalThis as any).__testSendDoorCommand = sendDoorCommand;
    (globalThis as any).__testDoorFsm = 'CLOSED';
  });

  afterEach(() => {
    delete (globalThis as any).__testSendDoorCommand;
    delete (globalThis as any).__testDoorFsm;
  });

  it('[Gate][Locked] OPEN tap with a configured PIN shows the unlock gate and NEVER publishes', async () => {
    await seedPin();
    render(
      <TestWrapper>
        <DoorSecurityCard />
      </TestWrapper>
    );

    fireEvent.click(screen.getByText('Cửa Thông Minh'));

    // Gate appears…
    expect(await screen.findByText(UNLOCK_BTN_VI)).toBeDefined();
    // …and the OPEN command is never dispatched while locked
    await new Promise((r) => setTimeout(r, 25));
    expect(sendDoorCommand).not.toHaveBeenCalled();
  });

  it('[Gate][Unlock] OPEN tap + correct PIN publishes the DOOR OPEN command exactly once', async () => {
    await seedPin();
    render(
      <TestWrapper>
        <DoorSecurityCard />
      </TestWrapper>
    );

    fireEvent.click(screen.getByText('Cửa Thông Minh'));
    await typePinAndUnlock();

    await waitFor(() => expect(sendDoorCommand).toHaveBeenCalledTimes(1));
    expect(sendDoorCommand).toHaveBeenCalledWith('OPEN');
    await waitFor(() => expect(screen.queryByText(UNLOCK_BTN_VI)).toBeNull());
  });

  it('[Gate][WrongPin] OPEN tap + wrong PIN keeps the command unpublished and shows the gate', async () => {
    await seedPin();
    render(
      <TestWrapper>
        <DoorSecurityCard />
      </TestWrapper>
    );

    fireEvent.click(screen.getByText('Cửa Thông Minh'));
    await typePinAndUnlock('000000');

    await waitFor(() => expect(screen.getByText('Mã PIN không đúng.')).toBeDefined());
    expect(sendDoorCommand).not.toHaveBeenCalled();
  });

  it('[Safety][Close] DOOR CLOSE stays ungated even while locked — user can always close', async () => {
    await seedPin();
    (globalThis as any).__testDoorFsm = 'OPEN';
    render(
      <TestWrapper>
        <DoorSecurityCard />
      </TestWrapper>
    );

    fireEvent.click(screen.getByText('Cửa Thông Minh'));

    await waitFor(() => expect(sendDoorCommand).toHaveBeenCalledTimes(1));
    expect(sendDoorCommand).toHaveBeenCalledWith('CLOSE');
    expect(screen.queryByText(UNLOCK_BTN_VI)).toBeNull();
  });

  it('[Gate][Cancel] cancelling the gate never publishes the OPEN command', async () => {
    await seedPin();
    render(
      <TestWrapper>
        <DoorSecurityCard />
      </TestWrapper>
    );

    fireEvent.click(screen.getByText('Cửa Thông Minh'));
    await typePinAndUnlock('000000'); // fail once → gate stays open
    await screen.findByText('Mã PIN không đúng.');
    fireEvent.click(screen.getByText(CANCEL_BTN_VI));

    await waitFor(() => expect(screen.queryByText(UNLOCK_BTN_VI)).toBeNull());
    expect(sendDoorCommand).not.toHaveBeenCalled();
  });
});

describe('Offline DOOR OPEN — reachability checked BEFORE the unlock prompt (Phase G L5)', () => {
  useNativeSecureStore();

  let sendDoorCommand: ReturnType<typeof vi.fn>;

  function CommandProbe({ onResult }: { onResult: (r: CommandExecutionResult) => void }) {
    const { sendDoorCommand } = useMqttCommand();
    return (
      <button
        onClick={() => {
          void sendDoorCommand('OPEN').then(onResult);
        }}
      >
        CMD_PROBE
      </button>
    );
  }

  beforeEach(() => {
    sendDoorCommand = vi.fn().mockResolvedValue({ success: true });
    (globalThis as any).__testSendDoorCommand = sendDoorCommand;
  });

  afterEach(() => {
    delete (globalThis as any).__testSendDoorCommand;
    delete (globalThis as any).__testCanSendCommands;
    delete (globalThis as any).__testBrokerConnected;
    delete (globalThis as any).__testEsp32Online;
  });

  it('[L5][BrokerDown] offline tap returns BROKER_DOWN without prompting the unlock gate or publishing', async () => {
    await seedPin();
    (globalThis as any).__testCanSendCommands = false;
    (globalThis as any).__testBrokerConnected = false;
    const onResult = vi.fn();
    render(
      <TestWrapper>
        <CommandProbe onResult={onResult} />
      </TestWrapper>
    );

    fireEvent.click(screen.getByText('CMD_PROBE'));

    await waitFor(() =>
      expect(onResult).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, reason: 'BROKER_DOWN' })
      )
    );
    // The user is NEVER prompted while offline
    expect(screen.queryByText(UNLOCK_BTN_VI)).toBeNull();
    expect(screen.queryByPlaceholderText('Nhập mã PIN')).toBeNull();
    expect((globalThis as any).__testSendDoorCommand).not.toHaveBeenCalled();
  });

  it('[L5][Esp32Offline] broker up but ESP32 offline returns ESP32_OFFLINE and still skips the prompt', async () => {
    await seedPin();
    (globalThis as any).__testCanSendCommands = false;
    (globalThis as any).__testBrokerConnected = true;
    (globalThis as any).__testEsp32Online = false;
    const onResult = vi.fn();
    render(
      <TestWrapper>
        <CommandProbe onResult={onResult} />
      </TestWrapper>
    );

    fireEvent.click(screen.getByText('CMD_PROBE'));

    await waitFor(() =>
      expect(onResult).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, reason: 'ESP32_OFFLINE' })
      )
    );
    expect(screen.queryByText(UNLOCK_BTN_VI)).toBeNull();
    expect((globalThis as any).__testSendDoorCommand).not.toHaveBeenCalled();
  });

  it('[L5][Online] with reachability restored the gate behaves exactly as before (prompt then publish)', async () => {
    await seedPin();
    (globalThis as any).__testCanSendCommands = true;
    const onResult = vi.fn();
    render(
      <TestWrapper>
        <CommandProbe onResult={onResult} />
      </TestWrapper>
    );

    fireEvent.click(screen.getByText('CMD_PROBE'));
    expect(await screen.findByText(UNLOCK_BTN_VI)).toBeDefined();
    await typePinAndUnlock();

    await waitFor(() =>
      expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ success: true }))
    );
  });
});

describe('Voice DOOR OPEN — same requireUnlock gate (Phase 5G)', () => {
  useNativeSecureStore();

  let sendDoorCommand: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    sendDoorCommand = vi.fn().mockResolvedValue({ success: true });
    (globalThis as any).__testSendDoorCommand = sendDoorCommand;
  });

  afterEach(() => {
    delete (globalThis as any).__testSendDoorCommand;
  });

  function VoiceProbe({ onResult }: { onResult: (r: CommandExecutionResult) => void }) {
    const { sendDoorCommand } = useMqttCommand();
    return (
      <button
        onClick={() => {
          const parsed = parseVoiceCommand('mở cửa');
          if (!parsed.matched || !parsed.requiresConfirmation) {
            onResult({ success: false, reason: 'INVALID_COMMAND' });
            return;
          }
          void sendDoorCommand('OPEN').then(onResult);
        }}
      >
        VOICE_PROBE
      </button>
    );
  }

  it('[Voice][Locked] "mở cửa" (requiresConfirmation) is blocked by the gate — no publish', async () => {
    await seedPin();
    const onResult = vi.fn();
    render(
      <TestWrapper>
        <VoiceProbe onResult={onResult} />
      </TestWrapper>
    );

    fireEvent.click(screen.getByText('VOICE_PROBE'));
    expect(await screen.findByText(UNLOCK_BTN_VI)).toBeDefined();
    await new Promise((r) => setTimeout(r, 25));
    expect(sendDoorCommand).not.toHaveBeenCalled();

    // Unlock via the gate → the exact same pending voice dispatch goes through
    await typePinAndUnlock();
    await waitFor(() => expect(sendDoorCommand).toHaveBeenCalledWith('OPEN'));
    await waitFor(() =>
      expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ success: true }))
    );
  });
});

describe('SplashScreen — first-run enrolment & verify-on-entry (Phase 5G)', () => {
  useNativeSecureStore();

  it('[Enroll][FirstRun] with no PIN configured, the splash shows the PIN setup form, not a free enter button', async () => {
    render(
      <TestWrapper>
        <SplashScreen mode="enroll" onUnlock={() => {}} />
      </TestWrapper>
    );

    expect(await screen.findByText('Lưu Mã PIN')).toBeDefined();
    expect(screen.queryByText(ENTER_BTN_VI)).toBeNull();
  });

  it('[Enroll][Save] completing the form stores the PIN in SecureStore and unlocks the app', async () => {
    const onUnlock = vi.fn();
    render(
      <TestWrapper>
        <SplashScreen mode="enroll" onUnlock={onUnlock} />
      </TestWrapper>
    );

    const pinInput = await screen.findByPlaceholderText('Mã PIN (4–8 chữ số)');
    const confirmInput = screen.getByPlaceholderText('Xác nhận mã PIN');
    fireEvent.change(pinInput, { target: { value: TEST_PIN } });
    fireEvent.change(confirmInput, { target: { value: TEST_PIN } });
    fireEvent.click(screen.getByText('Lưu Mã PIN'));

    await waitFor(() => expect(onUnlock).toHaveBeenCalledTimes(1));
    const raw = await SecureStore.getItemAsync(SECURE_KEYS.AUTH_PIN_CREDENTIAL);
    expect(raw).not.toBeNull();
    const cred = JSON.parse(raw!) as { salt: string; hash: string };
    expect(cred.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(cred.salt).toMatch(/^[0-9a-f]+$/);
    expect(cred.hash).toBe(await hashPinAsync(TEST_PIN, cred.salt));
  });

  it('[Verify][Return] with a PIN configured, entering requires unlock — correct PIN calls onUnlock', async () => {
    await seedPin();
    const onUnlock = vi.fn();
    render(
      <TestWrapper>
        <SplashScreen mode="verify" onUnlock={onUnlock} />
      </TestWrapper>
    );

    fireEvent.click(screen.getByText(ENTER_BTN_VI));
    await typePinAndUnlock();
    await waitFor(() => expect(onUnlock).toHaveBeenCalledTimes(1));
  });

  it('[Verify][Locked] wrong PIN at entry never calls onUnlock', async () => {
    await seedPin();
    const onUnlock = vi.fn();
    render(
      <TestWrapper>
        <SplashScreen mode="verify" onUnlock={onUnlock} />
      </TestWrapper>
    );

    fireEvent.click(screen.getByText(ENTER_BTN_VI));
    await typePinAndUnlock('000000');
    await waitFor(() => expect(screen.getByText('Mã PIN không đúng.')).toBeDefined());
    expect(onUnlock).not.toHaveBeenCalled();
  });
});
