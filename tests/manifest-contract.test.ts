import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { HubitatBrightnessDial } from "../src/actions/hubitat-brightness-dial";
import { HubitatControl } from "../src/actions/hubitat-control";
import { HubitatMultiDeviceSwitch } from "../src/actions/hubitat-multi-device-switch";

const sdPluginDir = process.cwd();
const manifestPath = path.join(sdPluginDir, "manifest.json");

describe("Plugin manifest and Property Inspector contract", () => {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
    Actions: Array<{
      UUID: string;
      Name: string;
      Icon: string;
      PropertyInspectorPath: string;
      Controllers: string[];
      States: Array<{ Image: string }>;
      Encoder?: {
        Icon?: string;
        layout?: string;
        TriggerDescription?: Record<string, string>;
      };
    }>;
  };

  it("preserves the existing Keypad action contract without breaking changes", () => {
    const keypad = manifest.Actions.find(
      (a) => a.UUID === "com.popcornhax.hubitat-control.control",
    );
    assert.ok(keypad, "Keypad action missing from manifest");
    assert.deepEqual(keypad.Controllers, ["Keypad"]);
    assert.equal(keypad.PropertyInspectorPath, "ui/hubitat-control.html");
    assert.equal(new HubitatControl().manifestId, keypad.UUID);
    assert.ok(
      fs.existsSync(path.join(sdPluginDir, keypad.PropertyInspectorPath)),
    );
  });

  it("registers the Multi-Device Switch Keypad action with explicit modes and valid UI", () => {
    const multiSwitch = manifest.Actions.find(
      (a) => a.UUID === "com.popcornhax.hubitat-control.multi-device-switch",
    );
    assert.ok(multiSwitch, "Multi-Device Switch action missing from manifest");
    assert.deepEqual(multiSwitch.Controllers, ["Keypad"]);
    assert.equal(
      multiSwitch.PropertyInspectorPath,
      "ui/hubitat-multi-device-switch.html",
    );
    assert.equal(new HubitatMultiDeviceSwitch().manifestId, multiSwitch.UUID);

    const piPath = path.join(sdPluginDir, multiSwitch.PropertyInspectorPath);
    assert.ok(
      fs.existsSync(piPath),
      "Multi-Device Switch Property Inspector HTML missing",
    );

    const html = fs.readFileSync(piPath, "utf8");
    for (const settingKey of [
      "hubIp",
      "appId",
      "accessToken",
      "mode",
      "customLabel",
      "deviceIds",
    ]) {
      assert.ok(
        html.includes(`"${settingKey}"`),
        `Multi-Device Switch Property Inspector missing setting key: ${settingKey}`,
      );
    }

    for (const modeLabel of ["Turn All On", "Turn All Off", "Smart Toggle"]) {
      assert.ok(
        html.includes(modeLabel),
        `Multi-Device Switch Property Inspector missing mode option: ${modeLabel}`,
      );
    }

    assert.ok(
      html.includes('datasource="hubitatDevices"'),
      "Multi-Device Switch Property Inspector missing hubitatDevices datasource",
    );
  });

  it("registers the Stream Deck+ Brightness Dial Encoder action with valid layout and UI", () => {
    const dial = manifest.Actions.find(
      (a) => a.UUID === "com.popcornhax.hubitat-control.brightness-dial",
    );
    assert.ok(dial, "Brightness Dial action missing from manifest");
    assert.deepEqual(dial.Controllers, ["Encoder"]);
    assert.equal(dial.PropertyInspectorPath, "ui/hubitat-brightness-dial.html");
    assert.equal(new HubitatBrightnessDial().manifestId, dial.UUID);
    assert.equal(dial.Encoder?.layout, "$B1");
    assert.ok(dial.Encoder?.TriggerDescription?.Rotate);
    assert.ok(dial.Encoder?.TriggerDescription?.Push);
    assert.ok(dial.Encoder?.TriggerDescription?.Touch);

    const piPath = path.join(sdPluginDir, dial.PropertyInspectorPath);
    assert.ok(fs.existsSync(piPath), "Dial Property Inspector HTML missing");

    const html = fs.readFileSync(piPath, "utf8");
    for (const settingKey of [
      "hubIp",
      "appId",
      "accessToken",
      "deviceId",
      "deviceLabel",
      "stepSize",
      "minLevel",
      "maxLevel",
      "transitionSeconds",
      "pressAction",
      "presetLevel",
      "statusMatchedImage",
      "statusUnmatchedImage",
    ]) {
      assert.ok(
        html.includes(`"${settingKey}"`),
        `Dial Property Inspector missing setting key: ${settingKey}`,
      );
    }

    assert.ok(
      html.includes('datasource="hubitatDevices"'),
      "Dial Property Inspector missing hubitatDevices datasource",
    );
  });

  it("references existing icon assets for all actions", () => {
    for (const act of manifest.Actions) {
      assert.ok(
        fs.existsSync(path.join(sdPluginDir, `${act.Icon}.png`)) ||
          fs.existsSync(path.join(sdPluginDir, `${act.Icon}.svg`)),
        `Missing action icon: ${act.Icon}`,
      );
      for (const state of act.States) {
        assert.ok(
          fs.existsSync(path.join(sdPluginDir, `${state.Image}.png`)) ||
            fs.existsSync(path.join(sdPluginDir, `${state.Image}.svg`)),
          `Missing state image: ${state.Image}`,
        );
      }
      if (act.Encoder?.Icon) {
        assert.ok(
          fs.existsSync(path.join(sdPluginDir, `${act.Encoder.Icon}.png`)) ||
            fs.existsSync(path.join(sdPluginDir, `${act.Encoder.Icon}.svg`)),
          `Missing encoder icon: ${act.Encoder.Icon}`,
        );
      }
    }
  });
});
