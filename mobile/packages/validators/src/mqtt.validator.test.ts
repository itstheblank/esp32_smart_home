import { describe, it, expect } from "vitest";
import {
  LightCommandSchema,
  DoorCommandSchema,
  MqttCommandPayloadSchema,
  MqttLogPayloadSchema,
  RfidLogDataSchema,
  parseMqttCommandPayload,
  parseMqttLogPayload,
  parseAccessEventPayload,
  RfidTagDataSchema,
  MqttCommandV2Schema,
  MqttLogV2Schema,
  validateMqttCommandV2,
  parseMqttLogV2Payload,
} from "./index";

describe("MQTT Validators v2.0.0 — Wire Boundary & Fail-Closed SSOT", () => {
  describe("Actuator command vocabularies", () => {
    it.each<[string, boolean]>([
      ["ON", true],
      ["OFF", true],
      ["on", false],
      ["ON\n", false],
      [" ON", false],
      ["TOGGLE", false],
      ["", false],
    ])("[Wire][Light] command %j valid=%s", (input, expected) => {
      expect(LightCommandSchema.safeParse(input).success).toBe(expected);
    });

    it.each<[string, boolean]>([
      ["OPEN", true],
      ["CLOSE", true],
      ["CLOSED", false],
      ["close", false],
      ["CLOSE\n", false],
    ])("[Wire][Door] command %j valid=%s", (input, expected) => {
      expect(DoorCommandSchema.safeParse(input).success).toBe(expected);
    });
  });

  describe("smarthome/cmd JSON envelope (v2.0.0)", () => {
    it("[Wire][Cmd] accepts valid LIGHT and DOOR commands with default data", () => {
      const lightRes = MqttCommandPayloadSchema.safeParse({
        device: "LIGHT",
        id: 1,
        action: "ON",
        data: {},
      });
      expect(lightRes.success).toBe(true);

      const doorRes = parseMqttCommandPayload(
        JSON.stringify({ device: "DOOR", id: 1, action: "CLOSE", data: {} }),
      );
      expect(doorRes.success).toBe(true);
      expect(doorRes.data).toEqual({
        device: "DOOR",
        id: 1,
        action: "CLOSE",
        data: {},
      });
    });

    it.each<[string, unknown]>([
      [
        "DOOR with state CLOSED instead of command CLOSE",
        { device: "DOOR", id: 1, action: "CLOSED", data: {} },
      ],
      [
        "LIGHT with DOOR action OPEN",
        { device: "LIGHT", id: 1, action: "OPEN", data: {} },
      ],
      [
        "non-commandable sensor device",
        { device: "MOTION_SENSOR", id: 1, action: "ON", data: {} },
      ],
      [
        "zero or negative device id",
        { device: "LIGHT", id: 0, action: "ON", data: {} },
      ],
      [
        "non-integer device id",
        { device: "LIGHT", id: 1.5, action: "ON", data: {} },
      ],
      [
        "array data instead of plain object",
        { device: "LIGHT", id: 1, action: "ON", data: [] },
      ],
    ])("[Wire][Cmd] rejects invalid command: %s", (_label, payload) => {
      expect(MqttCommandPayloadSchema.safeParse(payload).success).toBe(false);
    });

    it("[Wire][Cmd] rejects payloads exceeding 160 UTF-8 bytes", () => {
      const oversized = JSON.stringify({
        device: "LIGHT",
        id: 1,
        action: "ON",
        data: { pad: "x".repeat(140) },
      });
      expect(Buffer.byteLength(oversized, "utf8")).toBeGreaterThan(160);
      const result = parseMqttCommandPayload(oversized);
      expect(result.success).toBe(false);
    });
  });

  describe("smarthome/logs JSON envelope (v2.0.0)", () => {
    it("[Wire][Log] parses valid firmware log messages", () => {
      const raw = JSON.stringify({
        device: "RFID_READER",
        id: 1,
        action: "RFID_TAG_DETECTED",
        success: true,
        data: { tagId: "C44E0307", tagLen: 4 },
      });
      const result = parseMqttLogPayload(raw);
      expect(result.success).toBe(true);
      expect(result.data).toEqual({
        device: "RFID_READER",
        id: 1,
        action: "RFID_TAG_DETECTED",
        success: true,
        data: { tagId: "C44E0307", tagLen: 4 },
      });
    });

    it.each<[string, string]>([
      ["non-JSON string", "ON"],
      ["JSON array", "[]"],
      ["missing success boolean", JSON.stringify({ device: "LIGHT", id: 1, action: "ON", data: {} })],
      ["string id", JSON.stringify({ device: "LIGHT", id: "1", action: "ON", success: true, data: {} })],
      ["negative id", JSON.stringify({ device: "LIGHT", id: -1, action: "ON", success: true, data: {} })],
      ["empty device name", JSON.stringify({ device: "", id: 1, action: "ON", success: true, data: {} })],
      ["array data (fail-closed)", JSON.stringify({ device: "LIGHT", id: 1, action: "ON", success: true, data: [1, 2] })],
      ["string data (fail-closed)", JSON.stringify({ device: "LIGHT", id: 1, action: "ON", success: true, data: "bad" })],
      ["null data (fail-closed)", JSON.stringify({ device: "LIGHT", id: 1, action: "ON", success: true, data: null })],
    ])("[Wire][Log] rejects off-contract payload (%s)", (_label, raw) => {
      expect(parseMqttLogPayload(raw).success).toBe(false);
    });

    it("[Wire][Log] enforces 192 UTF-8 byte ceiling (accepts <= 192, rejects 193)", () => {
      const base = { device: "LIGHT", id: 1, action: "ON", success: true, data: { m: "" } };
      const overhead = Buffer.byteLength(JSON.stringify(base), "utf8");
      const exact192 = JSON.stringify({ ...base, data: { m: "a".repeat(192 - overhead) } });
      const over193 = JSON.stringify({ ...base, data: { m: "a".repeat(193 - overhead) } });

      expect(Buffer.byteLength(exact192, "utf8")).toBe(192);
      expect(Buffer.byteLength(over193, "utf8")).toBe(193);

      expect(parseMqttLogPayload(exact192).success).toBe(true);
      expect(parseMqttLogPayload(over193).success).toBe(false);
    });

    it("[Wire][Log] schema accepts SYSTEM id=0", () => {
      const res = MqttLogPayloadSchema.safeParse({
        device: "SYSTEM",
        id: 0,
        action: "OFFLINE",
        success: true,
        data: {},
      });
      expect(res.success).toBe(true);
    });
  });

  describe("RFID tagId & tagLen (bytes) validation", () => {
    it("[Wire][RFID] normalizes lowercase hex and accepts 4-byte & 7-byte UIDs", () => {
      const uid4 = RfidLogDataSchema.safeParse({ tagId: "c44e0307", tagLen: 4 });
      expect(uid4.success).toBe(true);
      if (uid4.success) expect(uid4.data.tagId).toBe("C44E0307");

      const uid7 = RfidLogDataSchema.safeParse({
        tagId: "04A1B2C3D4E5F6",
        tagLen: 7,
      });
      expect(uid7.success).toBe(true);

      const noLen = RfidLogDataSchema.safeParse({ tagId: "A1B2C3D4" });
      expect(noLen.success).toBe(true);
    });

    it.each<[string, unknown]>([
      ["odd hex length (3 chars)", { tagId: "ABC" }],
      ["tagLen mismatches byte length (8 instead of 4)", { tagId: "C44E0307", tagLen: 8 }],
      ["tagLen exceeds 8 bytes", { tagId: "010203040506070809", tagLen: 9 }],
      ["tagLen zero", { tagId: "", tagLen: 0 }],
      ["non-hex characters", { tagId: "ZZZZZZZZ", tagLen: 4 }],
    ])("[Wire][RFID] rejects invalid RFID data (%s)", (_label, data) => {
      expect(RfidLogDataSchema.safeParse(data).success).toBe(false);
    });

    it("[Wire][AccessEvent] parses valid 4-byte and 7-byte access events and rejects invalid ones", () => {
      const ok4 = parseAccessEventPayload(
        JSON.stringify({ uid: "c44e0307", result: "GRANTED" }),
      );
      expect(ok4.success).toBe(true);
      expect(ok4.data).toEqual({ uid: "C44E0307", result: "GRANTED" });

      const ok7 = parseAccessEventPayload(
        JSON.stringify({ uid: "04A1B2C3D4E5F6", result: "DENIED" }),
      );
      expect(ok7.success).toBe(true);
      expect(ok7.data).toEqual({ uid: "04A1B2C3D4E5F6", result: "DENIED" });

      expect(
        parseAccessEventPayload(JSON.stringify({ uid: "123", result: "GRANTED" }))
          .success,
      ).toBe(false);
      expect(
        parseAccessEventPayload(
          JSON.stringify({ uid: "A1B2C3D4", result: "UNKNOWN" }),
        ).success,
      ).toBe(false);
      expect(parseAccessEventPayload("not a json").success).toBe(false);
    });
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

  it("[Wire][RFID] preserves the optional reason field on DENIED RFID data (4-way contract parity)", () => {
    // Firmware replay-window denial: logRfid(..., false, "REPLAY_WINDOW")
    const replayData = {
      tagId: "DEADBEEF",
      tagLen: 4,
      result: "DENIED",
      reason: "REPLAY_WINDOW",
    };

    const logData = RfidLogDataSchema.safeParse(replayData);
    expect(logData.success).toBe(true);
    if (logData.success) expect(logData.data.reason).toBe("REPLAY_WINDOW");

    const tagData = RfidTagDataSchema.safeParse({
      tagId: "DEADBEEF",
      tagLen: 8,
      result: "DENIED",
      reason: "REPLAY_WINDOW",
    });
    expect(tagData.success).toBe(true);

    // The full smarthome/logs envelope with a REPLAY_WINDOW denial payload
    // parses cleanly and keeps data.reason intact.
    const raw = JSON.stringify({
      device: "RFID_READER",
      id: 1,
      action: "RFID_TAG_DETECTED",
      success: false,
      data: { tagId: "C44E0307", tagLen: 4, result: "DENIED", reason: "REPLAY_WINDOW" },
    });
    const log = parseMqttLogPayload(raw);
    expect(log.success).toBe(true);
    expect(log.data?.data).toMatchObject({
      result: "DENIED",
      reason: "REPLAY_WINDOW",
    });
  });

  it("[Wire][RFID] reason stays optional and rejects empty or non-string values", () => {
    expect(
      RfidLogDataSchema.safeParse({ tagId: "DEADBEEF", tagLen: 4 }).success,
    ).toBe(true);
    expect(
      RfidLogDataSchema.safeParse({ tagId: "DEADBEEF", tagLen: 4, reason: "" })
        .success,
    ).toBe(false);
    expect(
      RfidLogDataSchema.safeParse({
        tagId: "DEADBEEF",
        tagLen: 4,
        reason: 42,
      }).success,
    ).toBe(false);
    expect(
      RfidTagDataSchema.safeParse({ tagId: "DEADBEEF", tagLen: 8, reason: "" })
        .success,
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
