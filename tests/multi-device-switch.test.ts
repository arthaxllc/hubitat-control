import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_MULTI_DEVICE_SWITCH_MODE,
  executeMultiDeviceSwitch,
  normalizeCustomLabel,
  normalizeDeviceIds,
  normalizeMultiDeviceSwitchConfig,
  normalizeMultiDeviceSwitchMode,
  resolveSmartToggleCommand,
  type MultiDeviceSwitchClient,
  type SwitchCommand,
  type SwitchState,
} from "../src/multi-device-switch";

describe("Multi-device switch config normalization", () => {
  it("normalizes explicit modes and falls back to smart-toggle", () => {
    assert.equal(normalizeMultiDeviceSwitchMode("on"), "on");
    assert.equal(normalizeMultiDeviceSwitchMode("Turn All On"), "on");
    assert.equal(normalizeMultiDeviceSwitchMode("off"), "off");
    assert.equal(normalizeMultiDeviceSwitchMode("Turn All Off"), "off");
    assert.equal(normalizeMultiDeviceSwitchMode("smart-toggle"), "smart-toggle");
    assert.equal(normalizeMultiDeviceSwitchMode("Smart Toggle"), "smart-toggle");
    assert.equal(normalizeMultiDeviceSwitchMode(undefined), DEFAULT_MULTI_DEVICE_SWITCH_MODE);
    assert.equal(normalizeMultiDeviceSwitchMode("unknown"), DEFAULT_MULTI_DEVICE_SWITCH_MODE);
  });

  it("normalizes and deduplicates deviceIds from arrays and comma-separated strings", () => {
    assert.deepEqual(normalizeDeviceIds([" 10 ", "20", "10", "", "30"]), ["10", "20", "30"]);
    assert.deepEqual(normalizeDeviceIds("10, 20, 10, , 30"), ["10", "20", "30"]);
    assert.deepEqual(normalizeDeviceIds(undefined), []);
    assert.deepEqual(normalizeDeviceIds([]), []);
  });

  it("treats blank or whitespace-only customLabel as undefined to preserve Stream Deck title", () => {
    assert.equal(normalizeCustomLabel(undefined), undefined);
    assert.equal(normalizeCustomLabel(""), undefined);
    assert.equal(normalizeCustomLabel("   \t  "), undefined);
    assert.equal(normalizeCustomLabel("  Downstairs Lights  "), "Downstairs Lights");
  });

  it("normalizes full settings objects", () => {
    assert.deepEqual(
      normalizeMultiDeviceSwitchConfig({
        deviceIds: ["1", "2", "1"],
        mode: "off",
        customLabel: "  All Off ",
      }),
      {
        deviceIds: ["1", "2"],
        mode: "off",
        customLabel: "All Off",
      },
    );
  });
});

describe("Smart Toggle state resolution", () => {
  it("turns all off when any selected device is on (any-on -> all-off)", () => {
    assert.equal(resolveSmartToggleCommand(["on", "off", "off"]), "off");
    assert.equal(resolveSmartToggleCommand(["off", "on"]), "off");
    assert.equal(resolveSmartToggleCommand(["on", "on", "on"]), "off");
    assert.equal(resolveSmartToggleCommand([undefined, "on"]), "off");
  });

  it("turns all on when all selected devices are off (all-off -> all-on)", () => {
    assert.equal(resolveSmartToggleCommand(["off", "off", "off"]), "on");
    assert.equal(resolveSmartToggleCommand(["off"]), "on");
    assert.equal(resolveSmartToggleCommand(["off", undefined]), "on");
  });
});

