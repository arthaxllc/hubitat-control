import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import streamDeck from "@elgato/streamdeck";

import {
  HubitatControl,
  type HubitatControlSettings,
} from "../src/actions/hubitat-control";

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
  initialSettings: HubitatControlSettings = {},
) {
  let storedSettings = { ...initialSettings };
  const titles: string[] = [];
  const images: string[] = [];
  const setSettingsCalls: HubitatControlSettings[] = [];

  return {
    id,
    titles,
    images,
    setSettingsCalls,
    isKey: () => true,
    isDial: () => false,
    async getSettings() {
      return storedSettings;
    },
    async setSettings(next: HubitatControlSettings) {
      storedSettings = { ...next };
      setSettingsCalls.push(next);
    },
    async setTitle(title: string) {
      titles.push(title);
    },
    async setImage(image: string) {
      images.push(image);
    },
  };
}

describe("HubitatControl keypad action (regression suite)", () => {
  let savedGlobals: unknown = {};
  let piMessages: unknown[] = [];
  const activeContexts: Array<{
    control: HubitatControl;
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
    for (const { control, action } of activeContexts.splice(0)) {
      control.onWillDisappear({ action, payload: { settings: {} } } as any);
    }
    globalThis.fetch = originalFetch;
    Object.defineProperty(streamDeck, "settings", originalSettingsDesc);
    Object.defineProperty(streamDeck, "ui", originalUiDesc);
  });

  it("preserves global settings hydration and title/image sync on onWillAppear", async () => {
    savedGlobals = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
    };

    globalThis.fetch = (async () =>
      mockJsonResponse({ id: "12", attribute: "switch", value: "on" })) as typeof fetch;

    const control = new HubitatControl();
    const mockAction = createMockKeyAction("key-ctx-1", {
      deviceId: "12",
      deviceLabel: "Porch Light",
      statusMatchValue: "on",
      statusMatchedImage: "data:image/png;base64,MATCHED",
      statusUnmatchedImage: "data:image/png;base64,UNMATCHED",
    });
    activeContexts.push({ control, action: mockAction });

    await control.onWillAppear({
      action: mockAction,
      payload: {
        settings: {
          deviceId: "12",
          deviceLabel: "Porch Light",
          statusMatchValue: "on",
          statusMatchedImage: "data:image/png;base64,MATCHED",
          statusUnmatchedImage: "data:image/png;base64,UNMATCHED",
        },
      },
    } as any);

    assert.equal(mockAction.setSettingsCalls.length, 1);
    await control.onDidReceiveSettings({
      action: mockAction,
      payload: { settings: mockAction.setSettingsCalls[0] },
    } as any);

    assert.equal(mockAction.images.at(-1), "data:image/png;base64,MATCHED");
    assert.equal(mockAction.titles.at(-1), "Porch Light");
  });

  it("preserves onKeyDown command execution with comma-separated commandArg and state icon updates", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/attribute/switch")) {
        return mockJsonResponse({ id: "12", attribute: "switch", value: "on" });
      }
      return mockJsonResponse({});
    }) as typeof fetch;

    const control = new HubitatControl();
    const settings: HubitatControlSettings = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
      deviceId: "12",
      deviceLabel: "Porch Light",
      command: "setLevel",
      commandArg: "75, 2",
      statusMatchValue: "on",
      statusMatchedImage: "data:image/png;base64,ON",
      statusUnmatchedImage: "data:image/png;base64,OFF",
    };
    const mockAction = createMockKeyAction("key-ctx-2", settings);
    activeContexts.push({ control, action: mockAction });

    await control.onKeyDown({
      action: mockAction,
      payload: { settings },
    } as any);

    assert.equal(
      requestedUrls[0],
      "http://192.0.2.10/apps/api/99/devices/12/setLevel/75/2?access_token=test-token",
    );
    assert.equal(
      requestedUrls[1],
      "http://192.0.2.10/apps/api/99/devices/12/attribute/switch?access_token=test-token",
    );
    assert.equal(mockAction.images.at(-1), "data:image/png;base64,ON");
    assert.equal(mockAction.titles.at(-1), "Porch Light");
  });

  it("preserves PI datasource responses for devices, commands, and status attributes", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/devices?")) {
        return mockJsonResponse([{ id: "12", label: "Porch Light", name: "Switch" }]);
      }
      return mockJsonResponse({
        id: "12",
        label: "Porch Light",
        name: "Switch",
        capabilities: ["Switch"],
        commands: [{ command: "on" }, { command: "off" }],
        attributes: [{ name: "switch", currentValue: "on" }, { name: "level", currentValue: 50 }],
      });
    }) as typeof fetch;

    const control = new HubitatControl();
    const settings: HubitatControlSettings = {
      hubIp: "192.0.2.10",
      appId: "99",
      accessToken: "test-token",
      deviceId: "12",
    };
    const mockAction = createMockKeyAction("key-ctx-pi", settings);

    await control.onSendToPlugin({
      action: mockAction,
      payload: { event: "hubitatDevices" },
    } as any);
    await control.onSendToPlugin({
      action: mockAction,
      payload: { event: "hubitatCommands" },
    } as any);
    await control.onSendToPlugin({
      action: mockAction,
      payload: { event: "hubitatStatusAttributes" },
    } as any);

    assert.deepEqual(piMessages, [
      { event: "hubitatDevices", items: [{ label: "Porch Light", value: "12" }] },
      {
        event: "hubitatCommands",
        items: [
          { label: "off", value: "off" },
          { label: "on", value: "on" },
          { label: "toggle", value: "toggle" },
        ],
      },
      {
        event: "hubitatStatusAttributes",
        items: [
          { label: "level", value: "level" },
          { label: "switch", value: "switch" },
        ],
      },
    ]);
  });

  it("shows 'No device' on onKeyDown when unconfigured", async () => {
    const control = new HubitatControl();
    const mockAction = createMockKeyAction("key-ctx-3", {});
    activeContexts.push({ control, action: mockAction });

    await control.onKeyDown({
      action: mockAction,
      payload: { settings: {} },
    } as any);

    assert.equal(mockAction.titles.at(-1), "No device");
  });
});
