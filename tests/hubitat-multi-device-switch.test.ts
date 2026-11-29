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

  it("turns all selected devices on in Turn All On mode without changing title", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return mockJsonResponse({});
    }) as typeof fetch;

    const settings: HubitatMultiDeviceSwitchSettings = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
      deviceIds: ["10", "20", "30"],
      mode: "on",
    };

    const handler = new HubitatMultiDeviceSwitch();
    const mockAction = createMockKeyAction("multi-ctx-on", settings);
    activeContexts.push({ actionHandler: handler, action: mockAction });

    await handler.onKeyDown({
      action: mockAction,
      payload: { settings },
    } as any);

    assert.deepEqual(requestedUrls, [
      "http://192.0.2.10/apps/api/99/devices/10/on?access_token=test-token",
      "http://192.0.2.10/apps/api/99/devices/20/on?access_token=test-token",
      "http://192.0.2.10/apps/api/99/devices/30/on?access_token=test-token",
    ]);
    assert.equal(mockAction.alertCount, 0);
    assert.deepEqual(mockAction.titleCalls, []);
  });

  it("turns all selected devices off in Turn All Off mode without changing title", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return mockJsonResponse({});
    }) as typeof fetch;

    const settings: HubitatMultiDeviceSwitchSettings = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
      deviceIds: ["10", "20"],
      mode: "off",
    };

    const handler = new HubitatMultiDeviceSwitch();
    const mockAction = createMockKeyAction("multi-ctx-off", settings);
    activeContexts.push({ actionHandler: handler, action: mockAction });

    await handler.onKeyDown({
      action: mockAction,
      payload: { settings },
    } as any);

    assert.deepEqual(requestedUrls, [
      "http://192.0.2.10/apps/api/99/devices/10/off?access_token=test-token",
      "http://192.0.2.10/apps/api/99/devices/20/off?access_token=test-token",
    ]);
    assert.equal(mockAction.alertCount, 0);
    assert.deepEqual(mockAction.titleCalls, []);
  });

  it("executes Smart Toggle mixed-state semantics (any-on -> all-off, then all-off -> all-on)", async () => {
    const switchStates: Record<string, "on" | "off"> = {
      "10": "off",
      "20": "on",
      "30": "off",
    };
    const commandUrls: string[] = [];

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      const attrMatch = url.match(/\/devices\/([^/]+)\/attribute\/switch\?/);
      if (attrMatch) {
        const id = attrMatch[1];
        return mockJsonResponse({ id, attribute: "switch", value: switchStates[id] });
      }
      const cmdMatch = url.match(/\/devices\/([^/]+)\/(on|off)\?/);
      if (cmdMatch) {
        commandUrls.push(url);
        switchStates[cmdMatch[1]] = cmdMatch[2] as "on" | "off";
        return mockJsonResponse({});
      }
      return mockJsonResponse({});
    }) as typeof fetch;

    const settings: HubitatMultiDeviceSwitchSettings = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
      deviceIds: ["10", "20", "30"],
      mode: "smart-toggle",
    };

    const handler = new HubitatMultiDeviceSwitch();
    const mockAction = createMockKeyAction("multi-ctx-smart", settings);
    activeContexts.push({ actionHandler: handler, action: mockAction });

    // Press 1: mixed (device 20 is on) -> turns all off
    await handler.onKeyDown({
      action: mockAction,
      payload: { settings },
    } as any);

    assert.deepEqual(commandUrls, [
      "http://192.0.2.10/apps/api/99/devices/10/off?access_token=test-token",
      "http://192.0.2.10/apps/api/99/devices/20/off?access_token=test-token",
      "http://192.0.2.10/apps/api/99/devices/30/off?access_token=test-token",
    ]);
    assert.deepEqual(switchStates, { "10": "off", "20": "off", "30": "off" });
    assert.equal(mockAction.alertCount, 0);
    assert.deepEqual(mockAction.titleCalls, []);

    // Press 2: all off -> turns all on
    commandUrls.length = 0;
    await handler.onKeyDown({
      action: mockAction,
      payload: { settings },
    } as any);

    assert.deepEqual(commandUrls, [
      "http://192.0.2.10/apps/api/99/devices/10/on?access_token=test-token",
      "http://192.0.2.10/apps/api/99/devices/20/on?access_token=test-token",
      "http://192.0.2.10/apps/api/99/devices/30/on?access_token=test-token",
    ]);
    assert.deepEqual(switchStates, { "10": "on", "20": "on", "30": "on" });
    assert.equal(mockAction.alertCount, 0);
    assert.deepEqual(mockAction.titleCalls, []);
  });

  it("triggers showAlert on partial fan-out failure without changing or replacing Stream Deck title", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/devices/20/on?")) {
        return new Response("Device Offline", {
          status: 500,
          statusText: "Internal Server Error",
        });
      }
      return mockJsonResponse({});
    }) as typeof fetch;

    const settings: HubitatMultiDeviceSwitchSettings = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
      deviceIds: ["10", "20", "30"],
      mode: "on",
    };

    const handler = new HubitatMultiDeviceSwitch();
    const mockAction = createMockKeyAction("multi-ctx-partial", settings);
    activeContexts.push({ actionHandler: handler, action: mockAction });

    await handler.onKeyDown({
      action: mockAction,
      payload: { settings },
    } as any);

    // Healthy devices 10 and 30 still received commands despite device 20 failing.
    assert.deepEqual(requestedUrls, [
      "http://192.0.2.10/apps/api/99/devices/10/on?access_token=test-token",
      "http://192.0.2.10/apps/api/99/devices/20/on?access_token=test-token",
      "http://192.0.2.10/apps/api/99/devices/30/on?access_token=test-token",
    ]);
    assert.equal(mockAction.alertCount, 1);
    assert.deepEqual(mockAction.titleCalls, []);
  });

  it("preserves customLabel and triggers showAlert on partial Smart Toggle failure", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/attribute/switch?")) {
        const id = url.match(/\/devices\/([^/]+)\//)?.[1];
        return mockJsonResponse({
          id,
          attribute: "switch",
          value: id === "10" ? "on" : "off",
        });
      }
      if (url.includes("/devices/20/off?")) {
        return new Response("Error", { status: 502, statusText: "Bad Gateway" });
      }
      return mockJsonResponse({});
    }) as typeof fetch;

    const settings: HubitatMultiDeviceSwitchSettings = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
      deviceIds: ["10", "20"],
      mode: "smart-toggle",
      customLabel: "Main Lights",
    };

    const handler = new HubitatMultiDeviceSwitch();
    const mockAction = createMockKeyAction("multi-ctx-partial-custom", settings);
    activeContexts.push({ actionHandler: handler, action: mockAction });

    await handler.onWillAppear({
      action: mockAction,
      payload: { settings },
    } as any);
    assert.deepEqual(mockAction.titleCalls, ["Main Lights"]);

    await handler.onKeyDown({
      action: mockAction,
      payload: { settings },
    } as any);

    assert.equal(mockAction.alertCount, 1);
    // Title was only set once on appear and never overwritten on error.
    assert.deepEqual(mockAction.titleCalls, ["Main Lights"]);
  });

  it("triggers showAlert without changing title when unconfigured or no devices are selected", async () => {
    const handler = new HubitatMultiDeviceSwitch();
    const mockAction = createMockKeyAction("multi-ctx-empty", {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
      deviceIds: [],
      mode: "on",
    });
    activeContexts.push({ actionHandler: handler, action: mockAction });

    await handler.onKeyDown({
      action: mockAction,
      payload: {
        settings: {
          hubIp: "192.0.2.10",
          appId: "99",
          accessToken: "test-token",
          deviceIds: [],
          mode: "on",
        },
      },
    } as any);

    assert.equal(mockAction.alertCount, 1);
    assert.deepEqual(mockAction.titleCalls, []);
  });

  it("serves hubitatDevices datasource to the Property Inspector with global settings fallback", async () => {
    savedGlobals = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
    };

    globalThis.fetch = (async () =>
      mockJsonResponse([
        { id: "20", label: "Kitchen Lights", name: "Switch" },
        { id: "10", label: "Family Room Light", name: "Switch" },
      ])) as typeof fetch;

    const handler = new HubitatMultiDeviceSwitch();
    const mockAction = createMockKeyAction("multi-ctx-pi", {});

    await handler.onSendToPlugin({
      action: mockAction,
      payload: { event: "hubitatDevices" },
    } as any);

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
});
