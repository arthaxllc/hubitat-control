import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_MULTI_DEVICE_SWITCH_MODE,
  executeMultiDeviceSwitch,
  isSwitchCapableDevice,
  normalizeCustomLabel,
  normalizeDeviceIds,
  normalizeMultiDeviceSwitchConfig,
  normalizeMultiDeviceSwitchMode,
  resolveSmartToggleCommand,
  SwitchDeviceMemory,
  type MultiDeviceSwitchClient,
  type SwitchCommand,
  type SwitchState,
} from "../src/multi-device-switch";
import type { HubitatDevice } from "../src/hubitat-client";

function switchDevice(id: string, state?: SwitchState): HubitatDevice {
  return {
    id,
    label: `Switch ${id}`,
    name: "Generic Switch",
    capabilities: ["Switch", { attributes: [{ name: "switch" }] }, "Refresh"],
    commands: ["on", "off", "refresh"],
    attributes: state ? [{ name: "switch", currentValue: state }] : [],
  };
}

function sensorDevice(id: string): HubitatDevice {
  return {
    id,
    label: `Sensor ${id}`,
    name: "Contact Sensor",
    capabilities: ["ContactSensor", "Battery"],
    commands: ["refresh"],
    attributes: [{ name: "contact", currentValue: "closed" }],
  };
}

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

describe("isSwitchCapableDevice", () => {
  it("accepts devices with the Switch capability or both on/off commands", () => {
    assert.equal(isSwitchCapableDevice(switchDevice("1")), true);
    assert.equal(
      isSwitchCapableDevice({ id: "2", label: "", name: "", capabilities: [" switch "] }),
      true,
    );
    assert.equal(
      isSwitchCapableDevice({
        id: "3",
        label: "",
        name: "",
        commands: [{ command: "on" }, { command: "off" }],
      }),
      true,
    );
  });

  it("rejects sensors, on-only devices, capability objects, and missing details", () => {
    assert.equal(isSwitchCapableDevice(sensorDevice("4")), false);
    assert.equal(
      isSwitchCapableDevice({ id: "5", label: "", name: "", commands: ["on"] }),
      false,
    );
    assert.equal(
      isSwitchCapableDevice({
        id: "6",
        label: "",
        name: "",
        capabilities: [{ attributes: [{ name: "switch" }] }],
      }),
      false,
    );
    assert.equal(isSwitchCapableDevice({ id: "7", label: "", name: "" }), false);
    assert.equal(isSwitchCapableDevice(undefined), false);
  });
});

