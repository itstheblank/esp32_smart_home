import { z } from "zod";
import {
  ASYNC_CONFIG,
  COMMANDABLE_DEVICES,
  LIGHT_COMMANDS,
  LIGHT_STATES,
  DOOR_COMMANDS,
  DOOR_STATES,
  MOTION_STATES,
  SYSTEM_ONLINE_STATES,
  ACCESS_RESULTS,
  type MqttCommandPayload,
  type MqttLogPayload,
} from "@repo/contracts";

function utf8ByteLength(value: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(value).length;
  }
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

const PlainObjectSchema = z
  .record(z.unknown())
  .refine(
    (val) => val !== null && typeof val === "object" && !Array.isArray(val),
    "data must be a plain JSON object",
  );

// --- COMMAND VALIDATORS ---
export const LightCommandSchema = z.enum(LIGHT_COMMANDS);
export type LightCommandInput = z.infer<typeof LightCommandSchema>;

export const DoorCommandSchema = z.enum(DOOR_COMMANDS);
export type DoorCommandInput = z.infer<typeof DoorCommandSchema>;

// --- STATE VALIDATORS ---
export const LightStateSchema = z.enum(LIGHT_STATES);
export type LightStateOutput = z.infer<typeof LightStateSchema>;

export const DoorStateSchema = z.enum(DOOR_STATES);
export type DoorStateOutput = z.infer<typeof DoorStateSchema>;

export const MotionStateSchema = z.enum(MOTION_STATES);
export type MotionStateOutput = z.infer<typeof MotionStateSchema>;

export const SystemOnlineStateSchema = z.enum(SYSTEM_ONLINE_STATES);
export type SystemOnlineStateOutput = z.infer<typeof SystemOnlineStateSchema>;

// --- CONTRACT v2.0.0 WIRE ENVELOPES ---
const LightCommandEnvelopeSchema = z.object({
  device: z.literal("LIGHT"),
  id: z.number().int().positive(),
  action: LightCommandSchema,
  data: PlainObjectSchema.default({}),
});

const DoorCommandEnvelopeSchema = z.object({
  device: z.literal("DOOR"),
  id: z.number().int().positive(),
  action: DoorCommandSchema,
  data: PlainObjectSchema.default({}),
});

export const MqttCommandPayloadSchema = z.discriminatedUnion("device", [
  LightCommandEnvelopeSchema,
  DoorCommandEnvelopeSchema,
]);
export type MqttCommandPayloadInput = z.infer<typeof MqttCommandPayloadSchema>;

export const MqttLogPayloadSchema = z.object({
  device: z.string().min(1),
  id: z.number().int().min(0),
  action: z.string(),
  success: z.boolean(),
  data: PlainObjectSchema,
});
export type MqttLogPayloadOutput = z.infer<typeof MqttLogPayloadSchema>;

// --- RFID VALIDATORS (Contract v2.0.0: tagLen in bytes 1..8, tagId 2..16 uppercase hex) ---
const HexUidSchema = z
  .string()
  .trim()
  .regex(
    /^[0-9A-Fa-f]{2,16}$/,
    "UID must be 2 to 16 hexadecimal characters without spaces",
  )
  .refine((uid) => uid.length % 2 === 0, "UID hex length must be even")
  .transform((uid) => uid.toUpperCase());

export const RfidLogDataSchema = z
  .object({
    tagId: HexUidSchema,
    tagLen: z
      .number()
      .int()
      .min(ASYNC_CONFIG.RFID_TAG_LEN_MIN)
      .max(ASYNC_CONFIG.RFID_TAG_LEN_MAX)
      .optional(),
    reason: z
      .string()
      .min(1, "reason must be a non-empty denial reason string")
      .optional(),
  })
  .refine(
    (val) => val.tagLen === undefined || val.tagId.length === val.tagLen * 2,
    "tagLen (bytes) must equal tagId.length / 2",
  );
export type RfidLogDataOutput = z.infer<typeof RfidLogDataSchema>;

export const AccessEventSchema = z.object({
  uid: HexUidSchema,
  result: z.enum(ACCESS_RESULTS),
});
export type AccessEventInput = z.infer<typeof AccessEventSchema>;

export interface ValidationResult<T> {
  success: boolean;
  data?: T;
  error?: string;
}

export function parseMqttCommandPayload(
  raw: string,
): ValidationResult<MqttCommandPayload> {
  if (utf8ByteLength(raw) > ASYNC_CONFIG.MAX_CMD_PAYLOAD_BYTES) {
    return {
      success: false,
      error: `Command payload exceeds ${ASYNC_CONFIG.MAX_CMD_PAYLOAD_BYTES} bytes`,
    };
  }
  try {
    const json = JSON.parse(raw);
    const parsed = MqttCommandPayloadSchema.safeParse(json);
    if (!parsed.success) {
      return {
        success: false,
        error: parsed.error.issues.map((i) => i.message).join(", "),
      };
    }
    return { success: true, data: parsed.data as MqttCommandPayload };
  } catch {
    return { success: false, error: "Invalid JSON command payload" };
  }
}

