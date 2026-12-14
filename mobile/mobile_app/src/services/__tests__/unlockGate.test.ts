/**
 * Unlock Gate — Phase 5G (Task G1) RED suite.
 *
 * Covers the pure, host-testable unlock policy:
 *  - attempt windows (canAttempt) incl. lockout boundary & clock edge cases
 *  - exponential lockout math: 5th consecutive failure locks 30s, then 2^n × 30s
 *    (exponent clamped so the value can never overflow to Infinity)
 *  - failure bookkeeping immutability & success reset
 *  - salted PIN hashing (SHA-256 via injected/expo-crypto digest) + constant-time compare
 *  - @repo/validators SSOT: PIN schema + API token schema
 */
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import {
  createInitialUnlockState,
  canAttempt,
  recordFailure,
  recordSuccess,
  lockoutDurationForFailures,
  remainingLockoutMs,
  hashPin,
  verifyPinHash,
  constantTimeEqual,
  sha256Hex,
  bytesToHex,
  serializeUnlockState,
  parseUnlockState,
  serializePinCredential,
  parsePinCredential,
  PIN_KDF_ITERATIONS,
  PIN_HASH_INPUT_PREFIX,
  LOCKOUT_BASE_MS,
  LOCKOUT_START_FAILURES,
  LOCKOUT_MAX_EXPONENT,
  type UnlockAttemptState,
  type DigestFn,
} from '../unlockGate';
import { PinSchema, ApiTokenSchema } from '@repo/validators';

/** Real SHA-256 digest injected at the I/O boundary (node:crypto, hex output). */
const nodeSha256: DigestFn = (input) => createHash('sha256').update(input, 'utf8').digest('hex');

describe('unlockGate — attempt windows (canAttempt)', () => {
  it('allows attempts on a fresh state and after any lockout has fully expired', () => {
    expect(canAttempt(createInitialUnlockState(), 0)).toBe(true);
    expect(canAttempt(createInitialUnlockState(), 1_752_000_000_000)).toBe(true);

    const locked: UnlockAttemptState = { failures: 5, lockedUntilMs: 100_000 };
    expect(canAttempt(locked, 99_999)).toBe(false);
    expect(canAttempt(locked, 100_000)).toBe(true);
    expect(canAttempt(locked, 100_001)).toBe(true);
  });

  it('fails closed on non-finite `now` values instead of guessing', () => {
    expect(canAttempt(createInitialUnlockState(), Number.NaN)).toBe(false);
    expect(canAttempt(createInitialUnlockState(), Number.POSITIVE_INFINITY)).toBe(false);
  });

  it('treats an exactly-expired lockout as attemptable (boundary inclusive)', () => {
    const t0 = 5_000_000;
    let state = createInitialUnlockState();
    for (let i = 0; i < LOCKOUT_START_FAILURES; i++) {
      state = recordFailure(state, t0);
    }
    // 5th failure → 30s lockout from t0
    expect(canAttempt(state, t0)).toBe(false);
    expect(canAttempt(state, t0 + LOCKOUT_BASE_MS - 1)).toBe(false);
    expect(canAttempt(state, t0 + LOCKOUT_BASE_MS)).toBe(true);
  });
});