describe("executeMultiDeviceSwitch fan-out", () => {
  function createClient(
    devices: Record<string, HubitatDevice | Error>,
    options: { failSendFor?: string[]; applyCommands?: boolean } = {},
  ) {
    const reads: string[] = [];
    const commands: Array<{ deviceId: string; command: SwitchCommand }> = [];
    const client: MultiDeviceSwitchClient = {
      async getDevice(deviceId) {
        reads.push(deviceId);
        const entry = devices[deviceId];
        if (entry instanceof Error) throw entry;
        if (!entry) throw new Error("404 Not Found");
        return entry;
      },
      async sendCommand(deviceId, command) {
        commands.push({ deviceId, command });
        if (options.failSendFor?.includes(deviceId)) {
          throw new Error("500 Internal Server Error");
        }
        const entry = devices[deviceId];
        if (options.applyCommands && entry && !(entry instanceof Error)) {
          devices[deviceId] = switchDevice(deviceId, command);
        }
      },
    };
    return { client, reads, commands };
  }

  it("executes Turn All On across verified switch devices", async () => {
    const { client, reads, commands } = createClient({
      "10": switchDevice("10", "on"),
      "20": switchDevice("20", "off"),
      "30": switchDevice("30"),
    });

    const result = await executeMultiDeviceSwitch(client, {
      deviceIds: ["10", "20", "30"],
      mode: "on",
    });

    assert.deepEqual(reads, ["10", "20", "30"]);
    assert.equal(result.command, "on");
    assert.deepEqual(result.succeededDeviceIds, ["10", "20", "30"]);
    assert.deepEqual(result.failedDeviceIds, []);
    assert.deepEqual(result.unsupportedDeviceIds, []);
    assert.equal(result.hasFailures, false);
    assert.deepEqual(commands, [
      { deviceId: "10", command: "on" },
      { deviceId: "20", command: "on" },
      { deviceId: "30", command: "on" },
    ]);
  });

  it("executes Turn All Off regardless of current states", async () => {
    const { client, commands } = createClient({
      "10": switchDevice("10", "off"),
      "20": switchDevice("20", "off"),
    });

    const result = await executeMultiDeviceSwitch(client, {
      deviceIds: ["10", "20"],
      mode: "off",
    });

    assert.equal(result.command, "off");
    assert.equal(result.hasFailures, false);
    assert.deepEqual(commands, [
      { deviceId: "10", command: "off" },
      { deviceId: "20", command: "off" },
    ]);
  });

  it("executes Smart Toggle for mixed states (any-on -> all-off) and all-off -> all-on", async () => {
    const { client, commands } = createClient(
      {
        "10": switchDevice("10", "off"),
        "20": switchDevice("20", "on"),
        "30": switchDevice("30", "off"),
      },
      { applyCommands: true },
    );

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
    const { client, commands } = createClient(
      {
        "10": switchDevice("10"),
        "20": switchDevice("20"),
        "30": switchDevice("30"),
      },
      { failSendFor: ["20"] },
    );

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

  it("rejects unsupported device types before dispatch and excludes their state from Smart Toggle", async () => {
    const { client, commands } = createClient({
      "10": switchDevice("10", "off"),
      "20": sensorDevice("20"),
      "30": switchDevice("30", "off"),
    });

    const result = await executeMultiDeviceSwitch(client, {
      deviceIds: ["10", "20", "30"],
      mode: "smart-toggle",
    });

    assert.equal(result.command, "on");
    assert.equal(result.hasFailures, true);
    assert.deepEqual(result.succeededDeviceIds, ["10", "30"]);
    assert.deepEqual(result.failedDeviceIds, ["20"]);
    assert.deepEqual(result.unsupportedDeviceIds, ["20"]);
    assert.equal(result.failures[0].phase, "unsupported");
    assert.deepEqual(commands, [
      { deviceId: "10", command: "on" },
      { deviceId: "30", command: "on" },
    ]);
  });

  it("sends nothing when every selected device is unsupported", async () => {
    const { client, commands } = createClient({
      "20": sensorDevice("20"),
      "21": sensorDevice("21"),
    });

    const result = await executeMultiDeviceSwitch(client, {
      deviceIds: ["20", "21"],
      mode: "on",
    });

    assert.equal(result.command, undefined);
    assert.equal(result.hasFailures, true);
    assert.deepEqual(result.unsupportedDeviceIds, ["20", "21"]);
    assert.deepEqual(commands, []);
  });

  it("skips offline devices it cannot verify and still fans out to verified devices", async () => {
    const { client, commands } = createClient({
      "10": switchDevice("10", "on"),
      "20": new Error("Hubitat request timed out after 4000ms"),
      "30": switchDevice("30", "off"),
    });

    const result = await executeMultiDeviceSwitch(client, {
      deviceIds: ["10", "20", "30"],
      mode: "smart-toggle",
    });

    assert.equal(result.command, "off");
    assert.equal(result.hasFailures, true);
    assert.deepEqual(result.succeededDeviceIds, ["10", "30"]);
    assert.deepEqual(result.failedDeviceIds, ["20"]);
    assert.deepEqual(result.unsupportedDeviceIds, []);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].phase, "read-state");
    assert.deepEqual(commands, [
      { deviceId: "10", command: "off" },
      { deviceId: "30", command: "off" },
    ]);
  });

  it("aborts without sending commands when the hub is unreachable", async () => {
    for (const mode of ["on", "off", "smart-toggle"] as const) {
      const { client, commands } = createClient({
        "10": new Error("Hub unreachable"),
        "20": new Error("Hub unreachable"),
      });

      const result = await executeMultiDeviceSwitch(client, {
        deviceIds: ["10", "20"],
        mode,
      });

      assert.equal(result.command, undefined, mode);
      assert.equal(result.hasFailures, true, mode);
      assert.deepEqual(result.failedDeviceIds, ["10", "20"], mode);
      assert.deepEqual(commands, [], mode);
    }
  });

  it("Turn All On/Off sends to verified devices without waiting on other devices' detail reads", async () => {
    const memory = new SwitchDeviceMemory();
    memory.rememberDevices([switchDevice("10"), sensorDevice("30")]);

    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => (releaseRead = resolve));
    const reads: string[] = [];
    const commands: Array<{ deviceId: string; command: SwitchCommand }> = [];
    const client: MultiDeviceSwitchClient = {
      async getDevice(deviceId) {
        reads.push(deviceId);
        if (deviceId === "20") {
          await readGate;
          return switchDevice("20", "off");
        }
        if (deviceId === "30") return sensorDevice("30");
        throw new Error("Hubitat getDevice failed: 500 Internal Server Error");
      },
      async sendCommand(deviceId, command) {
        commands.push({ deviceId, command });
      },
    };

    const pending = executeMultiDeviceSwitch(
      client,
      { deviceIds: ["10", "20", "30", "40"], mode: "on" },
      { memory },
    );

    // Device 10 is already verified: commanded with no read while 20's read hangs.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(commands, [{ deviceId: "10", command: "on" }]);
    assert.deepEqual(reads, ["20", "30", "40"]);

    releaseRead();
    const result = await pending;

    assert.equal(result.command, "on");
    assert.deepEqual(result.succeededDeviceIds, ["10", "20"]);
    assert.deepEqual(result.failedDeviceIds, ["30", "40"]);
    assert.deepEqual(result.unsupportedDeviceIds, ["30"]);
    assert.deepEqual(
      result.failures.map((f) => [f.deviceId, f.phase]),
      [
        ["30", "unsupported"],
        ["40", "read-state"],
      ],
    );
    assert.deepEqual(commands.map((c) => c.deviceId), ["10", "20"]);

    // 20 is now verified too: the next Turn All Off needs no reads at all,
    // even though every detail read would fail.
    reads.length = 0;
    commands.length = 0;
    const failingReads: MultiDeviceSwitchClient = {
      async getDevice() {
        throw new Error("Hub unreachable");
      },
      sendCommand: client.sendCommand,
    };
    const off = await executeMultiDeviceSwitch(
      failingReads,
      { deviceIds: ["10", "20"], mode: "off" },
      { memory },
    );
    assert.equal(off.command, "off");
    assert.equal(off.hasFailures, false);
    assert.deepEqual(commands, [
      { deviceId: "10", command: "off" },
      { deviceId: "20", command: "off" },
    ]);
  });

  it("rapid successive Smart Toggle alternates even when the hub reports stale state", async () => {
    let now = 1_000;
    const memory = new SwitchDeviceMemory(5_000, () => now);
    // applyCommands is off: the hub keeps reporting the pre-command state.
    const { client, commands } = createClient({
      "10": switchDevice("10", "off"),
      "20": switchDevice("20", "off"),
    });
    const config = { deviceIds: ["10", "20"], mode: "smart-toggle" as const };

    const results: Array<SwitchCommand | undefined> = [];
    for (let i = 0; i < 3; i += 1) {
      results.push((await executeMultiDeviceSwitch(client, config, { memory })).command);
      now += 200;
    }
    assert.deepEqual(results, ["on", "off", "on"]);
    assert.equal(commands.length, 6);

    // Once the commanded state expires, the reported state is trusted again.
    now += 5_000;
    const later = await executeMultiDeviceSwitch(client, config, { memory });
    assert.equal(later.command, "on");
  });

  it("confirms commanded state when the hub reports it and forgets it on send failure", () => {
    const memory = new SwitchDeviceMemory(5_000, () => 0);
    memory.rememberCommandedState("10", "on");
    assert.equal(memory.reconcileState("10", "off"), "on");
    assert.equal(memory.reconcileState("10", "on"), "on");
    // Confirmed: later reports are trusted as-is.
    assert.equal(memory.reconcileState("10", "off"), "off");

    memory.rememberCommandedState("20", "off");
    memory.forgetCommandedState("20");
    assert.equal(memory.reconcileState("20", "on"), "on");
  });
});
