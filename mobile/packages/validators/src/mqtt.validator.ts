import { z } from "zod";
import {
  LIGHT_COMMANDS,
  LIGHT_STATES,
  DOOR_COMMANDS,
  DOOR_STATES,
  MOTION_STATES,
  SYSTEM_ONLINE_STATES,
  ACCESS_RESULTS,
  COMMANDABLE_DEVICES,
  ASYNC_CONFIG,
  type MqttCommandPayload,
  type MqttLogPayload,
} from "@repo/contracts";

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

// --- EVENT VALIDATORS (RFID ACCESS) ---
/**
 * Thẩm định định dạng sự kiện quẹt thẻ RFID
 * - UID: 8 ký tự Hex (chữ hoa hoặc chữ thường, không khoảng trắng)
 * - Result: GRANTED | DENIED
 */
export const AccessEventSchema = z.object({
  uid: z
    .string()
    .trim()
    .regex(
      /^[0-9A-Fa-f]{8}$/,
      "Mã thẻ UID phải là chuỗi Hex 8 ký tự (vd: A1B2C3D4)",
    ),
  result: z.enum(ACCESS_RESULTS),
});
export type AccessEventInput = z.infer<typeof AccessEventSchema>;

/**
 * Thẩm định payload JSON an toàn từ MQTT, fail-closed
 */
export function parseAccessEventPayload(raw: string): {
  success: boolean;
  data?: AccessEventInput;
  error?: string;
} {
  try {
    const json = JSON.parse(raw);
    const parsed = AccessEventSchema.safeParse(json);
    if (!parsed.success) {
      return {
        success: false,
        error: parsed.error.issues.map((i) => i.message).join(", "),
      };
    }
    return { success: true, data: parsed.data };
  } catch (_e) {
    return {
      success: false,
      error: "Nội dung gói tin không phải định dạng JSON hợp lệ",
    };
  }
}

// --- CONTRACT v2.0.0 VALIDATORS (smarthome/cmd & smarthome/logs) ---

function getUtf8ByteLength(value: string): number {
  const Encoder = (
    globalThis as {
      TextEncoder?: new () => { encode: (s: string) => Uint8Array };
    }
  ).TextEncoder;
  if (typeof Encoder === "function") {
    return new Encoder().encode(value).length;
  }
  // encodeURIComponent fallback: it throws URIError on lone surrogates, so
  // replace each unpaired surrogate with U+FFFD (3 UTF-8 bytes), matching
  // TextEncoder's replacement-character behavior.
  let normalized = "";
  for (const ch of value) {
    const codePoint = ch.codePointAt(0) ?? 0;
    normalized += codePoint >= 0xd800 && codePoint <= 0xdfff ? "\u{FFFD}" : ch;
  }
  return encodeURIComponent(normalized).replace(/%[0-9A-F]{2}/gi, "x").length;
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
  result: z.enum(ACCESS_RESULTS).optional(),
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
  if (getUtf8ByteLength(raw) > ASYNC_CONFIG.MAX_LOG_PAYLOAD_BYTES) {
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