describe('unlockGate — exponential lockout math (2^n × 30s after 5 failures)', () => {
  it('documented formula: no lockout for failures < 5, then 30s × 2^(failures-5)', () => {
    expect(LOCKOUT_START_FAILURES).toBe(5);
    expect(LOCKOUT_BASE_MS).toBe(30_000);
    expect(lockoutDurationForFailures(0)).toBe(0);
    expect(lockoutDurationForFailures(1)).toBe(0);
    expect(lockoutDurationForFailures(4)).toBe(0);
    expect(lockoutDurationForFailures(5)).toBe(30_000);
    expect(lockoutDurationForFailures(6)).toBe(60_000);
    expect(lockoutDurationForFailures(7)).toBe(120_000);
    expect(lockoutDurationForFailures(8)).toBe(240_000);
  });

  it('clamps the exponent so huge failure counts can never produce Infinity/overflow', () => {
    expect(LOCKOUT_MAX_EXPONENT).toBeLessThanOrEqual(20);
    const maxDuration = lockoutDurationForFailures(1000);
    expect(Number.isFinite(maxDuration)).toBe(true);
    expect(maxDuration).toBe(LOCKOUT_BASE_MS * 2 ** LOCKOUT_MAX_EXPONENT);
    // Monotonic plateau at the clamp, never negative
    expect(lockoutDurationForFailures(5000)).toBe(maxDuration);
    expect(lockoutDurationForFailures(-3)).toBe(0);
  });

  it('recordFailure chains consecutive failures into growing lockouts and keeps state immutable', () => {
    const t0 = 10_000_000;
    let state = createInitialUnlockState();

    for (let i = 1; i <= 8; i++) {
      const before = state;
      state = recordFailure(state, t0);
      expect(state.failures).toBe(i);
      // original state object is never mutated
      expect(before.failures).toBe(i - 1);
    }
    expect(state.lockedUntilMs).toBe(t0 + lockoutDurationForFailures(8));
  });

  it('recordFailure below the threshold leaves lockedUntilMs untouched (short bursts never lock)', () => {
    const t0 = 10_000_000;
    let state = createInitialUnlockState();
    for (let i = 1; i <= 4; i++) {
      state = recordFailure(state, t0);
      expect(state.lockedUntilMs).toBe(0);
    }
    // A failure while already locked re-arms the lockout from *now*, never shortens it
    const locked = recordFailure(state, t0);
    const later = recordFailure(locked, t0 + LOCKOUT_BASE_MS);
    expect(later.lockedUntilMs).toBeGreaterThanOrEqual(locked.lockedUntilMs);
  });

  it('recordSuccess resets both failure count and lockout window', () => {
    const t0 = 10_000_000;
    let state = createInitialUnlockState();
    for (let i = 0; i < 6; i++) state = recordFailure(state, t0);
    expect(state.failures).toBe(6);
    expect(state.lockedUntilMs).toBeGreaterThan(0);

    state = recordSuccess();
    expect(state.failures).toBe(0);
    expect(state.lockedUntilMs).toBe(0);
    expect(canAttempt(state, t0)).toBe(true);
  });

  it('survives clock edge cases: negative epoch and near-MAX_SAFE_INTEGER now', () => {
    // 5 consecutive failures at a pre-epoch clock → lockout lands at -5000 + 30s = 25s
    let negative = createInitialUnlockState();
    for (let i = 0; i < LOCKOUT_START_FAILURES; i++) {
      negative = recordFailure(negative, -5_000);
    }
    expect(negative.lockedUntilMs).toBe(25_000);

    const maxNow = Number.MAX_SAFE_INTEGER;
    let atMax = createInitialUnlockState();
    for (let i = 0; i < LOCKOUT_START_FAILURES; i++) {
      atMax = recordFailure(atMax, maxNow);
    }
    expect(Number.isFinite(atMax.lockedUntilMs)).toBe(true);
    // Clamped to MAX_SAFE_INTEGER — never Infinity despite now + 30s overflow
    expect(atMax.lockedUntilMs).toBe(maxNow);
    expect(canAttempt(atMax, maxNow)).toBe(true);
    expect(canAttempt(atMax, maxNow - 1)).toBe(false);
  });
});

describe('unlockGate — remainingLockoutMs (UI countdown source)', () => {
  it('returns 0 when attemptable and a positive, shrinking remainder while locked', () => {
    const t0 = 1_000_000;
    let state = createInitialUnlockState();
    for (let i = 0; i < LOCKOUT_START_FAILURES; i++) state = recordFailure(state, t0);

    expect(remainingLockoutMs(state, t0)).toBe(LOCKOUT_BASE_MS);
    expect(remainingLockoutMs(state, t0 + 10_000)).toBe(20_000);
    expect(remainingLockoutMs(state, t0 + LOCKOUT_BASE_MS)).toBe(0);
    expect(remainingLockoutMs(createInitialUnlockState(), t0)).toBe(0);
  });
});

