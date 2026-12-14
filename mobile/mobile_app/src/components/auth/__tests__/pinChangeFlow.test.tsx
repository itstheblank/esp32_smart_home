// @vitest-environment happy-dom
/**
 * PinEnrollmentForm change mode — Phase G (H2) UI suite.
 *
 * Security invariants:
 *  - 'change' mode requires the CURRENT PIN before the new credential is stored
 *  - wrong current PIN → explicit error, SecureStore credential untouched
 *  - correct current PIN → credential atomically swapped, old PIN stops working
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { ThemeProvider } from '../../../context/ThemeContext';
import { I18nProvider } from '../../../context/I18nContext';
import { AuthProvider } from '../../../context/AuthContext';
import { PinEnrollmentForm } from '../PinEnrollmentForm';
import { SECURE_KEYS } from '../../../services/secureStorage';
import { hashPinAsync } from '../../../services/unlockGate';
import AsyncStorage from '@react-native-async-storage/async-storage';

const TEST_PIN = '246810';
const TEST_SALT = 'aabbccddeeff0011';
const NEW_PIN = '135790';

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

function Wrapper({ children }: { children: React.ReactNode }) {
  return (
    <ThemeProvider>
      <I18nProvider>
        <AuthProvider>{children}</AuthProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

const CURRENT_INPUT_PH = 'Mã PIN hiện tại';

describe('PinEnrollmentForm change mode (Phase G H2)', () => {
  useNativeSecureStore();

  it('renders the current-PIN field first and keeps the biometric toggle', async () => {
    await seedPin();
    render(
      <Wrapper>
        <PinEnrollmentForm mode="change" onDone={() => {}} />
      </Wrapper>
    );
    await waitFor(() => expect(screen.getByTestId('pinEnrollCurrent')).toBeDefined());
    expect(screen.getByPlaceholderText(CURRENT_INPUT_PH)).toBeDefined();
    expect(screen.getByTestId('pinEnrollInput')).toBeDefined();
    expect(screen.getByTestId('pinEnrollConfirm')).toBeDefined();
  });

  it('[H2] wrong current PIN: shows the change-failed error and leaves the stored credential untouched', async () => {
    await seedPin();
    const onDone = vi.fn();
    const before = await SecureStore.getItemAsync(SECURE_KEYS.AUTH_PIN_CREDENTIAL);
    render(
      <Wrapper>
        <PinEnrollmentForm mode="change" onDone={onDone} />
      </Wrapper>
    );
    await waitFor(() => expect(screen.getByTestId('pinEnrollCurrent')).toBeDefined());

    fireEvent.change(screen.getByTestId('pinEnrollCurrent'), { target: { value: '000000' } });
    fireEvent.change(screen.getByTestId('pinEnrollInput'), { target: { value: NEW_PIN } });
    fireEvent.change(screen.getByTestId('pinEnrollConfirm'), { target: { value: NEW_PIN } });
    fireEvent.click(screen.getByText('Lưu Mã PIN'));

    await waitFor(() =>
      expect(screen.getByText('Đổi mã PIN thất bại. Kiểm tra mã PIN hiện tại.')).toBeDefined()
    );
    expect(await SecureStore.getItemAsync(SECURE_KEYS.AUTH_PIN_CREDENTIAL)).toBe(before);
  });

  it('[H2] correct current PIN swaps the credential: onDone fires and the old PIN no longer verifies', async () => {
    await seedPin();
    const onDone = vi.fn();
    render(
      <Wrapper>
        <PinEnrollmentForm mode="change" onDone={onDone} />
      </Wrapper>
    );
    await waitFor(() => expect(screen.getByTestId('pinEnrollCurrent')).toBeDefined());

    fireEvent.change(screen.getByTestId('pinEnrollCurrent'), { target: { value: TEST_PIN } });
    fireEvent.change(screen.getByTestId('pinEnrollInput'), { target: { value: NEW_PIN } });
    fireEvent.change(screen.getByTestId('pinEnrollConfirm'), { target: { value: NEW_PIN } });
    fireEvent.click(screen.getByText('Lưu Mã PIN'));

    await waitFor(() => expect(onDone).toHaveBeenCalledWith(true));
    const cred = JSON.parse((await SecureStore.getItemAsync(SECURE_KEYS.AUTH_PIN_CREDENTIAL))!) as {
      salt: string;
      hash: string;
    };
    expect(cred.hash).toBe(await hashPinAsync(NEW_PIN, cred.salt));
    expect(cred.hash).not.toBe(await hashPinAsync(TEST_PIN, cred.salt));
  });
});
