// @vitest-environment happy-dom
/**
 * AuthContext — Phase 5G (Task G2) RED suite.
 *
 * Covers: PIN enrolment persistence (SecureStore ONLY), verification with
 * brute-force lockout, biometric-first requireUnlock with PIN fallback, and
 * the no-PIN free-entry contract.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { useEffect } from 'react';
import { render, waitFor, cleanup, act } from '@testing-library/react';
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import * as LocalAuthentication from 'expo-local-authentication';
import { ThemeProvider } from '../ThemeContext';
import { I18nProvider } from '../I18nContext';
import { AuthProvider, useAuth, type AuthContextValue } from '../AuthContext';
import { SECURE_KEYS } from '../../services/secureStorage';
import { STORAGE_KEYS } from '../../services/appStorage';
import { hashPinAsync } from '../../services/unlockGate';

const TEST_PIN = '246810';
const TEST_SALT = 'aabbccddeeff0011';

async function seedPinInSecureStore(
  pin: string = TEST_PIN,
  salt: string = TEST_SALT
): Promise<void> {
  const hash = await hashPinAsync(pin, salt);
  await SecureStore.setItemAsync(
    SECURE_KEYS.AUTH_PIN_CREDENTIAL,
    JSON.stringify({ version: 1, salt, hash })
  );
}

async function resetStorages(): Promise<void> {
  (
    SecureStore as unknown as { __clearSecureStoreMockStore?: () => void }
  ).__clearSecureStoreMockStore?.();
  (
    LocalAuthentication as unknown as { __setLocalAuthMockState?: (s: unknown) => void }
  ).__setLocalAuthMockState?.({
    hasHardware: true,
    isEnrolled: true,
    authenticateResult: { success: true },
  });
  await AsyncStorage.clear();
  if (typeof window !== 'undefined' && window.localStorage) window.localStorage.clear();
}

function Wrapper({ children }: { children: React.ReactNode }) {
  return (
    <ThemeProvider>
      <I18nProvider>
        <AuthProvider>{children}</AuthProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

/** Captures the latest context value into a mutable holder for direct assertions. */
function AuthProbe({ holder }: { holder: { current: AuthContextValue | null } }) {
  const auth = useAuth();
  useEffect(() => {
    holder.current = auth;
  });
  return <button onClick={() => void auth.requireUnlock()}>PROBE_REQUIRE_UNLOCK</button>;
}

async function renderAuth(holder: { current: AuthContextValue | null }): Promise<void> {
  render(
    <Wrapper>
      <AuthProbe holder={holder} />
    </Wrapper>
  );
  await waitFor(() => expect(holder.current?.authReady).toBe(true));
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

describe('AuthContext bootstrap (Phase 5G)', () => {
  useNativeSecureStore();

  it('reports authReady=true and hasPin=false when no PIN was ever enrolled', async () => {
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    expect(holder.current!.hasPin).toBe(false);
    expect(holder.current!.biometricAvailable).toBe(true);
    expect(holder.current!.biometricEnabled).toBe(false);
  });

  it('detects an existing PIN from SecureStore hash+salt on boot', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    expect(holder.current!.hasPin).toBe(true);
  });

  it('marks biometricAvailable=false when the device has no biometric hardware', async () => {
    (
      LocalAuthentication as unknown as { __setLocalAuthMockState?: (s: unknown) => void }
    ).__setLocalAuthMockState?.({ hasHardware: false, isEnrolled: false });
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    expect(holder.current!.biometricAvailable).toBe(false);
  });
});

describe('AuthContext PIN enrolment (Phase 5G)', () => {
  useNativeSecureStore();

  it('[Secure] setPin stores ONE atomic {salt,hash} credential item in SecureStore — never plaintext, never split keys', async () => {
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);

    await waitFor(async () => {
      expect(await holder.current!.setPin('135790')).toBe(true);
    });

    // L2: a single credential item carries both halves — a crash mid-write can
    // never leave a mismatched salt + hash pair.
    const raw = await SecureStore.getItemAsync(SECURE_KEYS.AUTH_PIN_CREDENTIAL);
    expect(raw).not.toBeNull();
    const cred = JSON.parse(raw!) as { version: number; salt: string; hash: string };
    expect(cred.version).toBe(1);
    expect(cred.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(cred.hash).toMatch(/^[0-9a-f]{64}$/);
    // Independent recomputation: stored hash must be the stretched hash of the SAME salt+pin
    expect(cred.hash).toBe(await hashPinAsync('135790', cred.salt));
    // No legacy split keys may be written anymore
    expect(await SecureStore.getItemAsync('sm_auth_pin_hash')).toBeNull();
    expect(await SecureStore.getItemAsync('sm_auth_pin_salt')).toBeNull();

    // Plaintext PIN must exist nowhere in AsyncStorage
    for (const key of Object.values(STORAGE_KEYS)) {
      const raw = await AsyncStorage.getItem(String(key));
      if (raw === null) continue;
      expect(raw).not.toContain('135790');
    }
    expect(await AsyncStorage.getItem(SECURE_KEYS.AUTH_PIN_CREDENTIAL)).toBeNull();
  });

  it('rejects PINs failing the @repo/validators PinSchema (4–8 digits)', async () => {
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    expect(await holder.current!.setPin('123')).toBe(false);
    expect(await holder.current!.setPin('123456789')).toBe(false);
    expect(await holder.current!.setPin('12ab')).toBe(false);
    expect(await holder.current!.setPin('')).toBe(false);
    expect(holder.current!.hasPin).toBe(false);
  });
});

