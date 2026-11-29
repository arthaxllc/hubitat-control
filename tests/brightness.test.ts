import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  areFeedbackPayloadsEqual,
  buildDialFeedback,
  calculateNextBrightness,
  DEFAULT_MAX_LEVEL,
  DEFAULT_MIN_LEVEL,
  DEFAULT_PRESET_LEVEL,
  DEFAULT_PRESS_ACTION,
  DEFAULT_STEP_SIZE,
  normalizeDialConfig,
} from "../src/brightness";

describe("normalizeDialConfig", () => {
  it("uses sensible defaults when settings are empty", () => {
    const cfg = normalizeDialConfig(undefined);
    assert.deepEqual(cfg, {
      stepSize: DEFAULT_STEP_SIZE,
      minLevel: DEFAULT_MIN_LEVEL,
      maxLevel: DEFAULT_MAX_LEVEL,
      transitionSeconds: undefined,
      pressAction: DEFAULT_PRESS_ACTION,
      presetLevel: DEFAULT_PRESET_LEVEL,
    });
  });

  it("parses numeric strings from sdpi-components textfields", () => {
    const cfg = normalizeDialConfig({
      stepSize: "10",
      minLevel: "5",
      maxLevel: "95",
      transitionSeconds: "1.5",
      pressAction: "preset",
      presetLevel: "75",
    });

    assert.deepEqual(cfg, {
      stepSize: 10,
      minLevel: 5,
      maxLevel: 95,
      transitionSeconds: 1.5,
      pressAction: "preset",
      presetLevel: 75,
    });
  });

  it("clamps out-of-range values and enforces maxLevel >= minLevel", () => {
    const cfg = normalizeDialConfig({
      stepSize: 200,
      minLevel: 80,
      maxLevel: 20,
      transitionSeconds: -2,
      pressAction: "invalid-action",
      presetLevel: 10,
    });

    assert.equal(cfg.stepSize, 50);
    assert.equal(cfg.minLevel, 80);
    assert.equal(cfg.maxLevel, 80);
    assert.equal(cfg.transitionSeconds, undefined);
    assert.equal(cfg.pressAction, "toggle");
    assert.equal(cfg.presetLevel, 80);
  });

  it("allows 0 transition seconds explicitly", () => {
    const cfg = normalizeDialConfig({ transitionSeconds: "0" });
    assert.equal(cfg.transitionSeconds, 0);
  });
});

