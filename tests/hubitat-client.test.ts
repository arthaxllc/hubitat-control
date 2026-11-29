import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  extractAttributeValue,
  HubitatClient,
  parseLevel,
  parseSwitchState,
} from "../src/hubitat-client";

const TEST_CONFIG = {
  hubIp: "192.0.2.10",
  appId: "99",
  accessToken: "test-token",
};

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Hubitat attribute parsers", () => {
  it("parses switch states safely", () => {
    assert.equal(parseSwitchState("on"), "on");
    assert.equal(parseSwitchState("OFF"), "off");
    assert.equal(parseSwitchState("unknown"), undefined);
    assert.equal(parseSwitchState(undefined), undefined);
  });

  it("parses level values including 0 and clamps to 0..100", () => {
    assert.equal(parseLevel(0), 0);
    assert.equal(parseLevel("0"), 0);
    assert.equal(parseLevel("42.6"), 43);
    assert.equal(parseLevel(150), 100);
    assert.equal(parseLevel(-5), 0);
    assert.equal(parseLevel("abc"), undefined);
    assert.equal(parseLevel(""), undefined);
  });

  it("extracts attributes from array currentValue, array value, and record maps", () => {
    assert.equal(
      extractAttributeValue(
        {
          id: "1",
          name: "Dimmer",
          label: "Lamp",
          attributes: [
            { name: "switch", currentValue: "on" },
            { name: "level", currentValue: 0 },
          ],
        },
        "level",
      ),
      "0",
    );

    assert.equal(
      extractAttributeValue(
        {
          id: "1",
          name: "Dimmer",
          label: "Lamp",
          attributes: [{ name: "level", value: "75" }],
        },
        "level",
      ),
      "75",
    );

    assert.equal(
      extractAttributeValue(
        {
          id: "1",
          name: "Dimmer",
          label: "Lamp",
          attributes: { switch: "off", level: 30 },
        },
        "switch",
      ),
      "off",
    );
  });
});

describe("HubitatClient Maker API requests", () => {
  it("lists devices sorted by label and formats URL with protocol", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return mockJsonResponse([
        { id: "2", label: "Zebra Lamp", name: "Dimmer" },
        { id: "1", label: "Alpha Lamp", name: "Dimmer" },
      ]);
    }) as typeof fetch;

    const client = new HubitatClient(TEST_CONFIG);
    const devices = await client.listDevices();

    assert.equal(
      requestedUrls[0],
      "http://192.0.2.10/apps/api/99/devices?access_token=test-token",
    );
    assert.deepEqual(
      devices.map((d) => d.id),
      ["1", "2"],
    );
  });

  it("reads dimmer switch and level in a single getDimmerState call", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return mockJsonResponse({
        id: "42",
        name: "Generic Zigbee Dimmer",
        label: "Office Lamp",
        attributes: [
          { name: "switch", currentValue: "on" },
          { name: "level", currentValue: 65 },
        ],
      });
    }) as typeof fetch;

    const client = new HubitatClient(TEST_CONFIG);
    const state = await client.getDimmerState("42");

    assert.equal(requestedUrls.length, 1);
    assert.equal(
      requestedUrls[0],
      "http://192.0.2.10/apps/api/99/devices/42?access_token=test-token",
    );
    assert.deepEqual(state, { switchState: "on", level: 65 });
  });

  it("reads level via getLevel including 0", async () => {
    globalThis.fetch = (async () =>
      mockJsonResponse({ id: "42", attribute: "level", value: 0 })) as typeof fetch;

    const client = new HubitatClient(TEST_CONFIG);
    assert.equal(await client.getLevel("42"), 0);
  });

  it("sends setLevel with clamped level and optional transition duration", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return mockJsonResponse({});
    }) as typeof fetch;

    const client = new HubitatClient(TEST_CONFIG);
    await client.setLevel("42", 120);
    await client.setLevel("42", 35, 2);

    assert.equal(
      requestedUrls[0],
      "http://192.0.2.10/apps/api/99/devices/42/setLevel/100?access_token=test-token",
    );
    assert.equal(
      requestedUrls[1],
      "http://192.0.2.10/apps/api/99/devices/42/setLevel/35/2?access_token=test-token",
    );
  });

  it("returns synthetic toggle for Switch devices in getSimpleCommands", async () => {
    globalThis.fetch = (async () =>
      mockJsonResponse({
        id: "42",
        name: "Dimmer",
        label: "Lamp",
        capabilities: ["Switch", "SwitchLevel"],
        commands: [{ command: "on" }, { command: "off" }, { command: "setLevel" }],
      })) as typeof fetch;

    const client = new HubitatClient(TEST_CONFIG);
    const cmds = await client.getSimpleCommands("42");
    assert.deepEqual(cmds, ["off", "on", "setLevel", "toggle"]);
  });

  it("reads switch state via fetchSwitchState and propagates HTTP failures", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/devices/10/attribute/switch?")) {
        return mockJsonResponse({ id: "10", attribute: "switch", value: "on" });
      }
      return new Response("Server Error", { status: 500, statusText: "Internal Server Error" });
    }) as typeof fetch;

    const client = new HubitatClient(TEST_CONFIG);
    assert.equal(await client.fetchSwitchState("10"), "on");
    await assert.rejects(() => client.fetchSwitchState("20"), /500/);
    // Existing getSwitchState keeps returning undefined on failure.
    assert.equal(await client.getSwitchState("20"), undefined);
  });
});
