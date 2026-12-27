/**
 * AuthContext (Phase 5G — Task G2; Phase G review hardening).
 *
 * Security contracts:
 *  - The PIN is NEVER stored in plaintext anywhere. Enrolment stores ONE atomic
 *    SecureStore credential item `{ version, salt, hash }` (see
 *    unlockGate.serializePinCredential) using the versioned, key-stretched
 *    iterated SHA-256 chain in unlockGate.ts. AsyncStorage holds at most the
 *    non-secret biometric flag.
 *  - Verification is fail-closed: while a brute-force lockout is active, even
 *    the correct PIN is refused until the window expires. The lockout state is
 *    PERSISTED (Phase G H1) so killing and relaunching the app cannot reset it;
 *    a corrupted record fails closed (kept as-is, never fabricated).
 *  - Changing the PIN (Phase G H2) requires verifying the CURRENT PIN first
 *    (`changePin(old, new)`); `setPin` only enrols the FIRST PIN and can never
 *    overwrite an existing credential or reset an active lockout.
 *  - `requireUnlock()` is the single gate used by every DOOR OPEN path (card
 *    tap via useMqttCommand, voice commands): it AWAITS bootstrap (fail-closed
 *    pre-hydration, Phase G M1), prompts biometrics first when enabled+
 *    available, and falls back to the PIN modal. A user-cancelled biometric
 *    prompt (Phase G L1) aborts silently instead of opening the PIN modal.
 */
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import * as LocalAuthentication from 'expo-local-authentication';
import { PinSchema } from '@repo/validators';
import { useI18n } from './I18nContext';
import {
  SECURE_KEYS,
  secureDeleteItem,
  secureGetItem,
  secureSetItem,
} from '../services/secureStorage';
import { loadBiometricEnabled, saveBiometricEnabled } from '../services/appStorage';
import {
  canAttempt,
  createInitialUnlockState,
  generateSaltHex,
  hashPinAsync,
  parsePinCredential,
  parseUnlockState,
  recordFailure,
  recordSuccess,
  serializePinCredential,
  serializeUnlockState,
  verifyPinHashAsync,
  type PinCredential,
  type UnlockAttemptState,
} from '../services/unlockGate';
import { PinPromptModal } from '../components/auth/PinPromptModal';

export interface AuthContextValue {
  /** True once the SecureStore/biometric bootstrap finished. */
  authReady: boolean;
  /** True when an atomic PIN credential exists in SecureStore. */
  hasPin: boolean;
  /** Device supports biometrics AND at least one biometric is enrolled. */
  biometricAvailable: boolean;
  /** User preference: prefer biometric prompt for unlock. */
  biometricEnabled: boolean;
  /** Current brute-force lockout state (exposed for UI countdowns). */
  lockout: UnlockAttemptState;
  /** True while the PIN prompt modal is shown. */
  pinPromptVisible: boolean;
  /** True after the last verification attempt failed (drives error copy). */
  lastVerifyFailed: boolean;
  /** Enrols the FIRST PIN (4–8 digits). Refuses to overwrite — use changePin. */
  setPin(pin: string): Promise<boolean>;
  /**
   * Phase G H2: replaces the PIN after verifying the CURRENT one. Fails
   * closed on a wrong current PIN, while locked, or on an invalid new PIN —
   * and NEVER resets the brute-force lockout.
   */
  changePin(oldPin: string, newPin: string): Promise<boolean>;
  /** Removes the PIN after verifying the current PIN (M-6: fail-closed). */
  clearPin(currentPin: string): Promise<boolean>;
  /** Verifies a PIN attempt; records lockout failures, resets on success. */
  verifyPin(pin: string, nowMs?: number): Promise<boolean>;
  setBiometricEnabled(enabled: boolean): void;
  /**
   * Gate for sensitive actions (DOOR OPEN). Waits for bootstrap, biometric
   * prompt when enabled, PIN modal fallback; resolves true only when the user
   * is verified. User-cancelled biometrics resolve false without a prompt.
   */
  requireUnlock(): Promise<boolean>;
  /** Closes the PIN prompt without unlocking (resolves pending gates false). */
  closePinPrompt(): void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { t } = useI18n();
  const [authReady, setAuthReady] = useState(false);
  const [hasPin, setHasPin] = useState(false);
  const [biometricAvailable, setBiometricAvailable] = useState(false);
  const [biometricEnabled, setBiometricEnabledState] = useState(false);
  const [lockout, setLockout] = useState<UnlockAttemptState>(createInitialUnlockState);
  const [pinPromptVisible, setPinPromptVisible] = useState(false);
  const [lastVerifyFailed, setLastVerifyFailed] = useState(false);