describe("calculateNextBrightness", () => {
  const defaultCfg = normalizeDialConfig({});

  it("adjusts brightness clockwise and counter-clockwise when light is on", () => {
    const up = calculateNextBrightness({
      currentLevel: 50,
      switchState: "on",
      ticks: 2,
      config: defaultCfg,
    });
    assert.deepEqual(up, {
      nextLevel: 60,
      nextSwitchState: "on",
      shouldSend: true,
    });

    const down = calculateNextBrightness({
      currentLevel: 50,
      switchState: "on",
      ticks: -3,
      config: defaultCfg,
    });
    assert.deepEqual(down, {
      nextLevel: 35,
      nextSwitchState: "on",
      shouldSend: true,
    });
  });

  it("clamps at maxLevel and avoids redundant commands when already pegged", () => {
    const atMax = calculateNextBrightness({
      currentLevel: 100,
      switchState: "on",
      ticks: 1,
      config: defaultCfg,
    });
    assert.deepEqual(atMax, {
      nextLevel: 100,
      nextSwitchState: "on",
      shouldSend: false,
    });
  });

  it("sets nextSwitchState to off when reaching 0", () => {
    const toZero = calculateNextBrightness({
      currentLevel: 5,
      switchState: "on",
      ticks: -2,
      config: defaultCfg,
    });
    assert.deepEqual(toZero, {
      nextLevel: 0,
      nextSwitchState: "off",
      shouldSend: true,
    });
  });

  it("does not turn light on when rotating counter-clockwise while off", () => {
    const cfg = normalizeDialConfig({ minLevel: 10, maxLevel: 100, stepSize: 5 });
    const ccwOff = calculateNextBrightness({
      currentLevel: 60,
      switchState: "off",
      ticks: -1,
      config: cfg,
    });
    assert.deepEqual(ccwOff, {
      nextLevel: 0,
      nextSwitchState: "off",
      shouldSend: false,
    });
  });

  it("ramps up smoothly from 0 when rotating clockwise while off", () => {
    const cwOff = calculateNextBrightness({
      currentLevel: 60,
      switchState: "off",
      ticks: 1,
      config: defaultCfg,
    });
    assert.deepEqual(cwOff, {
      nextLevel: 5,
      nextSwitchState: "on",
      shouldSend: true,
    });

    const cfgWithMin = normalizeDialConfig({ minLevel: 15, stepSize: 5 });
    const cwOffMin = calculateNextBrightness({
      currentLevel: 60,
      switchState: "off",
      ticks: 1,
      config: cfgWithMin,
    });
    assert.deepEqual(cwOffMin, {
      nextLevel: 15,
      nextSwitchState: "on",
      shouldSend: true,
    });
  });

  it("accumulates from pendingLevel during rapid rotation bursts", () => {
    const next = calculateNextBrightness({
      currentLevel: 20,
      switchState: "on",
      pendingLevel: 35,
      ticks: 2,
      config: defaultCfg,
    });
    assert.deepEqual(next, {
      nextLevel: 45,
      nextSwitchState: "on",
      shouldSend: true,
    });
  });

  it("returns shouldSend false when ticks is 0", () => {
    const res = calculateNextBrightness({
      currentLevel: 40,
      switchState: "on",
      ticks: 0,
      config: defaultCfg,
    });
    assert.equal(res.shouldSend, false);
    assert.equal(res.nextLevel, 40);
  });
});

describe("buildDialFeedback & areFeedbackPayloadsEqual", () => {
  it("renders percentage and indicator when on", () => {
    const fb = buildDialFeedback({
      settings: { deviceLabel: "Desk Lamp" },
      switchState: "on",
      level: 72,
    });
    assert.deepEqual(fb, {
      title: "Desk Lamp",
      value: "72%",
      indicator: { value: 72, range: { min: 0, max: 100 } },
    });
  });

  it("renders Off and 0 indicator when switch is off even if Hubitat retains last level", () => {
    const fb = buildDialFeedback({
      settings: { deviceLabel: "Desk Lamp" },
      switchState: "off",
      level: 72,
    });
    assert.deepEqual(fb, {
      title: "Desk Lamp",
      value: "Off",
      indicator: { value: 0, range: { min: 0, max: 100 } },
    });
  });

  it("selects optional on/off status icons when configured", () => {
    const settings = {
      deviceLabel: "Ceiling",
      statusMatchedImage: "data:image/png;base64,ON_IMG",
      statusUnmatchedImage: "data:image/png;base64,OFF_IMG",
    };

    const onFb = buildDialFeedback({ settings, switchState: "on", level: 50 });
    assert.equal(onFb.icon, "data:image/png;base64,ON_IMG");

    const offFb = buildDialFeedback({ settings, switchState: "off", level: 50 });
    assert.equal(offFb.icon, "data:image/png;base64,OFF_IMG");
  });

  it("compares feedback payloads accurately", () => {
    const a = buildDialFeedback({
      settings: { deviceLabel: "Lamp" },
      switchState: "on",
      level: 50,
    });
    const b = buildDialFeedback({
      settings: { deviceLabel: "Lamp" },
      switchState: "on",
      level: 50,
    });
    const c = buildDialFeedback({
      settings: { deviceLabel: "Lamp" },
      switchState: "on",
      level: 55,
    });

    assert.equal(areFeedbackPayloadsEqual(a, b), true);
    assert.equal(areFeedbackPayloadsEqual(a, c), false);
    assert.equal(areFeedbackPayloadsEqual(undefined, a), false);
  });
});
