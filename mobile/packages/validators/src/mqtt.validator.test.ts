import { describe, it, expect } from "vitest";
import {
  LightCommandSchema,
  DoorCommandSchema,
  AccessEventSchema,
  parseAccessEventPayload,
  RfidTagDataSchema,
  MqttCommandV2Schema,
  MqttLogV2Schema,
  validateMqttCommandV2,
  parseMqttLogV2Payload,
} from "./index";

describe("MQTT Validators & Wire Boundary Parsing", () => {
  it("should validate valid Light commands and reject invalid ones", () => {
    expect(LightCommandSchema.safeParse("ON").success).toBe(true);
    expect(LightCommandSchema.safeParse("OFF").success).toBe(true);
    expect(LightCommandSchema.safeParse("on").success).toBe(false); // Case sensitive!
    expect(LightCommandSchema.safeParse("ON\n").success).toBe(false); // No trailing newline!
    expect(LightCommandSchema.safeParse("TOGGLE").success).toBe(false);
  });

  it("should validate valid Door commands and strictly enforce CLOSE", () => {
    expect(DoorCommandSchema.safeParse("OPEN").success).toBe(true);
    expect(DoorCommandSchema.safeParse("CLOSE").success).toBe(true);
    expect(DoorCommandSchema.safeParse("CLOSED").success).toBe(false); // CLOSED is state, not command!
  });

  it("should parse valid RFID access events", () => {
    const raw = JSON.stringify({ uid: "A1B2C3D4", result: "GRANTED" });
    const result = parseAccessEventPayload(raw);
    expect(result.success).toBe(true);
    expect(result.data?.uid).toBe("A1B2C3D4");
    expect(result.data?.result).toBe("GRANTED");
  });

  it("should reject invalid RFID access events (invalid UID or unknown result)", () => {
    // UID not 8 hex chars
    const raw1 = JSON.stringify({ uid: "123", result: "GRANTED" });
    expect(parseAccessEventPayload(raw1).success).toBe(false);

    // Invalid result
    const raw2 = JSON.stringify({ uid: "A1B2C3D4", result: "UNKNOWN" });
    expect(parseAccessEventPayload(raw2).success).toBe(false);

    // Malformed JSON
    expect(parseAccessEventPayload("not a json").success).toBe(false);
  });

  it("should validate contract v2 commands and reject invalid actions/devices", () => {
    expect(
      validateMqttCommandV2({
        device: "LIGHT",
        id: 1,
        action: "ON",
        data: {},
      }),
    ).toEqual({
      success: true,
      data: { device: "LIGHT", id: 1, action: "ON", data: {} },
    });

    expect(
      MqttCommandV2Schema.safeParse({
        device: "DOOR",
        id: 1,
        action: "CLOSE",
      }).success,
    ).toBe(true);

    expect(
      validateMqttCommandV2({
        device: "DOOR",
        id: 1,
        action: "CLOSED",
        data: {},
      }).success,
    ).toBe(false);

    expect(
      validateMqttCommandV2({
        device: "PIR",
        id: 1,
        action: "ON",
        data: {},
      }).success,
    ).toBe(false);

    expect(
      validateMqttCommandV2({
        device: "LIGHT",
        id: -1,
        action: "ON",
        data: {},
      }).success,
    ).toBe(false);
  });

  it("should validate RfidTagDataSchema with optional result", () => {
    expect(
      RfidTagDataSchema.safeParse({ tagId: "a1b2c3d4", tagLen: 8 }).success,
    ).toBe(true);
    expect(
      RfidTagDataSchema.safeParse({
        tagId: "DEADBEEF",
        tagLen: 8,
        result: "DENIED",
      }).success,
    ).toBe(true);
    expect(
      RfidTagDataSchema.safeParse({ tagId: "INVALID!", tagLen: 8 }).success,
    ).toBe(false);
    expect(
      RfidTagDataSchema.safeParse({ tagId: "A1B2C3D4", tagLen: 0 }).success,
    ).toBe(false);
  });

  it("should enforce rfidDataSchema tagLen max 8 (contract v2.0.0)", () => {
    expect(
      RfidTagDataSchema.safeParse({ tagId: "A1B2C3D4", tagLen: 8 }).success,
    ).toBe(true);
    expect(
      RfidTagDataSchema.safeParse({ tagId: "A1B2C3D4", tagLen: 9 }).success,
    ).toBe(false);
    expect(
      RfidTagDataSchema.safeParse({ tagId: "A1B2C3D4", tagLen: 99 }).success,
    ).toBe(false);
    expect(
      RfidTagDataSchema.safeParse({ tagId: "A1B2C3D4", tagLen: 8.5 }).success,
    ).toBe(false);
  });

  it("should count UTF-8 byte length safely for lone surrogates", () => {
    // Raw payload containing literal lone surrogates (not JSON-escaped):
    // the TextEncoder fallback must normalize them to U+FFFD (3 bytes each)
    // instead of throwing URIError from encodeURIComponent.
    const makeLog = (msg: string) =>
      `{"device":"SYSTEM","id":0,"action":"INFO","success":true,"data":{"msg":"${msg}"}}`;

    // A few lone surrogates: must not throw and must pass (small payload)
    const small = makeLog("\uD800\uDBFF");
    expect(() => parseMqttLogV2Payload(small)).not.toThrow();
    expect(parseMqttLogV2Payload(small).success).toBe(true);

    // 70 lone surrogates x 3 bytes (U+FFFD) = 210 bytes > 192 budget:
    // must be rejected fail-closed, never crash.
    const oversized = makeLog("\uD800".repeat(70));
    expect(parseMqttLogV2Payload(oversized).success).toBe(false);

    // Same payload through the encodeURIComponent fallback branch (no
    // TextEncoder available) — lone surrogates must still be normalized.
    const originalEncoder = globalThis.TextEncoder;
    try {
      (globalThis as { TextEncoder?: unknown }).TextEncoder = undefined;
      expect(() => parseMqttLogV2Payload(small)).not.toThrow();
      expect(parseMqttLogV2Payload(small).success).toBe(true);
      expect(parseMqttLogV2Payload(oversized).success).toBe(false);
    } finally {
      globalThis.TextEncoder = originalEncoder;
    }
  });

  it("should parse valid contract v2 logs and reject >192 UTF-8 byte or malformed logs", () => {
    const validRaw = JSON.stringify({
      device: "RFID_READER",
      id: 1,
      action: "RFID_TAG_DETECTED",
      success: true,
      data: { tagId: "12345678", tagLen: 8, result: "GRANTED" },
    });
    const parsed = parseMqttLogV2Payload(validRaw);
    expect(parsed.success).toBe(true);
    expect(parsed.data?.device).toBe("RFID_READER");

    expect(
      MqttLogV2Schema.safeParse({
        device: "SYSTEM",
        id: 0,
        action: "OFFLINE",
        success: true,
        data: {},
      }).success,
    ).toBe(true);

    // Exactly 192 UTF-8 bytes succeeds
    const baseObj = {
      device: "SYSTEM",
      id: 0,
      action: "INFO",
      success: true,
      data: { msg: "" },
    };
    const overhead = JSON.stringify(baseObj).length;
    baseObj.data.msg = "a".repeat(192 - overhead);
    const exact192 = JSON.stringify(baseObj);
    expect(exact192.length).toBe(192);
    expect(parseMqttLogV2Payload(exact192).success).toBe(true);

    // 193 ASCII bytes fails
    baseObj.data.msg = "a".repeat(193 - overhead);
    expect(parseMqttLogV2Payload(JSON.stringify(baseObj)).success).toBe(false);

    // Multi-byte UTF-8 (>192 bytes even if string.length <= 192) fails
    baseObj.data.msg = "á".repeat(80); // 160 bytes in msg + overhead > 192
    const multiByteRaw = JSON.stringify(baseObj);
    expect(multiByteRaw.length).toBeLessThan(192);
    expect(parseMqttLogV2Payload(multiByteRaw).success).toBe(false);

    // Non-object data / non-int id / missing success fail
    expect(
      parseMqttLogV2Payload(
        JSON.stringify({
          device: "LIGHT",
          id: 1,
          action: "ON",
          success: true,
          data: [],
        }),
      ).success,
    ).toBe(false);
    expect(
      parseMqttLogV2Payload(
        JSON.stringify({
          device: "LIGHT",
          id: "1",
          action: "ON",
          success: true,
          data: {},
        }),
      ).success,
    ).toBe(false);
  });
});