describe('AuthContext PIN verification + brute-force lockout (Phase 5G)', () => {
  useNativeSecureStore();

  it('accepts the correct PIN and resets the failure counter', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);

    await act(async () => {
      expect(await holder.current!.verifyPin('000000', 1000)).toBe(false);
      expect(await holder.current!.verifyPin('000001', 2000)).toBe(false);
    });
    expect(holder.current!.lockout.failures).toBe(2);

    await act(async () => {
      expect(await holder.current!.verifyPin(TEST_PIN, 3000)).toBe(true);
    });
    expect(holder.current!.lockout.failures).toBe(0);
    expect(holder.current!.lockout.lockedUntilMs).toBe(0);
  });

  it('locks after 5 consecutive failures: correct PIN is rejected while locked, accepted after expiry', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);

    const now0 = 1_000_000;
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        expect(await holder.current!.verifyPin('999999', now0)).toBe(false);
      }
    });
    expect(holder.current!.lockout.failures).toBe(5);
    // 5th consecutive failure locks until now0 + 30s
    expect(holder.current!.lockout.lockedUntilMs).toBe(now0 + 30_000);

    // Correct PIN inside the lockout window → refused (fail-closed)
    await act(async () => {
      expect(await holder.current!.verifyPin(TEST_PIN, now0 + 1000)).toBe(false);
    });
    // After the 30s window → accepted
    await act(async () => {
      expect(await holder.current!.verifyPin(TEST_PIN, now0 + 30_000)).toBe(true);
    });
  });

  it('grows the lockout exponentially across successive windows (30s → 60s)', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);

    await act(async () => {
      for (let i = 0; i < 5; i++) await holder.current!.verifyPin('999999', 1000);
    });
    const firstLock = holder.current!.lockout.lockedUntilMs;
    expect(firstLock).toBe(1000 + 30_000);

    // 6th failure after expiry (correct PIN still wrong count? use wrong PIN)
    await act(async () => {
      await holder.current!.verifyPin('999998', firstLock);
    });
    expect(holder.current!.lockout.lockedUntilMs).toBe(firstLock + 60_000);
  });
});

