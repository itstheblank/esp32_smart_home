import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import {
  MQTT_TOPICS,
  MQTT_CONTRACT_VERSION,
  MQTT_ERROR_ACTIONS,
  LIGHT_COMMANDS,
  LIGHT_STATES,
  DOOR_COMMANDS,
  DOOR_STATES,
  ASYNC_CONFIG,
  canTransitionBroker,
  canTransitionLight,
  canTransitionDoor,
  type BrokerStatus,
  type LightFsmState,
  type DoorFsmState,
} from "./index";

describe("Contracts SSOT Validation (MQTT v2.0.0)", () => {
  const contractPath = path.resolve(
    __dirname,
    "../../../../docs/contracts/mqtt-contract.json",
  );
  const loadContract = () => JSON.parse(fs.readFileSync(contractPath, "utf8"));

  it("[Contract][Topics] matches docs/contracts/mqtt-contract.json topics, version, and retain=false", () => {
    expect(fs.existsSync(contractPath)).toBe(true);
    const contract = loadContract();

    expect(contract.version).toBe(MQTT_CONTRACT_VERSION);
    const docTopics = contract.topics.map((t: { topic: string }) => t.topic);
    expect(docTopics).toEqual([MQTT_TOPICS.CMD, MQTT_TOPICS.LOGS]);

    for (const entry of contract.topics) {
      expect(entry.retain).toBe(false);
    }
  });

  it("[Contract][Bounds] matches payload byte limits, keep-alive, error actions, and RFID byte constraints", () => {
    const contract = loadContract();
    const cmdTopic = contract.topics.find(
      (t: { topic: string }) => t.topic === MQTT_TOPICS.CMD,
    );
    const logsTopic = contract.topics.find(
      (t: { topic: string }) => t.topic === MQTT_TOPICS.LOGS,
    );

    expect(cmdTopic.maxPayloadBytes).toBe(ASYNC_CONFIG.MAX_CMD_PAYLOAD_BYTES);
    expect(logsTopic.maxPayloadBytes).toBe(ASYNC_CONFIG.MAX_LOG_PAYLOAD_BYTES);
    expect(contract.connection.keepAliveSec).toBe(
      ASYNC_CONFIG.MQTT_KEEP_ALIVE_SEC,
    );
    expect(logsTopic.actions.UNKNOWN).toEqual([...MQTT_ERROR_ACTIONS]);
    expect(logsTopic.rfid.tagLenUnit).toBe("bytes");
    expect(logsTopic.rfid.tagLenMin).toBe(ASYNC_CONFIG.RFID_TAG_LEN_MIN);
    expect(logsTopic.rfid.tagLenMax).toBe(ASYNC_CONFIG.RFID_TAG_LEN_MAX);
    // 4-way parity: optional firmware denial reason on DENIED RFID logs
    // (mirrors RfidTagData.reason / RfidLogDataSchema.reason).
    expect(logsTopic.rfidDataSchema.reason).toBeDefined();
  });

  it("[Contract][Vocabulary] enforces DOOR command CLOSE vs state CLOSED and LIGHT ON/OFF", () => {
    expect(LIGHT_COMMANDS).toEqual(["ON", "OFF"]);
    expect(LIGHT_STATES).toEqual(["ON", "OFF"]);

    expect(DOOR_COMMANDS).toEqual(["OPEN", "CLOSE"]);
    expect(DOOR_COMMANDS).not.toContain("CLOSED");

    expect(DOOR_STATES).toEqual(["OPEN", "CLOSED"]);
    expect(DOOR_STATES).not.toContain("CLOSE");
  });

  it.each<[BrokerStatus, BrokerStatus, boolean]>([
    ["DISCONNECTED", "CONNECTING", true],
    ["DISCONNECTED", "CONNECTED", false],
    ["CONNECTING", "CONNECTED", true],
    ["CONNECTING", "DISCONNECTED", true],
    ["CONNECTED", "DISCONNECTED", true],
    ["CONNECTED", "CONNECTING", false],
  ])(
    "[FSM][Broker] transition %s -> %s is allowed=%s",
    (from, to, expected) => {
      expect(canTransitionBroker(from, to)).toBe(expected);
    },
  );

  it.each<[LightFsmState, LightFsmState, boolean]>([
    ["OFF", "PENDING_ON", true],
    ["OFF", "ON", false],
    ["OFF", "PENDING_OFF", false],
    ["PENDING_ON", "ON", true],
    ["PENDING_ON", "OFF", true],
    ["ON", "PENDING_OFF", true],
    ["ON", "OFF", false],
    ["PENDING_OFF", "OFF", true],
    ["PENDING_OFF", "ON", true],
  ])(
    "[FSM][Light] transition %s -> %s is allowed=%s",
    (from, to, expected) => {
      expect(canTransitionLight(from, to)).toBe(expected);
    },
  );

  it.each<[DoorFsmState, DoorFsmState, boolean]>([
    ["CLOSED", "PENDING_OPEN", true],
    ["CLOSED", "OPEN", false],
    ["CLOSED", "JAMMED", false],
    ["PENDING_OPEN", "OPEN", true],
    ["PENDING_OPEN", "CLOSED", true],
    ["PENDING_OPEN", "JAMMED", true],
    ["OPEN", "PENDING_CLOSE", true],
    ["OPEN", "CLOSED", false],
    ["PENDING_CLOSE", "CLOSED", true],
    ["PENDING_CLOSE", "OPEN", true],
    ["PENDING_CLOSE", "JAMMED", true],
    ["JAMMED", "CLOSED", true],
    ["JAMMED", "OPEN", true],
    ["JAMMED", "PENDING_OPEN", false],
    ["JAMMED", "PENDING_CLOSE", false],
  ])(
    "[FSM][Door] transition %s -> %s is allowed=%s",
    (from, to, expected) => {
      expect(canTransitionDoor(from, to)).toBe(expected);
    },
  );
});