export function parseMqttLogPayload(
  raw: string,
): ValidationResult<MqttLogPayload> {
  if (utf8ByteLength(raw) > ASYNC_CONFIG.MAX_LOG_PAYLOAD_BYTES) {
    return {
      success: false,
      error: `Log payload exceeds ${ASYNC_CONFIG.MAX_LOG_PAYLOAD_BYTES} bytes`,
    };
  }
  try {
    const json = JSON.parse(raw);
    const parsed = MqttLogPayloadSchema.safeParse(json);
    if (!parsed.success) {
      return {
        success: false,
        error: parsed.error.issues.map((i) => i.message).join(", "),
      };
    }
    return { success: true, data: parsed.data as MqttLogPayload };
  } catch {
    return { success: false, error: "Invalid JSON log payload" };
  }
}

export function parseAccessEventPayload(
  raw: string,
): ValidationResult<AccessEventInput> {
  try {
    const json = JSON.parse(raw);
    const parsed = AccessEventSchema.safeParse(json);
    if (!parsed.success) {
      return {
        success: false,
        error: parsed.error.issues.map((i) => i.message).join(", "),
      };
    }
    return { success: true, data: parsed.data as AccessEventInput };
  } catch {
    return {
      success: false,
      error: "Nội dung gói tin không phải định dạng JSON hợp lệ",
    };
  }
}

const NonArrayRecordSchema = z.record(z.string(), z.unknown());

/** RFID_TAG_DETECTED event data payload (`data` field inside smarthome/logs) */
export const RfidTagDataSchema = z.object({
  tagId: z
    .string()
    .trim()
    .regex(
      /^[0-9A-Fa-f]{2,16}$/,
      "tagId phải là chuỗi Hex từ 2 đến 16 ký tự (vd: A1B2C3D4)",
    ),
  tagLen: z
    .number()
    .int()
    .positive()
    .max(8, "tagLen không được vượt quá 8 bytes UID"),
  reason: z
    .string()
    .min(1, "reason phải là chuỗi lý do từ chối không rỗng")
    .optional(),
});
export type RfidTagData = z.infer<typeof RfidTagDataSchema>;

/** Command JSON published to `smarthome/cmd` */
export const MqttCommandV2Schema = z
  .object({
    device: z.enum(COMMANDABLE_DEVICES),
    id: z.number().int().nonnegative(),
    action: z.string().min(1),
    data: NonArrayRecordSchema.default({}),
  })
  .superRefine((val, ctx) => {
    if (
      val.device === "LIGHT" &&
      !(LIGHT_COMMANDS as readonly string[]).includes(val.action)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["action"],
        message: `Hành động LIGHT không hợp lệ: ${val.action}`,
      });
    }
    if (
      val.device === "DOOR" &&
      !(DOOR_COMMANDS as readonly string[]).includes(val.action)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["action"],
        message: `Hành động DOOR không hợp lệ: ${val.action}`,
      });
    }
  });
export type MqttCommandV2Input = z.infer<typeof MqttCommandV2Schema>;

/** Validate an outbound/inbound v2 command object against `MqttCommandV2Schema`. */
export function validateMqttCommandV2(input: unknown): {
  success: boolean;
  data?: MqttCommandPayload;
  error?: string;
} {
  const parsed = MqttCommandV2Schema.safeParse(input);
  if (!parsed.success) {
    return {
      success: false,
      error: parsed.error.issues.map((i) => i.message).join(", "),
    };
  }
  return { success: true, data: parsed.data as MqttCommandPayload };
}

/** Log JSON published to `smarthome/logs` */
export const MqttLogV2Schema = z.object({
  device: z.string().min(1),
  id: z.number().int().nonnegative(),
  action: z.string().min(1),
  success: z.boolean(),
  data: NonArrayRecordSchema,
});
export type MqttLogV2 = z.infer<typeof MqttLogV2Schema>;

/**
 * Parse and validate a raw `smarthome/logs` payload against contract v2.0.0,
 * enforcing the 192-byte UTF-8 serialization limit.
 */
export function parseMqttLogV2Payload(raw: string): {
  success: boolean;
  data?: MqttLogPayload;
  error?: string;
} {
  if (typeof raw !== "string") {
    return {
      success: false,
      error: "Payload phải là chuỗi JSON",
    };
  }
  if (utf8ByteLength(raw) > ASYNC_CONFIG.MAX_LOG_PAYLOAD_BYTES) {
    return {
      success: false,
      error: `Gói tin vượt quá giới hạn ${ASYNC_CONFIG.MAX_LOG_PAYLOAD_BYTES} bytes`,
    };
  }
  try {
    const json: unknown = JSON.parse(raw);
    const parsed = MqttLogV2Schema.safeParse(json);
    if (!parsed.success) {
      return {
        success: false,
        error: parsed.error.issues.map((i) => i.message).join(", "),
      };
    }
    return { success: true, data: parsed.data as MqttLogPayload };
  } catch (_e) {
    return {
      success: false,
      error: "Nội dung gói tin không phải định dạng JSON hợp lệ",
    };
  }
}
