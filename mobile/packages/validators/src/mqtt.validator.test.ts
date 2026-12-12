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
});
