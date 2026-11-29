import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import streamDeck from "@elgato/streamdeck";

import { HubitatMultiDeviceSwitch } from "../src/actions/hubitat-multi-device-switch";
import type { HubitatMultiDeviceSwitchSettings } from "../src/multi-device-switch";

const originalFetch = globalThis.fetch;
const originalSettingsDesc = Object.getOwnPropertyDescriptor(streamDeck, "settings")!;
const originalUiDesc = Object.getOwnPropertyDescriptor(streamDeck, "ui")!;

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type MockHubDevice = {
  kind: "switch" | "sensor";
  state?: "on" | "off";
  offline?: boolean;
  failCommand?: boolean;
};

/**
 * In-memory Maker API stand-in. Records only command URLs; device detail
 * reads (`/devices/{id}`) are served from `devices` and never recorded.
 */
function createMockHub(devices: Record<string, MockHubDevice>) {
  const commandUrls: string[] = [];
  const detailReads: string[] = [];
  let gate: Promise<void> | undefined;

  const toDetails = (id: string, d: MockHubDevice) =>
    d.kind === "switch"
      ? {
          id,
          label: `Switch ${id}`,
          name: "Generic Switch",
          capabilities: ["Switch", { attributes: [{ name: "switch" }] }],
          commands: ["on", "off"],
          attributes: [{ name: "switch", currentValue: d.state ?? "off" }],
        }
      : {
          id,
          label: `Sensor ${id}`,
          name: "Contact Sensor",
          capabilities: ["ContactSensor"],
          commands: ["refresh"],
          attributes: [{ name: "contact", currentValue: "closed" }],
        };

  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (gate) await gate;

    if (/\/devices\/all\?/.test(url)) {
      return mockJsonResponse(
        Object.entries(devices).map(([id, d]) => toDetails(id, d)),
      );
    }

    const cmdMatch = url.match(/\/devices\/([^/]+)\/(on|off)\?/);
    if (cmdMatch) {
      commandUrls.push(url);
      const device = devices[cmdMatch[1]];
      if (!device || device.offline || device.failCommand) {
        return new Response("Device Offline", {
          status: 500,
          statusText: "Internal Server Error",
        });
      }
      device.state = cmdMatch[2] as "on" | "off";
      return mockJsonResponse({});
    }

    const detailMatch = url.match(/\/devices\/([^/]+)\?/);
    if (detailMatch) {
      detailReads.push(detailMatch[1]);
      const device = devices[detailMatch[1]];
      if (!device) return new Response("Not Found", { status: 404, statusText: "Not Found" });
      if (device.offline) throw new TypeError("fetch failed");
      return mockJsonResponse(toDetails(detailMatch[1], device));
    }

    return mockJsonResponse({});
  }) as typeof fetch;

  return {
    devices,
    commandUrls,
    detailReads,
    fetchImpl,
    /** Hold every request until the returned release function is called. */
    hold(): () => void {
      let release!: () => void;
      gate = new Promise<void>((resolve) => {
        release = () => {
          gate = undefined;
          resolve();
        };
      });
      return release;
    },
  };
}

const cmdUrl = (id: string, command: "on" | "off") =>
  `http://192.0.2.10/apps/api/99/devices/${id}/${command}?access_token=test-token`;

function createMockKeyAction(
  id: string,
  initialSettings: HubitatMultiDeviceSwitchSettings = {},
) {
  let storedSettings = { ...initialSettings };
  const titleCalls: Array<string | undefined> = [];
  const setSettingsCalls: HubitatMultiDeviceSwitchSettings[] = [];
  let alertCount = 0;

  return {
    id,
    titleCalls,
    setSettingsCalls,
    get alertCount() {
      return alertCount;
    },
    isKey: () => true,
    isDial: () => false,
    async getSettings() {
      return storedSettings;
    },
    async setSettings(next: HubitatMultiDeviceSwitchSettings) {
      storedSettings = { ...next };
      setSettingsCalls.push(next);
    },
    async setTitle(title?: string) {
      titleCalls.push(title);
    },
    async showAlert() {
      alertCount += 1;
    },
  };
}

