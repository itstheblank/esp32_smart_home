import { z } from "zod";

/**
 * Auth validation SSOT (Phase 5G — Task G1).
 *
 * PIN: 4–8 digits, digits only — used both at enrolment (SplashScreen) and at
 * verification (unlock prompt). API token: opaque secret of at least 16 chars
 * used by ServerApiClient Bearer auth (Phase 5F/F3).
 */
export const PinSchema = z
  .string()
  .regex(/^[0-9]{4,8}$/, "PIN must be 4-8 digits");

export type PinInput = z.infer<typeof PinSchema>;

export const ApiTokenSchema = z
  .string()
  .min(16, "API token must be at least 16 characters")
  .regex(/^[\x21-\x7E]+$/, "API token must not contain spaces or control characters");

export type ApiTokenInput = z.infer<typeof ApiTokenSchema>;

const WEAK_PINS = new Set([
  "0000", "1111", "2222", "3333", "4444", "5555", "6666", "7777", "8888", "9999",
  "1234", "4321", "123456", "654321", "000000", "111111", "12345678", "87654321",
]);

/** Detects trivially guessable PINs (all-same digit or simple sequential runs). */
export function isWeakPin(value: string): boolean {
  if (!PinSchema.safeParse(value).success) return true;
  if (WEAK_PINS.has(value)) return true;
  if (/^(\d)\1+$/.test(value)) return true;
  let asc = true;
  let desc = true;
  for (let i = 1; i < value.length; i++) {
    const diff = value.charCodeAt(i) - value.charCodeAt(i - 1);
    if (diff !== 1) asc = false;
    if (diff !== -1) desc = false;
  }
  return asc || desc;
}

/** Convenience guard used by pure services (fail-closed: non-strings are invalid). */
export function isValidPin(value: unknown): value is string {
  return PinSchema.safeParse(value).success;
}

export function isValidApiToken(value: unknown): value is string {
  return ApiTokenSchema.safeParse(value).success;
}
