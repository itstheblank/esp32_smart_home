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
  .min(16, "API token must be at least 16 characters");

export type ApiTokenInput = z.infer<typeof ApiTokenSchema>;

/** Convenience guard used by pure services (fail-closed: non-strings are invalid). */
export function isValidPin(value: unknown): value is string {
  return PinSchema.safeParse(value).success;
}

export function isValidApiToken(value: unknown): value is string {
  return ApiTokenSchema.safeParse(value).success;
}