describe("HubitatMultiDeviceSwitch keypad action", () => {
  let savedGlobals: unknown = {};
  let piMessages: unknown[] = [];
  const activeContexts: Array<{
    actionHandler: HubitatMultiDeviceSwitch;
    action: ReturnType<typeof createMockKeyAction>;
  }> = [];

  beforeEach(() => {
    savedGlobals = {};
    piMessages = [];
    Object.defineProperty(streamDeck, "settings", {
      configurable: true,
      enumerable: true,
      value: {
        getGlobalSettings: async () => savedGlobals,
        setGlobalSettings: async (next: unknown) => {
          savedGlobals = next;
        },
      },
    });
    Object.defineProperty(streamDeck, "ui", {
      configurable: true,
      enumerable: true,
      value: {
        current: {
          sendToPropertyInspector: async (payload: unknown) => {
            piMessages.push(payload);
          },
        },
      },
    });
  });

  afterEach(() => {
    for (const { actionHandler, action } of activeContexts.splice(0)) {
      actionHandler.onWillDisappear({ action, payload: { settings: {} } } as any);
    }
    globalThis.fetch = originalFetch;
    Object.defineProperty(streamDeck, "settings", originalSettingsDesc);
    Object.defineProperty(streamDeck, "ui", originalUiDesc);
  });

  it("hydrates global connection settings onWillAppear and preserves user's Stream Deck title when customLabel is unset", async () => {
    savedGlobals = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
    };

    const handler = new HubitatMultiDeviceSwitch();
    const mockAction = createMockKeyAction("multi-ctx-1", {
      deviceIds: ["10", "20"],
      mode: "on",
    });
    activeContexts.push({ actionHandler: handler, action: mockAction });

    await handler.onWillAppear({
      action: mockAction,
      payload: { settings: { deviceIds: ["10", "20"], mode: "on" } },
    } as any);

    assert.equal(mockAction.setSettingsCalls.length, 1);
    assert.equal(mockAction.setSettingsCalls[0].hubIp, "192.0.2.10");

    await handler.onDidReceiveSettings({
      action: mockAction,
      payload: { settings: mockAction.setSettingsCalls[0] },
    } as any);

    // Must never overwrite the native Stream Deck title when customLabel is unset.
    assert.deepEqual(mockAction.titleCalls, []);
  });

  it("applies customLabel when explicitly set and resets title only if customLabel is later cleared", async () => {
    const handler = new HubitatMultiDeviceSwitch();
    const baseSettings: HubitatMultiDeviceSwitchSettings = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
      deviceIds: ["10", "20"],
      mode: "smart-toggle",
      customLabel: "Downstairs",
    };
    const mockAction = createMockKeyAction("multi-ctx-title", baseSettings);
    activeContexts.push({ actionHandler: handler, action: mockAction });

    await handler.onWillAppear({
      action: mockAction,
      payload: { settings: baseSettings },
    } as any);
    assert.deepEqual(mockAction.titleCalls, ["Downstairs"]);

    // Updating to the same trimmed label does not emit redundant setTitle calls.
    await handler.onDidReceiveSettings({
      action: mockAction,
      payload: { settings: { ...baseSettings, customLabel: "  Downstairs  " } },
    } as any);
    assert.deepEqual(mockAction.titleCalls, ["Downstairs"]);

    // Updating to a new custom label updates the title.
    await handler.onDidReceiveSettings({
      action: mockAction,
      payload: { settings: { ...baseSettings, customLabel: "First Floor" } },
    } as any);
    assert.deepEqual(mockAction.titleCalls, ["Downstairs", "First Floor"]);

    // Clearing customLabel releases the override once so Stream Deck restores user's title.
    await handler.onDidReceiveSettings({
      action: mockAction,
      payload: { settings: { ...baseSettings, customLabel: "   " } },
    } as any);
    assert.deepEqual(mockAction.titleCalls, ["Downstairs", "First Floor", undefined]);

    // Subsequent settings updates with blank customLabel do not call setTitle again.
    await handler.onDidReceiveSettings({
      action: mockAction,
      payload: { settings: { ...baseSettings, mode: "off", customLabel: "" } },
    } as any);
    assert.deepEqual(mockAction.titleCalls, ["Downstairs", "First Floor", undefined]);
  });

  const baseConnection = {
    hubIp: "192.0.2.10",
    appId: "99",
    accessToken: "test-token",
  };

  async function press(
    handler: HubitatMultiDeviceSwitch,
    mockAction: ReturnType<typeof createMockKeyAction>,
    settings: HubitatMultiDeviceSwitchSettings,
  ) {
    await handler.onKeyDown({ action: mockAction, payload: { settings } } as any);
  }

  function setup(id: string, settings: HubitatMultiDeviceSwitchSettings) {
    const handler = new HubitatMultiDeviceSwitch();
    const mockAction = createMockKeyAction(id, settings);
    activeContexts.push({ actionHandler: handler, action: mockAction });
    return { handler, mockAction };
  }

  it("turns all selected devices on in Turn All On mode without changing title", async () => {
    const hub = createMockHub({
      "10": { kind: "switch", state: "off" },
      "20": { kind: "switch", state: "on" },
      "30": { kind: "switch", state: "off" },
    });
    globalThis.fetch = hub.fetchImpl;

    const settings = { ...baseConnection, deviceIds: ["10", "20", "30"], mode: "on" };
    const { handler, mockAction } = setup("multi-ctx-on", settings);
    await press(handler, mockAction, settings);

    assert.deepEqual(hub.commandUrls, [cmdUrl("10", "on"), cmdUrl("20", "on"), cmdUrl("30", "on")]);
    assert.equal(mockAction.alertCount, 0);
    assert.deepEqual(mockAction.titleCalls, []);
  });

  it("turns all selected devices off in Turn All Off mode without changing title", async () => {
    const hub = createMockHub({
      "10": { kind: "switch", state: "on" },
      "20": { kind: "switch", state: "on" },
    });
    globalThis.fetch = hub.fetchImpl;

    const settings = { ...baseConnection, deviceIds: ["10", "20"], mode: "off" };
    const { handler, mockAction } = setup("multi-ctx-off", settings);
    await press(handler, mockAction, settings);

    assert.deepEqual(hub.commandUrls, [cmdUrl("10", "off"), cmdUrl("20", "off")]);
    assert.equal(mockAction.alertCount, 0);
    assert.deepEqual(mockAction.titleCalls, []);
  });

  it("executes Smart Toggle mixed-state semantics (any-on -> all-off, then all-off -> all-on)", async () => {
    const hub = createMockHub({
      "10": { kind: "switch", state: "off" },
      "20": { kind: "switch", state: "on" },
      "30": { kind: "switch", state: "off" },
    });
    globalThis.fetch = hub.fetchImpl;

    const settings = { ...baseConnection, deviceIds: ["10", "20", "30"], mode: "smart-toggle" };
    const { handler, mockAction } = setup("multi-ctx-smart", settings);

    await press(handler, mockAction, settings);
    assert.deepEqual(hub.commandUrls, [cmdUrl("10", "off"), cmdUrl("20", "off"), cmdUrl("30", "off")]);

    hub.commandUrls.length = 0;
    await press(handler, mockAction, settings);
    assert.deepEqual(hub.commandUrls, [cmdUrl("10", "on"), cmdUrl("20", "on"), cmdUrl("30", "on")]);
    assert.equal(mockAction.alertCount, 0);
    assert.deepEqual(mockAction.titleCalls, []);
  });

  it("drops rapid repeated presses while a Smart Toggle fan-out is in flight", async () => {
    const hub = createMockHub({
      "10": { kind: "switch", state: "on" },
      "20": { kind: "switch", state: "off" },
    });
    globalThis.fetch = hub.fetchImpl;

    const settings = { ...baseConnection, deviceIds: ["10", "20"], mode: "smart-toggle" };
    const { handler, mockAction } = setup("multi-ctx-rapid", settings);

    const release = hub.hold();
    const presses = [
      press(handler, mockAction, settings),
      press(handler, mockAction, settings),
      press(handler, mockAction, settings),
    ];
    release();
    await Promise.all(presses);

    // Exactly one fan-out: one detail read per device and a single all-off.
    assert.deepEqual(hub.detailReads, ["10", "20"]);
    assert.deepEqual(hub.commandUrls, [cmdUrl("10", "off"), cmdUrl("20", "off")]);
    assert.equal(mockAction.alertCount, 0);
    assert.deepEqual(mockAction.titleCalls, []);

    // Guard releases after completion: the next press toggles back on.
    hub.commandUrls.length = 0;
    await press(handler, mockAction, settings);
    assert.deepEqual(hub.commandUrls, [cmdUrl("10", "on"), cmdUrl("20", "on")]);
  });

  it("guards each key context independently", async () => {
    const hub = createMockHub({
      "10": { kind: "switch", state: "off" },
      "20": { kind: "switch", state: "off" },
    });
    globalThis.fetch = hub.fetchImpl;

    const handler = new HubitatMultiDeviceSwitch();
    const keyA = createMockKeyAction("multi-ctx-a");
    const keyB = createMockKeyAction("multi-ctx-b");
    activeContexts.push({ actionHandler: handler, action: keyA }, { actionHandler: handler, action: keyB });

    const release = hub.hold();
    const presses = [
      press(handler, keyA, { ...baseConnection, deviceIds: ["10"], mode: "on" }),
      press(handler, keyB, { ...baseConnection, deviceIds: ["20"], mode: "on" }),
    ];
    release();
    await Promise.all(presses);

    assert.deepEqual(hub.commandUrls, [cmdUrl("10", "on"), cmdUrl("20", "on")]);
  });

  it("releases the in-flight guard after an offline hub error", async () => {
    const hub = createMockHub({ "10": { kind: "switch", state: "off", offline: true } });
    globalThis.fetch = hub.fetchImpl;

    const settings = { ...baseConnection, deviceIds: ["10"], mode: "on" };
    const { handler, mockAction } = setup("multi-ctx-offline", settings);

    await press(handler, mockAction, settings);
    assert.deepEqual(hub.commandUrls, []);
    assert.equal(mockAction.alertCount, 1);
    assert.deepEqual(mockAction.titleCalls, []);

    hub.devices["10"].offline = false;
    await press(handler, mockAction, settings);
    assert.deepEqual(hub.commandUrls, [cmdUrl("10", "on")]);
    assert.equal(mockAction.alertCount, 1);
  });

  it("rejects unsupported devices before dispatch and alerts without changing title", async () => {
    const hub = createMockHub({
      "10": { kind: "switch", state: "off" },
      "20": { kind: "sensor" },
    });
    globalThis.fetch = hub.fetchImpl;

    const settings = { ...baseConnection, deviceIds: ["10", "20"], mode: "smart-toggle" };
    const { handler, mockAction } = setup("multi-ctx-unsupported", settings);
    await press(handler, mockAction, settings);

    assert.deepEqual(hub.commandUrls, [cmdUrl("10", "on")]);
    assert.equal(mockAction.alertCount, 1);
    assert.deepEqual(mockAction.titleCalls, []);
  });

  it("triggers showAlert on partial fan-out failure without changing or replacing Stream Deck title", async () => {
    const hub = createMockHub({
      "10": { kind: "switch" },
      "20": { kind: "switch", failCommand: true },
      "30": { kind: "switch" },
    });
    globalThis.fetch = hub.fetchImpl;

    const settings = { ...baseConnection, deviceIds: ["10", "20", "30"], mode: "on" };
    const { handler, mockAction } = setup("multi-ctx-partial", settings);
    await press(handler, mockAction, settings);

    // Healthy devices 10 and 30 still received commands despite device 20 failing.
    assert.deepEqual(hub.commandUrls, [cmdUrl("10", "on"), cmdUrl("20", "on"), cmdUrl("30", "on")]);
    assert.equal(mockAction.alertCount, 1);
    assert.deepEqual(mockAction.titleCalls, []);
  });

  it("preserves customLabel and triggers showAlert on partial Smart Toggle failure", async () => {
    const hub = createMockHub({
      "10": { kind: "switch", state: "on" },
      "20": { kind: "switch", state: "off", failCommand: true },
    });
    globalThis.fetch = hub.fetchImpl;

    const settings = {
      ...baseConnection,
      deviceIds: ["10", "20"],
      mode: "smart-toggle",
      customLabel: "Main Lights",
    };
    const { handler, mockAction } = setup("multi-ctx-partial-custom", settings);

    await handler.onWillAppear({ action: mockAction, payload: { settings } } as any);
    assert.deepEqual(mockAction.titleCalls, ["Main Lights"]);

    await press(handler, mockAction, settings);

    assert.equal(mockAction.alertCount, 1);
    // Title was only set once on appear and never overwritten on error.
    assert.deepEqual(mockAction.titleCalls, ["Main Lights"]);
  });

  it("triggers showAlert without changing title when unconfigured or no devices are selected", async () => {
    const settings = { ...baseConnection, deviceIds: [], mode: "on" };
    const { handler, mockAction } = setup("multi-ctx-empty", settings);
    await press(handler, mockAction, settings);

    assert.equal(mockAction.alertCount, 1);
    assert.deepEqual(mockAction.titleCalls, []);
  });

  it("serves only switch-capable devices to the Property Inspector with global settings fallback", async () => {
    savedGlobals = { ...baseConnection };

    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return mockJsonResponse([
        { id: "20", label: "Kitchen Lights", name: "Switch", capabilities: ["Switch"], commands: ["on", "off"] },
        { id: "30", label: "Back Door", name: "Contact", capabilities: ["ContactSensor"], commands: ["refresh"] },
        { id: "10", label: "Family Room Light", name: "Dimmer", capabilities: ["Light"], commands: [{ command: "on" }, { command: "off" }] },
        { id: "40", label: "Thermostat", name: "Thermostat", capabilities: ["Thermostat"], commands: ["auto", "off"] },
      ]);
    }) as typeof fetch;

    const handler = new HubitatMultiDeviceSwitch();
    const mockAction = createMockKeyAction("multi-ctx-pi", {});

    await handler.onSendToPlugin({
      action: mockAction,
      payload: { event: "hubitatDevices" },
    } as any);

    assert.deepEqual(requestedUrls, [
      "http://192.0.2.10/apps/api/99/devices/all?access_token=test-token",
    ]);
    assert.deepEqual(piMessages, [
      {
        event: "hubitatDevices",
        items: [
          { label: "Family Room Light", value: "10" },
          { label: "Kitchen Lights", value: "20" },
        ],
      },
    ]);
  });

  it("returns an empty picker when the hub is offline", async () => {
    savedGlobals = { ...baseConnection };
    globalThis.fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;

    const handler = new HubitatMultiDeviceSwitch();
    const mockAction = createMockKeyAction("multi-ctx-pi-offline", {});

    await handler.onSendToPlugin({
      action: mockAction,
      payload: { event: "hubitatDevices" },
    } as any);

    assert.deepEqual(piMessages, [{ event: "hubitatDevices", items: [] }]);
  });
});