describe("executeMultiDeviceSwitch fan-out", () => {
  it("executes Turn All On without reading states", async () => {
    const reads: string[] = [];
    const commands: Array<{ deviceId: string; command: SwitchCommand }> = [];

    const client: MultiDeviceSwitchClient = {
      async fetchSwitchState(deviceId) {
        reads.push(deviceId);
        return "off";
      },
      async sendCommand(deviceId, command) {
        commands.push({ deviceId, command });
      },
    };

    const result = await executeMultiDeviceSwitch(client, {
      deviceIds: ["10", "20", "30"],
      mode: "on",
    });

    assert.deepEqual(reads, []);
    assert.equal(result.command, "on");
    assert.deepEqual(result.succeededDeviceIds, ["10", "20", "30"]);
    assert.deepEqual(result.failedDeviceIds, []);
    assert.equal(result.hasFailures, false);
    assert.deepEqual(commands, [
      { deviceId: "10", command: "on" },
      { deviceId: "20", command: "on" },
      { deviceId: "30", command: "on" },
    ]);
  });

  it("executes Turn All Off without reading states", async () => {
    const reads: string[] = [];
    const commands: Array<{ deviceId: string; command: SwitchCommand }> = [];

    const client: MultiDeviceSwitchClient = {
      async fetchSwitchState(deviceId) {
        reads.push(deviceId);
        return "on";
      },
      async sendCommand(deviceId, command) {
        commands.push({ deviceId, command });
      },
    };

    const result = await executeMultiDeviceSwitch(client, {
      deviceIds: ["10", "20"],
      mode: "off",
    });

    assert.deepEqual(reads, []);
    assert.equal(result.command, "off");
    assert.equal(result.hasFailures, false);
    assert.deepEqual(commands, [
      { deviceId: "10", command: "off" },
      { deviceId: "20", command: "off" },
    ]);
  });

  it("executes Smart Toggle for mixed states (any-on -> all-off) and all-off -> all-on", async () => {
    const stateMap: Record<string, SwitchState> = {
      "10": "off",
      "20": "on",
      "30": "off",
    };
    const commands: Array<{ deviceId: string; command: SwitchCommand }> = [];

    const client: MultiDeviceSwitchClient = {
      async fetchSwitchState(deviceId) {
        return stateMap[deviceId];
      },
      async sendCommand(deviceId, command) {
        commands.push({ deviceId, command });
        stateMap[deviceId] = command;
      },
    };

    // Mixed state (20 is on) -> turn all off
    const first = await executeMultiDeviceSwitch(client, {
      deviceIds: ["10", "20", "30"],
      mode: "smart-toggle",
    });
    assert.equal(first.command, "off");
    assert.equal(first.hasFailures, false);
    assert.deepEqual(commands, [
      { deviceId: "10", command: "off" },
      { deviceId: "20", command: "off" },
      { deviceId: "30", command: "off" },
    ]);

    // Now all are off -> turn all on
    commands.length = 0;
    const second = await executeMultiDeviceSwitch(client, {
      deviceIds: ["10", "20", "30"],
      mode: "smart-toggle",
    });
    assert.equal(second.command, "on");
    assert.equal(second.hasFailures, false);
    assert.deepEqual(commands, [
      { deviceId: "10", command: "on" },
      { deviceId: "20", command: "on" },
      { deviceId: "30", command: "on" },
    ]);
  });

  it("continues fan-out on partial command failures and reports failed device IDs", async () => {
    const commands: Array<{ deviceId: string; command: SwitchCommand }> = [];

    const client: MultiDeviceSwitchClient = {
      async fetchSwitchState() {
        return "off";
      },
      async sendCommand(deviceId, command) {
        commands.push({ deviceId, command });
        if (deviceId === "20") {
          throw new Error("500 Internal Server Error");
        }
      },
    };

    const result = await executeMultiDeviceSwitch(client, {
      deviceIds: ["10", "20", "30"],
      mode: "on",
    });

    assert.equal(result.command, "on");
    assert.equal(result.hasFailures, true);
    assert.deepEqual(result.succeededDeviceIds, ["10", "30"]);
    assert.deepEqual(result.failedDeviceIds, ["20"]);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].phase, "send-command");
    assert.deepEqual(commands.map((c) => c.deviceId), ["10", "20", "30"]);
  });

  it("still fans out known Smart Toggle command and reports failure on partial state-read error", async () => {
    const commands: Array<{ deviceId: string; command: SwitchCommand }> = [];

    const client: MultiDeviceSwitchClient = {
      async fetchSwitchState(deviceId) {
        if (deviceId === "20") {
          throw new Error("500 Read Failed");
        }
        return deviceId === "10" ? "on" : "off";
      },
      async sendCommand(deviceId, command) {
        commands.push({ deviceId, command });
      },
    };

    const result = await executeMultiDeviceSwitch(client, {
      deviceIds: ["10", "20", "30"],
      mode: "smart-toggle",
    });

    assert.equal(result.command, "off");
    assert.equal(result.hasFailures, true);
    assert.deepEqual(result.succeededDeviceIds, ["10", "20", "30"]);
    assert.deepEqual(result.failedDeviceIds, ["20"]);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].phase, "read-state");
    assert.deepEqual(commands, [
      { deviceId: "10", command: "off" },
      { deviceId: "20", command: "off" },
      { deviceId: "30", command: "off" },
    ]);
  });

  it("aborts Smart Toggle without sending commands when all state reads fail", async () => {
    const commands: Array<{ deviceId: string; command: SwitchCommand }> = [];

    const client: MultiDeviceSwitchClient = {
      async fetchSwitchState() {
        throw new Error("Hub unreachable");
      },
      async sendCommand(deviceId, command) {
        commands.push({ deviceId, command });
      },
    };

    const result = await executeMultiDeviceSwitch(client, {
      deviceIds: ["10", "20"],
      mode: "smart-toggle",
    });

    assert.equal(result.command, undefined);
    assert.equal(result.hasFailures, true);
    assert.deepEqual(result.failedDeviceIds, ["10", "20"]);
    assert.deepEqual(commands, []);
  });
});