  const lockoutRef = useRef<UnlockAttemptState>(createInitialUnlockState());
  const hasPinRef = useRef(false);
  const biometricAvailableRef = useRef(false);
  const biometricEnabledRef = useRef(false);
  /**
   * Phase G M1: the bootstrap promise — assigned in the mount effect. Any
   * `requireUnlock()` call before that waits on `whenAuthReady()` (waiters
   * flushed once the promise exists), so the gate can never decide on a
   * half-bootstrapped auth state.
   */
  const authReadyPromiseRef = useRef<Promise<void> | null>(null);
  const authReadyWaitersRef = useRef<(() => void)[]>([]);
  const promptResolverRef = useRef<((unlocked: boolean) => void) | null>(null);
  const pendingUnlockRef = useRef<Promise<boolean> | null>(null);
  // M-3: serialize PIN verification/change operations so concurrent async
  // bridge calls cannot race past the 5-attempt lockout threshold.
  const pinOpInFlightRef = useRef(false);

  const whenAuthReady = useCallback((): Promise<void> => {
    const ready = authReadyPromiseRef.current;
    if (ready) return ready;
    return new Promise<void>((resolve) => {
      authReadyWaitersRef.current.push(resolve);
    });
  }, []);

  // Bootstrap: PIN credential + lockout from SecureStore, biometric capability
  // from the OS, biometric preference from AsyncStorage.
  useEffect(() => {
    let active = true;
    const bootstrap = (async () => {
      const [storedCredential, storedLockoutRaw] = await Promise.all([
        secureGetItem(SECURE_KEYS.AUTH_PIN_CREDENTIAL),
        secureGetItem(SECURE_KEYS.AUTH_LOCKOUT),
      ]);
      const hardware = await LocalAuthentication.hasHardwareAsync().catch(() => false);
      const enrolled = await LocalAuthentication.isEnrolledAsync().catch(() => false);
      const bioPref = await loadBiometricEnabled();
      if (!active) return;
      // Fail closed on a malformed credential: hasPin stays false so the user
      // re-enrols instead of verifying against a torn/tampered item.
      const pinPresent = parsePinCredential(storedCredential) !== null;
      const bioAvailable = Boolean(hardware && enrolled);
      hasPinRef.current = pinPresent;
      biometricAvailableRef.current = bioAvailable;
      biometricEnabledRef.current = bioPref;
      setHasPin(pinPresent);
      setBiometricAvailable(bioAvailable);
      setBiometricEnabledState(bioPref);
      // H1: restore the persisted lockout BEFORE declaring authReady. A
      // corrupted record keeps the current (fresh) in-memory state — nothing
      // fabricated, nothing cleared.
      const hydratedLockout = parseUnlockState(storedLockoutRaw);
      if (hydratedLockout) {
        lockoutRef.current = hydratedLockout;
        setLockout(hydratedLockout);
      }
      setAuthReady(true);
    })();
    authReadyPromiseRef.current = bootstrap.then(() => {
      const waiters = authReadyWaitersRef.current;
      authReadyWaitersRef.current = [];
      waiters.forEach((resolve) => resolve());
    });
    return () => {
      active = false;
    };
  }, []);

  const applyLockout = useCallback((next: UnlockAttemptState) => {
    lockoutRef.current = next;
    setLockout(next);
  }, []);