describe('unlockGate — salted PIN hashing (SHA-256)', () => {
  it('is deterministic for the same pin+salt and injectable-digest based', () => {
    const a = hashPin('123456', 'deadbeef', nodeSha256);
    const b = hashPin('123456', 'deadbeef', nodeSha256);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('salt changes the digest (rainbow-table resistance) and pins differ', () => {
    expect(hashPin('123456', 'salt-one', nodeSha256)).not.toBe(
      hashPin('123456', 'salt-two', nodeSha256)
    );
    expect(hashPin('123456', 's', nodeSha256)).not.toBe(hashPin('654321', 's', nodeSha256));
  });

  it('matches the documented iterated hash: sha256 folded PIN_KDF_ITERATIONS times over "sm-auth-v2:<salt>:<pin>"', () => {
    expect(PIN_HASH_INPUT_PREFIX).toBe('sm-auth-v2');
    let acc = createHash('sha256').update('sm-auth-v2:cafe:4321', 'utf8').digest('hex');
    for (let i = 1; i < PIN_KDF_ITERATIONS; i++) {
      acc = createHash('sha256').update(acc, 'utf8').digest('hex');
    }
    expect(hashPin('4321', 'cafe', nodeSha256)).toBe(acc);
  });

  it('stretches the digest with exactly PIN_KDF_ITERATIONS (=1000) chained digest calls (Phase G M2)', () => {
    expect(PIN_KDF_ITERATIONS).toBe(1000);
    const calls: string[] = [];
    const spy: DigestFn = (input) => {
      calls.push(input);
      return nodeSha256(input);
    };
    hashPin('123456', 'deadbeef', spy);
    expect(calls).toHaveLength(1000);
    // First call consumes the domain-separated pin input; every later call consumes the previous digest.
    expect(calls[0]).toBe('sm-auth-v2:deadbeef:123456');
    expect(calls[1]).toBe(nodeSha256('sm-auth-v2:deadbeef:123456'));
    expect(calls[2]).toBe(nodeSha256(calls[1]));
  });

  it('iterated stretching changes the digest vs a single unsalted-iteration hash (offline cost truly ×1000)', () => {
    const single = nodeSha256('sm-auth-v2:deadbeef:123456');
    expect(hashPin('123456', 'deadbeef', nodeSha256)).not.toBe(single);
  });

  it('verifyPinHash accepts only the exact pin+salt pair (constant-time compare)', () => {
    const stored = hashPin('159357', 'abc123', nodeSha256);
    expect(verifyPinHash('159357', 'abc123', stored, nodeSha256)).toBe(true);
    expect(verifyPinHash('159358', 'abc123', stored, nodeSha256)).toBe(false);
    expect(verifyPinHash('1593570', 'abc123', stored, nodeSha256)).toBe(false);
    expect(verifyPinHash('159357', 'abc124', stored, nodeSha256)).toBe(false);
    expect(verifyPinHash('', 'abc123', stored, nodeSha256)).toBe(false);
  });

  it('default digest uses expo-crypto SHA-256 and equals node:crypto output for the same input', async () => {
    const viaExpo = await sha256Hex('sm-auth-v2:aa:0000');
    const viaNode = createHash('sha256').update('sm-auth-v2:aa:0000', 'utf8').digest('hex');
    expect(viaExpo).toBe(viaNode);
  });

  it('constantTimeEqual never short-circuits on length or content mismatch', () => {
    expect(constantTimeEqual('abcdef', 'abcdef')).toBe(true);
    expect(constantTimeEqual('abcdef', 'abcdeg')).toBe(false);
    expect(constantTimeEqual('abcdef', 'abcde')).toBe(false);
    expect(constantTimeEqual('', '')).toBe(true);
    expect(constantTimeEqual('áé', 'ae')).toBe(false);
    expect(constantTimeEqual('a\u0000b', 'a\u0000c')).toBe(false);
  });

  it('bytesToHex encodes entropy bytes for salt storage (lowercase, zero-padded)', () => {
    expect(bytesToHex(new Uint8Array([0, 1, 15, 16, 255]))).toBe('00010f10ff');
    expect(bytesToHex(new Uint8Array([]))).toBe('');
  });
});

describe('unlockGate — lockout state persistence (Phase G H1)', () => {
  it('serializes and restores a lockout state losslessly (remount must preserve failures + lockedUntilMs)', () => {
    const t0 = 7_777_000;
    let state = createInitialUnlockState();
    for (let i = 0; i < 6; i++) state = recordFailure(state, t0);
    const raw = serializeUnlockState(state);
    expect(typeof raw).toBe('string');
    expect(parseUnlockState(raw)).toEqual(state);
  });

  it('serializes the fresh state as an explicit zero record', () => {
    expect(parseUnlockState(serializeUnlockState(createInitialUnlockState()))).toEqual({
      failures: 0,
      lockedUntilMs: 0,
    });
  });

  it('fails closed on malformed / corrupted lockout records instead of fabricating state', () => {
    expect(parseUnlockState(null)).toBeNull();
    expect(parseUnlockState(undefined)).toBeNull();
    expect(parseUnlockState('')).toBeNull();
    expect(parseUnlockState('not-json{')).toBeNull();
    expect(parseUnlockState('42')).toBeNull();
    expect(parseUnlockState('null')).toBeNull();
    expect(parseUnlockState('[]')).toBeNull();
    expect(parseUnlockState('{}')).toBeNull();
    expect(parseUnlockState('{"failures":"5","lockedUntilMs":0}')).toBeNull();
    expect(parseUnlockState('{"failures":-1,"lockedUntilMs":0}')).toBeNull();
    expect(parseUnlockState('{"failures":1.5,"lockedUntilMs":0}')).toBeNull();
    expect(parseUnlockState('{"failures":5,"lockedUntilMs":"soon"}')).toBeNull();
    expect(parseUnlockState('{"failures":5,"lockedUntilMs":-9}')).toBeNull();
    expect(parseUnlockState('{"failures":5,"lockedUntilMs":1e999}')).toBeNull();
    expect(parseUnlockState('{"version":99,"failures":5,"lockedUntilMs":10}')).toBeNull();
  });

  it('rejects oversized payloads (storage-tampering guard) but accepts a huge failure count', () => {
    expect(parseUnlockState('x'.repeat(513))).toBeNull();
    const huge = serializeUnlockState({ failures: Number.MAX_SAFE_INTEGER, lockedUntilMs: 5 });
    expect(parseUnlockState(huge)).toEqual({ failures: Number.MAX_SAFE_INTEGER, lockedUntilMs: 5 });
  });
});

describe('unlockGate — atomic PIN credential envelope (Phase G L2)', () => {
  it('round-trips { salt, hash } as one JSON document (single SecureStore item)', () => {
    const cred = { salt: 'aabbccdd', hash: 'f'.repeat(64) };
    const raw = serializePinCredential(cred);
    expect(JSON.parse(raw)).toMatchObject({ version: 1, salt: cred.salt, hash: cred.hash });
    expect(parsePinCredential(raw)).toEqual(cred);
  });

  it('fails closed on malformed credentials: a crash-torn or tampered item can never be trusted', () => {
    expect(parsePinCredential(null)).toBeNull();
    expect(parsePinCredential('')).toBeNull();
    expect(parsePinCredential('{"salt":"aa"}')).toBeNull();
    expect(parsePinCredential('{"hash":"' + 'f'.repeat(64) + '"}')).toBeNull();
    expect(
      parsePinCredential('{"version":2,"salt":"aabbccdd","hash":"' + 'f'.repeat(64) + '"}')
    ).toBeNull();
    expect(
      parsePinCredential('{"version":1,"salt":"AABBCCDD","hash":"' + 'f'.repeat(64) + '"}')
    ).toBeNull();
    expect(
      parsePinCredential('{"version":1,"salt":"aabbccdd","hash":"' + 'F'.repeat(64) + '"}')
    ).toBeNull();
    expect(
      parsePinCredential('{"version":1,"salt":"aabbccdd","hash":"' + 'f'.repeat(63) + '"}')
    ).toBeNull();
    expect(
      parsePinCredential('{"version":1,"salt":"zzzz","hash":"' + 'f'.repeat(64) + '"}')
    ).toBeNull();
    expect(parsePinCredential('torn{"version":1')).toBeNull();
  });
});

describe('@repo/validators — auth SSOT schemas (Phase 5G)', () => {
  it('PinSchema accepts 4–8 digits only', () => {
    expect(PinSchema.safeParse('1234').success).toBe(true);
    expect(PinSchema.safeParse('000000').success).toBe(true);
    expect(PinSchema.safeParse('12345678').success).toBe(true);
    expect(PinSchema.safeParse('123').success).toBe(false);
    expect(PinSchema.safeParse('123456789').success).toBe(false);
    expect(PinSchema.safeParse('12a4').success).toBe(false);
    expect(PinSchema.safeParse('12 4').success).toBe(false);
    expect(PinSchema.safeParse('12.4').success).toBe(false);
    expect(PinSchema.safeParse('').success).toBe(false);
    expect(PinSchema.safeParse('1234\n').success).toBe(false);
    expect(PinSchema.safeParse(1234).success).toBe(false);
    expect(PinSchema.safeParse(null).success).toBe(false);
  });

  it('ApiTokenSchema requires a string of at least 16 characters', () => {
    expect(ApiTokenSchema.safeParse('a'.repeat(16)).success).toBe(true);
    expect(ApiTokenSchema.safeParse('a'.repeat(64)).success).toBe(true);
    expect(ApiTokenSchema.safeParse('a'.repeat(15)).success).toBe(false);
    expect(ApiTokenSchema.safeParse('').success).toBe(false);
    expect(ApiTokenSchema.safeParse(1234567890123456).success).toBe(false);
    expect(ApiTokenSchema.safeParse(null).success).toBe(false);
  });
});