/** Lets out-of-band promise chains (requireUnlock etc.) flush inside an act window. */
async function flushWithinAct(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe('AuthContext requireUnlock (Phase 5G)', () => {
  useNativeSecureStore();

  it('resolves true immediately when no PIN is configured (nothing to gate)', async () => {
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    await act(async () => {
      await expect(holder.current!.requireUnlock()).resolves.toBe(true);
    });
    expect(LocalAuthentication.authenticateAsync).not.toHaveBeenCalled();
    expect(holder.current!.pinPromptVisible).toBe(false);
  });

  it('uses the biometric prompt first when enabled+available and resolves true on success', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    await act(async () => {
      holder.current!.setBiometricEnabled(true);
      await AsyncStorage.setItem(STORAGE_KEYS.AUTH_BIOMETRIC, 'true');
    });

    await act(async () => {
      await expect(holder.current!.requireUnlock()).resolves.toBe(true);
    });
    expect(LocalAuthentication.authenticateAsync).toHaveBeenCalledTimes(1);
    expect(holder.current!.pinPromptVisible).toBe(false);
  });

  it('falls back to the PIN prompt when biometrics report user_fallback, resolving via verifyPin', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    await act(async () => {
      holder.current!.setBiometricEnabled(true);
      await AsyncStorage.setItem(STORAGE_KEYS.AUTH_BIOMETRIC, 'true');
    });
    (
      LocalAuthentication as unknown as { __setLocalAuthMockState?: (s: unknown) => void }
    ).__setLocalAuthMockState?.({ authenticateResult: { success: false, error: 'user_fallback' } });

    const pending = holder.current!.requireUnlock();
    await flushWithinAct();
    await waitFor(() => expect(holder.current!.pinPromptVisible).toBe(true));
    expect(LocalAuthentication.authenticateAsync).toHaveBeenCalledTimes(1);

    await act(async () => {
      await holder.current!.verifyPin(TEST_PIN, Date.now());
    });
    await act(async () => {
      await expect(pending).resolves.toBe(true);
    });
    await waitFor(() => expect(holder.current!.pinPromptVisible).toBe(false));
  });

  it('[L1] user_cancel during biometrics aborts: resolves false and NEVER opens the PIN prompt', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    await act(async () => {
      holder.current!.setBiometricEnabled(true);
      await AsyncStorage.setItem(STORAGE_KEYS.AUTH_BIOMETRIC, 'true');
    });
    (
      LocalAuthentication as unknown as { __setLocalAuthMockState?: (s: unknown) => void }
    ).__setLocalAuthMockState?.({ authenticateResult: { success: false, error: 'user_cancel' } });

    await act(async () => {
      await expect(holder.current!.requireUnlock()).resolves.toBe(false);
    });
    expect(LocalAuthentication.authenticateAsync).toHaveBeenCalledTimes(1);
    expect(holder.current!.pinPromptVisible).toBe(false);
  });

  it('[L1] system_cancel / app_cancel likewise abort without the PIN prompt', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    await act(async () => {
      holder.current!.setBiometricEnabled(true);
      await AsyncStorage.setItem(STORAGE_KEYS.AUTH_BIOMETRIC, 'true');
    });
    (
      LocalAuthentication as unknown as { __setLocalAuthMockState?: (s: unknown) => void }
    ).__setLocalAuthMockState?.({ authenticateResult: { success: false, error: 'system_cancel' } });
    await act(async () => {
      await expect(holder.current!.requireUnlock()).resolves.toBe(false);
    });
    expect(holder.current!.pinPromptVisible).toBe(false);

    (
      LocalAuthentication as unknown as { __setLocalAuthMockState?: (s: unknown) => void }
    ).__setLocalAuthMockState?.({ authenticateResult: { success: false, error: 'app_cancel' } });
    await act(async () => {
      await expect(holder.current!.requireUnlock()).resolves.toBe(false);
    });
    expect(holder.current!.pinPromptVisible).toBe(false);
  });

  it('[L1] a thrown biometric sensor failure still falls back to the PIN prompt', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    await act(async () => {
      holder.current!.setBiometricEnabled(true);
      await AsyncStorage.setItem(STORAGE_KEYS.AUTH_BIOMETRIC, 'true');
    });
    vi.mocked(LocalAuthentication.authenticateAsync).mockRejectedValueOnce(
      new Error('sensor failure')
    );

    const pending = holder.current!.requireUnlock();
    await flushWithinAct();
    await waitFor(() => expect(holder.current!.pinPromptVisible).toBe(true));
    await act(async () => {
      holder.current!.closePinPrompt();
      await expect(pending).resolves.toBe(false);
    });
  });

  it('opens the PIN prompt directly when biometrics are disabled and resolves false on cancel', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);

    const pending = holder.current!.requireUnlock();
    await flushWithinAct();
    await waitFor(() => expect(holder.current!.pinPromptVisible).toBe(true));

    await act(async () => {
      holder.current!.closePinPrompt();
      await expect(pending).resolves.toBe(false);
    });
  });

  it('persists the biometric toggle in AsyncStorage and survives re-bootstrap', async () => {
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    await act(async () => {
      holder.current!.setBiometricEnabled(true);
    });
    await waitFor(() =>
      expect(AsyncStorage.getItem(STORAGE_KEYS.AUTH_BIOMETRIC)).resolves.toBe('true')
    );
    cleanup();

    const holder2: { current: AuthContextValue | null } = { current: null };
    await seedPinInSecureStore();
    await renderAuth(holder2);
    expect(holder2.current!.biometricEnabled).toBe(true);
  });
});