  /** H1: best-effort persistence of every lockout transition (SecureStore). */
  const persistLockout = useCallback((next: UnlockAttemptState): void => {
    void secureSetItem(SECURE_KEYS.AUTH_LOCKOUT, serializeUnlockState(next)).catch(() => {
      // In-memory enforcement stays active even if the write fails.
    });
  }, []);

  const writePinCredential = useCallback(async (credential: PinCredential): Promise<void> => {
    // L2: one atomic item — a crash mid-write can never split salt from hash.
    await secureSetItem(SECURE_KEYS.AUTH_PIN_CREDENTIAL, serializePinCredential(credential));
  }, []);

  const setPin = useCallback(
    async (pin: string): Promise<boolean> => {
      // H2: overwriting an existing PIN must go through changePin(old, new).
      if (hasPinRef.current) return false;
      if (!PinSchema.safeParse(pin).success) return false;
      const salt = await generateSaltHex(16);
      const hash = await hashPinAsync(pin, salt);
      await writePinCredential({ salt, hash });
      hasPinRef.current = true;
      setHasPin(true);
      applyLockout(recordSuccess());
      persistLockout(lockoutRef.current);
      return true;
    },
    [applyLockout, persistLockout, writePinCredential]
  );

  const changePin = useCallback(
    async (oldPin: string, newPin: string): Promise<boolean> => {
      if (!hasPinRef.current) return false;
      if (!PinSchema.safeParse(oldPin).success) return false;
      if (!PinSchema.safeParse(newPin).success) return false;
      if (pinOpInFlightRef.current) return false;
      pinOpInFlightRef.current = true;
      try {
        const nowMs = Date.now();
        // Fail-closed: no credential mutation while the lockout window is active.
        if (!canAttempt(lockoutRef.current, nowMs)) {
          setLastVerifyFailed(true);
          return false;
        }
        const credential = parsePinCredential(await secureGetItem(SECURE_KEYS.AUTH_PIN_CREDENTIAL));
        if (!credential) return false;
        const oldOk = await verifyPinHashAsync(oldPin, credential.salt, credential.hash);
        if (!oldOk) {
          // A wrong current PIN is a brute-force attempt: same bookkeeping as verifyPin.
          applyLockout(recordFailure(lockoutRef.current, nowMs));
          persistLockout(lockoutRef.current);
          setLastVerifyFailed(true);
          return false;
        }
        const salt = await generateSaltHex(16);
        const hash = await hashPinAsync(newPin, salt);
        await writePinCredential({ salt, hash });
        // Intentionally NOT resetting the lockout: changing the PIN must never
        // clear brute-force bookkeeping (Phase G H2).
        setLastVerifyFailed(false);
        return true;
      } finally {
        pinOpInFlightRef.current = false;
      }
    },
    [applyLockout, persistLockout, writePinCredential]
  );

  const clearPin = useCallback(
    async (currentPin: string): Promise<boolean> => {
      if (!hasPinRef.current) return false;
      if (!PinSchema.safeParse(currentPin).success) return false;
      if (pinOpInFlightRef.current) return false;
      pinOpInFlightRef.current = true;
      try {
        const nowMs = Date.now();
        if (!canAttempt(lockoutRef.current, nowMs)) {
          setLastVerifyFailed(true);
          return false;
        }
        const credential = parsePinCredential(await secureGetItem(SECURE_KEYS.AUTH_PIN_CREDENTIAL));
        if (!credential) return false;
        const ok = await verifyPinHashAsync(currentPin, credential.salt, credential.hash);
        if (!ok) {
          applyLockout(recordFailure(lockoutRef.current, nowMs));
          persistLockout(lockoutRef.current);
          setLastVerifyFailed(true);
          return false;
        }
        await secureDeleteItem(SECURE_KEYS.AUTH_PIN_CREDENTIAL);
        hasPinRef.current = false;
        setHasPin(false);
        applyLockout(recordSuccess());
        persistLockout(lockoutRef.current);
        setLastVerifyFailed(false);
        return true;
      } finally {
        pinOpInFlightRef.current = false;
      }
    },
    [applyLockout, persistLockout]
  );

