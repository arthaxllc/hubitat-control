import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import streamDeck, { type FeedbackPayload } from "@elgato/streamdeck";

import { HubitatBrightnessDial } from "../src/actions/hubitat-brightness-dial";
import type { HubitatBrightnessDialSettings } from "../src/brightness";

const originalFetch = globalThis.fetch;
const originalSettingsDesc = Object.getOwnPropertyDescriptor(streamDeck, "settings")!;
const originalUiDesc = Object.getOwnPropertyDescriptor(streamDeck, "ui")!;

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createMockDialAction(
  id: string,
  initialSettings: HubitatBrightnessDialSettings = {},
) {
  let storedSettings = { ...initialSettings };
  const feedbackCalls: FeedbackPayload[] = [];
  const setSettingsCalls: HubitatBrightnessDialSettings[] = [];
  let alertCount = 0;

  return {
    id,
    feedbackCalls,
    setSettingsCalls,
    get alertCount() {
      return alertCount;
    },
    isDial: () => true,
    isKey: () => false,
    async getSettings() {
      return storedSettings;
    },
    async setSettings(next: HubitatBrightnessDialSettings) {
      storedSettings = { ...next };
      setSettingsCalls.push(next);
    },
    async setFeedback(payload: FeedbackPayload) {
      feedbackCalls.push(payload);
    },
    async showAlert() {
      alertCount += 1;
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("HubitatBrightnessDial action", () => {
  let savedGlobals: unknown = {};
  let piMessages: unknown[] = [];
  const activeContexts: Array<{
    dial: HubitatBrightnessDial;
    action: ReturnType<typeof createMockDialAction>;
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
    for (const { dial, action } of activeContexts.splice(0)) {
      dial.onWillDisappear({ action, payload: { settings: {} } } as any);
    }
    globalThis.fetch = originalFetch;
    Object.defineProperty(streamDeck, "settings", originalSettingsDesc);
    Object.defineProperty(streamDeck, "ui", originalUiDesc);
  });

  it("hydrates global connection settings onWillAppear and syncs dimmer feedback", async () => {
    savedGlobals = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
    };

    globalThis.fetch = (async () =>
      mockJsonResponse({
        id: "7",
        label: "Studio Lamp",
        name: "Dimmer",
        attributes: [
          { name: "switch", currentValue: "on" },
          { name: "level", currentValue: 45 },
        ],
      })) as typeof fetch;

    const dial = new HubitatBrightnessDial({
      pollIntervalMs: 60_000,
      debounceMs: 25,
    });
    const mockAction = createMockDialAction("ctx-hydrate", {
      deviceId: "7",
      deviceLabel: "Studio Lamp",
    });
    activeContexts.push({ dial, action: mockAction });

    await dial.onWillAppear({
      action: mockAction,
      payload: { settings: { deviceId: "7", deviceLabel: "Studio Lamp" } },
    } as any);

    assert.equal(mockAction.setSettingsCalls.length, 1);
    assert.equal(mockAction.setSettingsCalls[0].hubIp, "192.0.2.10");

    // Simulate Stream Deck delivering onDidReceiveSettings after setSettings.
    await dial.onDidReceiveSettings({
      action: mockAction,
      payload: { settings: mockAction.setSettingsCalls[0] },
    } as any);

    assert.equal(mockAction.feedbackCalls.length, 1);
    assert.deepEqual(mockAction.feedbackCalls[0], {
      title: "Studio Lamp",
      value: "45%",
      indicator: { value: 45, range: { min: 0, max: 100 } },
    });
  });

  it("optimistically updates touchscreen and coalesces rapid dial rotations into one setLevel call", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/devices/7?")) {
        return mockJsonResponse({
          id: "7",
          label: "Studio Lamp",
          name: "Dimmer",
          attributes: [
            { name: "switch", currentValue: "on" },
            { name: "level", currentValue: 40 },
          ],
        });
      }
      return mockJsonResponse({});
    }) as typeof fetch;

    const settings: HubitatBrightnessDialSettings = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
      deviceId: "7",
      deviceLabel: "Studio Lamp",
      stepSize: "5",
      transitionSeconds: "1",
    };

    const dial = new HubitatBrightnessDial({
      pollIntervalMs: 60_000,
      debounceMs: 30,
    });
    const mockAction = createMockDialAction("ctx-rotate", settings);
    activeContexts.push({ dial, action: mockAction });

    await dial.onWillAppear({
      action: mockAction,
      payload: { settings },
    } as any);

    // Simulate 3 rapid clockwise rotation ticks (+1, +2, +1 = +4 ticks = +20%)
    await dial.onDialRotate({
      action: mockAction,
      payload: { settings, ticks: 1, pressed: false },
    } as any);
    await dial.onDialRotate({
      action: mockAction,
      payload: { settings, ticks: 2, pressed: false },
    } as any);
    await dial.onDialRotate({
      action: mockAction,
      payload: { settings, ticks: 1, pressed: false },
    } as any);

    // Feedback updated immediately on each tick: 40% (appear), 45%, 55%, 60%
    assert.deepEqual(
      mockAction.feedbackCalls.map((f) => f.value),
      ["40%", "45%", "55%", "60%"],
    );

    // No setLevel call yet before debounce expires
    assert.equal(
      requestedUrls.filter((u) => u.includes("/setLevel/")).length,
      0,
    );

    await delay(60);

    // Exactly ONE coalesced setLevel(60, 1) call sent to Hubitat
    const setLevelUrls = requestedUrls.filter((u) => u.includes("/setLevel/"));
    assert.equal(setLevelUrls.length, 1);
    assert.equal(
      setLevelUrls[0],
      "http://192.0.2.10/apps/api/99/devices/7/setLevel/60/1?access_token=test-token",
    );
  });

  it("handles dial press toggle (cancelling pending rotation) and touchscreen short/long tap", async () => {
    const requestedUrls: string[] = [];
    let deviceSwitch = "on";
    let deviceLevel = 50;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);

      if (url.includes("/devices/7/off?")) {
        deviceSwitch = "off";
        return mockJsonResponse({});
      }
      if (url.includes("/devices/7/on?")) {
        deviceSwitch = "on";
        return mockJsonResponse({});
      }
      if (url.includes("/devices/7?")) {
        return mockJsonResponse({
          id: "7",
          label: "Studio Lamp",
          name: "Dimmer",
          attributes: [
            { name: "switch", currentValue: deviceSwitch },
            { name: "level", currentValue: deviceLevel },
          ],
        });
      }
      return mockJsonResponse({});
    }) as typeof fetch;

    const settings: HubitatBrightnessDialSettings = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
      deviceId: "7",
      deviceLabel: "Studio Lamp",
      pressAction: "toggle",
    };

    const dial = new HubitatBrightnessDial({
      pollIntervalMs: 60_000,
      debounceMs: 80,
    });
    const mockAction = createMockDialAction("ctx-press", settings);
    activeContexts.push({ dial, action: mockAction });

    await dial.onWillAppear({
      action: mockAction,
      payload: { settings },
    } as any);

    // Start rotating, then immediately press the dial before debounce fires.
    await dial.onDialRotate({
      action: mockAction,
      payload: { settings, ticks: 2, pressed: false },
    } as any);
    await dial.onDialDown({
      action: mockAction,
      payload: { settings },
    } as any);

    await delay(110);

    // Pending setLevel must have been cancelled; off command must have fired.
    assert.equal(
      requestedUrls.filter((u) => u.includes("/setLevel/")).length,
      0,
    );
    assert.equal(
      requestedUrls.filter((u) => u.includes("/devices/7/off?")).length,
      1,
    );
    assert.equal(mockAction.feedbackCalls.at(-1)?.value, "Off");

    // Short touchscreen tap toggles back ON and restores 50%.
    await dial.onTouchTap({
      action: mockAction,
      payload: { settings, hold: false, tapPos: [100, 50] },
    } as any);
    assert.equal(
      requestedUrls.filter((u) => u.includes("/devices/7/on?")).length,
      1,
    );
    assert.equal(mockAction.feedbackCalls.at(-1)?.value, "50%");

    // Simulate external brightness change on Hubitat, then long-touch to refresh.
    deviceLevel = 85;
    await dial.onTouchTap({
      action: mockAction,
      payload: { settings, hold: true, tapPos: [100, 50] },
    } as any);
    assert.equal(mockAction.feedbackCalls.at(-1)?.value, "85%");
  });

  it("supports preset pressAction and none pressAction", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return mockJsonResponse({
        id: "7",
        label: "Studio Lamp",
        name: "Dimmer",
        attributes: [
          { name: "switch", currentValue: "on" },
          { name: "level", currentValue: 20 },
        ],
      });
    }) as typeof fetch;

    const dial = new HubitatBrightnessDial({
      pollIntervalMs: 60_000,
      debounceMs: 25,
    });
    const presetSettings: HubitatBrightnessDialSettings = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
      deviceId: "7",
      deviceLabel: "Studio Lamp",
      pressAction: "preset",
      presetLevel: "75",
    };
    const mockAction = createMockDialAction("ctx-preset", presetSettings);
    activeContexts.push({ dial, action: mockAction });

    await dial.onDialDown({
      action: mockAction,
      payload: { settings: presetSettings },
    } as any);

    assert.equal(
      requestedUrls[0],
      "http://192.0.2.10/apps/api/99/devices/7/setLevel/75?access_token=test-token",
    );
    assert.equal(mockAction.feedbackCalls.at(-1)?.value, "75%");

    // pressAction "none" should send no command.
    const countBefore = requestedUrls.length;
    await dial.onDialDown({
      action: mockAction,
      payload: { settings: { ...presetSettings, pressAction: "none" } },
    } as any);
    assert.equal(requestedUrls.length, countBefore);
  });

  it("serves hubitatDevices datasource to the Property Inspector", async () => {
    globalThis.fetch = (async () =>
      mockJsonResponse([
        { id: "20", label: "Desk Dimmer", name: "Dimmer" },
        { id: "10", label: "Bedroom Lamp", name: "Dimmer" },
      ])) as typeof fetch;

    const dial = new HubitatBrightnessDial({ pollIntervalMs: 60_000 });
    const mockAction = createMockDialAction("ctx-pi", {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
    });

    await dial.onSendToPlugin({
      action: mockAction,
      payload: { event: "hubitatDevices" },
    } as any);

    assert.deepEqual(piMessages, [
      {
        event: "hubitatDevices",
        items: [
          { label: "Bedroom Lamp", value: "10" },
          { label: "Desk Dimmer", value: "20" },
        ],
      },
    ]);
  });

  it("keeps light off on CCW rotation while off and ramps up from 0 on CW rotation", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/devices/7?")) {
        return mockJsonResponse({
          id: "7",
          label: "Studio Lamp",
          name: "Dimmer",
          attributes: [
            { name: "switch", currentValue: "off" },
            { name: "level", currentValue: 70 },
          ],
        });
      }
      return mockJsonResponse({});
    }) as typeof fetch;

    const settings: HubitatBrightnessDialSettings = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
      deviceId: "7",
      deviceLabel: "Studio Lamp",
      stepSize: "10",
    };

    const dial = new HubitatBrightnessDial({
      pollIntervalMs: 60_000,
      debounceMs: 25,
    });
    const mockAction = createMockDialAction("ctx-off-rotate", settings);
    activeContexts.push({ dial, action: mockAction });

    await dial.onWillAppear({
      action: mockAction,
      payload: { settings },
    } as any);
    assert.equal(mockAction.feedbackCalls.at(-1)?.value, "Off");

    // CCW while off should be ignored.
    await dial.onDialRotate({
      action: mockAction,
      payload: { settings, ticks: -1, pressed: false },
    } as any);
    await delay(50);
    assert.equal(
      requestedUrls.filter((u) => u.includes("/setLevel/")).length,
      0,
    );

    // CW while off ramps up from 0 -> 10%.
    await dial.onDialRotate({
      action: mockAction,
      payload: { settings, ticks: 1, pressed: false },
    } as any);
    assert.equal(mockAction.feedbackCalls.at(-1)?.value, "10%");

    await delay(50);
    const setLevelUrls = requestedUrls.filter((u) => u.includes("/setLevel/"));
    assert.equal(setLevelUrls.length, 1);
    assert.equal(
      setLevelUrls[0],
      "http://192.0.2.10/apps/api/99/devices/7/setLevel/10?access_token=test-token",
    );
  });

  it("shows Err feedback and alert when setLevel fails", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/setLevel/")) {
        return new Response("Server Error", { status: 500, statusText: "Internal Server Error" });
      }
      return mockJsonResponse({
        id: "7",
        label: "Studio Lamp",
        name: "Dimmer",
        attributes: [
          { name: "switch", currentValue: "on" },
          { name: "level", currentValue: 50 },
        ],
      });
    }) as typeof fetch;

    const settings: HubitatBrightnessDialSettings = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
      deviceId: "7",
      deviceLabel: "Studio Lamp",
    };

    const dial = new HubitatBrightnessDial({
      pollIntervalMs: 60_000,
      debounceMs: 20,
    });
    const mockAction = createMockDialAction("ctx-error", settings);
    activeContexts.push({ dial, action: mockAction });

    await dial.onWillAppear({
      action: mockAction,
      payload: { settings },
    } as any);

    await dial.onDialRotate({
      action: mockAction,
      payload: { settings, ticks: 1, pressed: false },
    } as any);

    await delay(50);
    assert.equal(mockAction.feedbackCalls.at(-1)?.value, "Err");
    assert.equal(mockAction.alertCount, 1);
  });

  it("cancels pending debounce timer on onWillDisappear", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return mockJsonResponse({
        id: "7",
        label: "Studio Lamp",
        name: "Dimmer",
        attributes: [
          { name: "switch", currentValue: "on" },
          { name: "level", currentValue: 30 },
        ],
      });
    }) as typeof fetch;

    const settings: HubitatBrightnessDialSettings = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
      deviceId: "7",
      deviceLabel: "Studio Lamp",
    };

    const dial = new HubitatBrightnessDial({
      pollIntervalMs: 60_000,
      debounceMs: 40,
    });
    const mockAction = createMockDialAction("ctx-disappear", settings);

    await dial.onWillAppear({
      action: mockAction,
      payload: { settings },
    } as any);

    await dial.onDialRotate({
      action: mockAction,
      payload: { settings, ticks: 2, pressed: false },
    } as any);

    dial.onWillDisappear({
      action: mockAction,
      payload: { settings },
    } as any);

    await delay(70);
    assert.equal(
      requestedUrls.filter((u) => u.includes("/setLevel/")).length,
      0,
    );
  });
});