describe('AuthContext requireUnlock pre-bootstrap (Phase G M1 — fail closed)', () => {
  useNativeSecureStore();

  /** Wraps the SecureStore mock so bootstrap stays pending for `delayMs`. */
  const stallBootstrap = (delayMs: number): { restore: () => void } => {
    const getItem = SecureStore.getItemAsync as unknown as {
      getMockImplementation: () => unknown;
      mockImplementation: (fn: unknown) => void;
    };
    const originalImpl = getItem.getMockImplementation();
    getItem.mockImplementation(async (...args: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return (originalImpl as (...a: unknown[]) => Promise<string | null>)(...args);
    });
    return { restore: () => getItem.mockImplementation(originalImpl) };
  };

  it('waits for hydrated auth state before deciding: a seeded PIN gate can never be bypassed by an early call', async () => {
    await seedPinInSecureStore();
    const stall = stallBootstrap(40);
    const holder: { current: AuthContextValue | null } = { current: null };

    try {
      render(
        <Wrapper>
          <AuthProbe holder={holder} />
        </Wrapper>
      );
      // Called while bootstrap (40 ms) is still in flight — BEFORE hydration.
      let settled: boolean | 'pending' = 'pending';
      const pending = holder.current!.requireUnlock();
      void pending.then((v) => {
        settled = v;
      });

      await flushWithinAct(10);
      // 10 ms in, bootstrap still pending → the gate must NOT have resolved true.
      expect(holder.current!.authReady).toBe(false);
      expect(settled).toBe('pending');

      // Bootstrap hydrates hasPin=true (biometrics disabled) → PIN prompt, NOT a free pass.
      await flushWithinAct(80);
      await waitFor(() => expect(holder.current!.pinPromptVisible).toBe(true));
      expect(holder.current!.hasPin).toBe(true);
      expect(settled).toBe('pending');

      await act(async () => {
        holder.current!.closePinPrompt();
        await expect(pending).resolves.toBe(false);
      });
    } finally {
      stall.restore();
      cleanup();
    }
  });

  it('resolves true only AFTER bootstrap completes when no PIN is configured (never decides early)', async () => {
    const stall = stallBootstrap(40);
    const holder: { current: AuthContextValue | null } = { current: null };

    try {
      render(
        <Wrapper>
          <AuthProbe holder={holder} />
        </Wrapper>
      );
      let settled: boolean | 'pending' = 'pending';
      const pending = holder.current!.requireUnlock();
      await act(async () => {
        void pending.then((v) => {
          settled = v;
        });
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(holder.current!.authReady).toBe(false);
        expect(settled).toBe('pending');
        // Nothing gates a PIN-less device — but only once bootstrap finished.
        await expect(pending).resolves.toBe(true);
      });
      expect(holder.current!.authReady).toBe(true);
    } finally {
      stall.restore();
      cleanup();
    }
  });
});

describe('AuthContext lockout persistence across restarts (Phase G H1)', () => {
  useNativeSecureStore();

  it('preserves failures + lockedUntilMs after unmount/remount — killing the app cannot bypass lockout', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);

    const now0 = 2_000_000;
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        await holder.current!.verifyPin('999999', now0);
      }
    });
    expect(holder.current!.lockout.failures).toBe(5);
    const lockedUntil = holder.current!.lockout.lockedUntilMs;
    expect(lockedUntil).toBe(now0 + 30_000);
    cleanup();

    // "Relaunch": a fresh provider tree over the SAME SecureStore.
    const holder2: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder2);
    expect(holder2.current!.lockout.failures).toBe(5);
    expect(holder2.current!.lockout.lockedUntilMs).toBe(lockedUntil);

    // Correct PIN inside the persisted window → still refused (fail-closed)
    await act(async () => {
      expect(await holder2.current!.verifyPin(TEST_PIN, now0 + 1000)).toBe(false);
    });
    // After the persisted window expires → accepted again
    await act(async () => {
      expect(await holder2.current!.verifyPin(TEST_PIN, now0 + 30_000)).toBe(true);
    });
  });

  it('a successful verification clears the persisted lockout for the next launch', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    const now0 = 3_000_000;
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        await holder.current!.verifyPin('999999', now0);
      }
    });
    cleanup();

    const holder2: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder2);
    expect(holder2.current!.lockout.failures).toBe(5);
    await act(async () => {
      expect(await holder2.current!.verifyPin(TEST_PIN, now0 + 30_000)).toBe(true);
    });
    cleanup();

    const holder3: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder3);
    expect(holder3.current!.lockout.failures).toBe(0);
    expect(holder3.current!.lockout.lockedUntilMs).toBe(0);
  });

  it('fails closed on a corrupted lockout record: no crash and no fabricated lockout', async () => {
    await seedPinInSecureStore();
    await SecureStore.setItemAsync(SECURE_KEYS.AUTH_LOCKOUT, '{oops-not-json');
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    expect(holder.current!.authReady).toBe(true);
    expect(holder.current!.lockout).toEqual({ failures: 0, lockedUntilMs: 0 });
    // Verification still works from the untouched credential
    await act(async () => {
      expect(await holder.current!.verifyPin(TEST_PIN, Date.now())).toBe(true);
    });
  });

  it('hydrates a valid persisted lockout record written by a previous session', async () => {
    await seedPinInSecureStore();
    await SecureStore.setItemAsync(
      SECURE_KEYS.AUTH_LOCKOUT,
      JSON.stringify({ version: 1, failures: 6, lockedUntilMs: 9_999_999 })
    );
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    expect(holder.current!.lockout).toEqual({ failures: 6, lockedUntilMs: 9_999_999 });
    await act(async () => {
      expect(await holder.current!.verifyPin(TEST_PIN, 9_999_000)).toBe(false);
    });
  });
});