  const openPinPrompt = useCallback((): Promise<boolean> => {
    return new Promise<boolean>((resolve) => {
      setLastVerifyFailed(false);
      setPinPromptVisible(true);
      promptResolverRef.current = resolve;
    });
  }, []);

  const closePinPrompt = useCallback((): void => {
    setPinPromptVisible(false);
    const resolver = promptResolverRef.current;
    promptResolverRef.current = null;
    resolver?.(false);
  }, []);

  const verifyPin = useCallback(
    async (pin: string, nowMs: number = Date.now()): Promise<boolean> => {
      // Malformed input can never match an enrolled PIN — refuse without bookkeeping.
      if (!PinSchema.safeParse(pin).success) return false;
      if (pinOpInFlightRef.current) return false;
      pinOpInFlightRef.current = true;
      try {
        // Fail-closed: no verification at all while the lockout window is active.
        if (!canAttempt(lockoutRef.current, nowMs)) {
          setLastVerifyFailed(true);
          return false;
        }
        const credential = parsePinCredential(await secureGetItem(SECURE_KEYS.AUTH_PIN_CREDENTIAL));
        if (!credential) return false;

        const matched = await verifyPinHashAsync(pin, credential.salt, credential.hash);
        if (matched) {
          applyLockout(recordSuccess());
          persistLockout(lockoutRef.current);
          setLastVerifyFailed(false);
          setPinPromptVisible(false);
          const resolver = promptResolverRef.current;
          promptResolverRef.current = null;
          resolver?.(true);
          return true;
        }
        applyLockout(recordFailure(lockoutRef.current, nowMs));
        persistLockout(lockoutRef.current);
        setLastVerifyFailed(true);
        return false;
      } finally {
        pinOpInFlightRef.current = false;
      }
    },
    [applyLockout, persistLockout]
  );

  const setBiometricEnabled = useCallback((enabled: boolean): void => {
    biometricEnabledRef.current = enabled;
    setBiometricEnabledState(enabled);
    void saveBiometricEnabled(enabled);
  }, []);

  const requireUnlock = useCallback((): Promise<boolean> => {
    if (pendingUnlockRef.current) return pendingUnlockRef.current;
    const attempt = (async (): Promise<boolean> => {
      // Phase G M1 (fail-closed): always await the bootstrap — a fast tap
      // before SecureStore/biometric reads finish must NOT bypass the gate.
      await whenAuthReady();
      // No PIN configured → nothing to gate (enrolment is enforced at entry).
      if (!hasPinRef.current) return true;

      if (biometricEnabledRef.current && biometricAvailableRef.current) {
        try {
          const result = await LocalAuthentication.authenticateAsync({
            promptMessage: t('authBiometricPromptTitle'),
            cancelLabel: t('authBtnCancel'),
            disableDeviceFallback: false,
          });
          if (result?.success) {
            // Device-owner presence confirmed: clear any brute-force progress.
            applyLockout(recordSuccess());
            persistLockout(lockoutRef.current);
            return true;
          }
          // Phase G L1: a deliberate user cancellation aborts the whole unlock
          // — silently, without shoving the PIN modal in their face.
          const error = (result as { error?: string } | null)?.error;
          if (error === 'user_cancel' || error === 'system_cancel' || error === 'app_cancel') {
            return false;
          }
        } catch {
          // Native error/sensor failure → fall through to the PIN prompt.
        }
      }
      return openPinPrompt();
    })();
    pendingUnlockRef.current = attempt.finally(() => {
      pendingUnlockRef.current = null;
    });
    return pendingUnlockRef.current;
  }, [applyLockout, openPinPrompt, persistLockout, t, whenAuthReady]);

  const value: AuthContextValue = {
    authReady,
    hasPin,
    biometricAvailable,
    biometricEnabled,
    lockout,
    pinPromptVisible,
    lastVerifyFailed,
    setPin,
    changePin,
    clearPin,
    verifyPin,
    setBiometricEnabled,
    requireUnlock,
    closePinPrompt,
  };

  return (
    <AuthContext.Provider value={value}>
      {children}
      <PinPromptModal />
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextValue => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