describe('AuthContext changePin + setPin guard (Phase G H2)', () => {
  useNativeSecureStore();

  it('rejects a wrong current PIN: credential untouched, failure recorded', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    const before = await SecureStore.getItemAsync(SECURE_KEYS.AUTH_PIN_CREDENTIAL);

    await act(async () => {
      expect(await holder.current!.changePin('000000', '135790')).toBe(false);
    });
    expect(holder.current!.lockout.failures).toBe(1);
    expect(await SecureStore.getItemAsync(SECURE_KEYS.AUTH_PIN_CREDENTIAL)).toBe(before);

    // The old credential still verifies
    await act(async () => {
      expect(await holder.current!.verifyPin(TEST_PIN, Date.now() + 5_000)).toBe(true);
    });
  });

  it('with the correct current PIN the credential is swapped: the new PIN works, the old one stops', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);

    await act(async () => {
      expect(await holder.current!.changePin(TEST_PIN, '135790')).toBe(true);
    });
    const cred = JSON.parse((await SecureStore.getItemAsync(SECURE_KEYS.AUTH_PIN_CREDENTIAL))!) as {
      salt: string;
      hash: string;
    };
    expect(cred.hash).toBe(await hashPinAsync('135790', cred.salt));

    await act(async () => {
      expect(await holder.current!.verifyPin('135790', Date.now())).toBe(true);
    });
    await act(async () => {
      expect(await holder.current!.verifyPin(TEST_PIN, Date.now() + 1_000)).toBe(false);
    });
  });

  it('changing the PIN with the correct current PIN never resets an active lockout', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        await holder.current!.verifyPin('999999', Date.now());
      }
    });
    const locked = holder.current!.lockout;
    expect(locked.failures).toBe(5);
    expect(locked.lockedUntilMs).toBeGreaterThan(Date.now());

    await act(async () => {
      // Even the CORRECT current PIN is refused while locked (fail-closed)…
      expect(await holder.current!.changePin(TEST_PIN, '135790')).toBe(false);
    });
    expect(holder.current!.lockout).toEqual(locked);
  });

  it('setPin refuses to overwrite an existing PIN (changePin is the only overwrite path) and never clears lockout', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    await act(async () => {
      for (let i = 0; i < 2; i++) {
        await holder.current!.verifyPin('999999', Date.now());
      }
    });
    const before = await SecureStore.getItemAsync(SECURE_KEYS.AUTH_PIN_CREDENTIAL);

    await act(async () => {
      expect(await holder.current!.setPin('777777')).toBe(false);
    });
    expect(holder.current!.lockout.failures).toBe(2);
    expect(await SecureStore.getItemAsync(SECURE_KEYS.AUTH_PIN_CREDENTIAL)).toBe(before);
    await act(async () => {
      expect(await holder.current!.verifyPin(TEST_PIN, Date.now() + 5_000)).toBe(true);
    });
  });

  it('changePin fails closed while locked even with the correct PIN and rejects invalid new PINs', async () => {
    await seedPinInSecureStore();
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        await holder.current!.verifyPin('999999', Date.now());
      }
    });
    const before = await SecureStore.getItemAsync(SECURE_KEYS.AUTH_PIN_CREDENTIAL);
    await act(async () => {
      expect(await holder.current!.changePin(TEST_PIN, '1357')).toBe(false);
      expect(await holder.current!.changePin(TEST_PIN, '')).toBe(false);
    });
    expect(await SecureStore.getItemAsync(SECURE_KEYS.AUTH_PIN_CREDENTIAL)).toBe(before);
  });

  it('setPin still enrols the FIRST PIN (no PIN configured) and resets the fresh lockout', async () => {
    const holder: { current: AuthContextValue | null } = { current: null };
    await renderAuth(holder);
    await act(async () => {
      expect(await holder.current!.setPin('135790')).toBe(true);
    });
    expect(holder.current!.hasPin).toBe(true);
    await act(async () => {
      expect(await holder.current!.verifyPin('135790', Date.now())).toBe(true);
    });
  });
});
