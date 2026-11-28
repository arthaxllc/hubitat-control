import type { FeedbackPayload } from "@elgato/streamdeck";

export type DialPressAction = "toggle" | "on" | "off" | "preset" | "none";

export type HubitatBrightnessDialSettings = {
  // Hubitat Maker API connection (shared via global settings)
  hubIp?: string;
  appId?: string;
  accessToken?: string;

  // Device binding
  deviceId?: string;
  deviceLabel?: string;

  // Brightness dial configuration
  stepSize?: number | string;
  minLevel?: number | string;
  maxLevel?: number | string;
  transitionSeconds?: number | string;

  // Dial press / touchscreen tap behavior
  pressAction?: DialPressAction | string;
  presetLevel?: number | string;

  // Optional status icons shown in the $B1 layout icon slot
  statusMatchedImage?: string;
  statusUnmatchedImage?: string;
};

export type NormalizedDialConfig = {
  stepSize: number;
  minLevel: number;
  maxLevel: number;
  transitionSeconds?: number;
  pressAction: DialPressAction;
  presetLevel: number;
};

export type BrightnessStepInput = {
  currentLevel?: number;
  switchState?: "on" | "off";
  pendingLevel?: number;
  ticks: number;
  config: NormalizedDialConfig;
};

export type BrightnessStepResult = {
  nextLevel: number;
  nextSwitchState: "on" | "off";
  shouldSend: boolean;
};

export type DialFeedbackInput = {
  settings: HubitatBrightnessDialSettings;
  switchState?: "on" | "off";
  level?: number;
  statusText?: string;
};

export const DEFAULT_STEP_SIZE = 5;
export const DEFAULT_MIN_LEVEL = 0;
export const DEFAULT_MAX_LEVEL = 100;
export const DEFAULT_PRESET_LEVEL = 50;
export const DEFAULT_PRESS_ACTION: DialPressAction = "toggle";

const VALID_PRESS_ACTIONS = new Set<DialPressAction>([
  "toggle",
  "on",
  "off",
  "preset",
  "none",
]);

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

function parseFiniteNumber(raw: number | string | undefined): number | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }

  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : undefined;
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Normalize dial settings (which may arrive as strings from sdpi-components
 * textfields or as numbers from JSON) into safe, bounded runtime values.
 */
export function normalizeDialConfig(
  settings: HubitatBrightnessDialSettings | undefined,
): NormalizedDialConfig {
  const s = settings ?? {};

  const parsedStep = parseFiniteNumber(s.stepSize);
  const stepSize = clampInt(parsedStep ?? DEFAULT_STEP_SIZE, 1, 50);

  const parsedMin = parseFiniteNumber(s.minLevel);
  const minLevel = clampInt(parsedMin ?? DEFAULT_MIN_LEVEL, 0, 99);

  const parsedMax = parseFiniteNumber(s.maxLevel);
  const maxLevel = Math.max(
    minLevel,
    clampInt(parsedMax ?? DEFAULT_MAX_LEVEL, 1, 100),
  );

  const parsedTransition = parseFiniteNumber(s.transitionSeconds);
  const transitionSeconds =
    parsedTransition !== undefined && parsedTransition >= 0
      ? parsedTransition
      : undefined;

  const rawPressAction =
    typeof s.pressAction === "string"
      ? s.pressAction.trim().toLowerCase()
      : "";
  const pressAction: DialPressAction = VALID_PRESS_ACTIONS.has(
    rawPressAction as DialPressAction,
  )
    ? (rawPressAction as DialPressAction)
    : DEFAULT_PRESS_ACTION;

  const parsedPreset = parseFiniteNumber(s.presetLevel);
  const presetLevel = clampInt(
    parsedPreset ?? DEFAULT_PRESET_LEVEL,
    minLevel,
    maxLevel,
  );

  return {
    stepSize,
    minLevel,
    maxLevel,
    transitionSeconds,
    pressAction,
    presetLevel,
  };
}

/**
 * Calculate the next brightness level and switch state from a dial rotation event.
 */
export function calculateNextBrightness(
  input: BrightnessStepInput,
): BrightnessStepResult {
  const { currentLevel, switchState, pendingLevel, ticks, config } = input;

  if (!Number.isFinite(ticks) || ticks === 0) {
    const effectiveLevel =
      pendingLevel ?? (switchState === "off" ? 0 : (currentLevel ?? 0));
    const effectiveSwitch: "on" | "off" =
      switchState ?? (effectiveLevel > 0 ? "on" : "off");
    return {
      nextLevel: effectiveLevel,
      nextSwitchState: effectiveSwitch,
      shouldSend: false,
    };
  }

  // When the light is off and no rotation burst is in progress:
  // - Counter-clockwise ticks stay off (never unexpectedly turn the light on).
  // - Clockwise ticks ramp up smoothly starting from 0.
  if (switchState === "off" && pendingLevel === undefined) {
    if (ticks < 0) {
      return {
        nextLevel: 0,
        nextSwitchState: "off",
        shouldSend: false,
      };
    }

    const nextLevel = clampInt(
      ticks * config.stepSize,
      config.minLevel,
      config.maxLevel,
    );
    const nextSwitchState: "on" | "off" = nextLevel > 0 ? "on" : "off";
    return {
      nextLevel,
      nextSwitchState,
      shouldSend: nextLevel > 0 || config.minLevel > 0,
    };
  }

  const baseLevel = pendingLevel ?? currentLevel ?? 0;
  const nextLevel = clampInt(
    baseLevel + ticks * config.stepSize,
    config.minLevel,
    config.maxLevel,
  );
  const nextSwitchState: "on" | "off" = nextLevel > 0 ? "on" : "off";

  if (pendingLevel !== undefined) {
    return {
      nextLevel,
      nextSwitchState,
      shouldSend: true,
    };
  }

  const unchanged =
    currentLevel !== undefined &&
    nextLevel === currentLevel &&
    switchState === nextSwitchState;

  return {
    nextLevel,
    nextSwitchState,
    shouldSend: !unchanged,
  };
}

/**
 * Build a Stream Deck+ `$B1` encoder feedback payload.
 */
export function buildDialFeedback(input: DialFeedbackInput): FeedbackPayload {
  const { settings, switchState, level, statusText } = input;
  const title = (settings.deviceLabel ?? "").trim() || "Hubitat";

  let value: string;
  let indicatorValue: number;
  let isOn = false;

  if (statusText !== undefined) {
    value = statusText;
    indicatorValue = 0;
  } else if (switchState === "off" || level === 0) {
    value = "Off";
    indicatorValue = 0;
    isOn = false;
  } else if (level !== undefined) {
    value = `${level}%`;
    indicatorValue = clampInt(level, 0, 100);
    isOn = true;
  } else if (switchState === "on") {
    value = "On";
    indicatorValue = 100;
    isOn = true;
  } else {
    value = "--";
    indicatorValue = 0;
    isOn = false;
  }

  const payload: FeedbackPayload = {
    title,
    value,
    indicator: {
      value: indicatorValue,
      range: { min: 0, max: 100 },
    },
  };

  if (settings.statusMatchedImage || settings.statusUnmatchedImage) {
    const icon = isOn
      ? settings.statusMatchedImage
      : settings.statusUnmatchedImage;
    if (icon) {
      payload.icon = icon;
    }
  }

  return payload;
}

/**
 * Compare two `$B1` feedback payloads to avoid redundant `setFeedback` calls.
 */
export function areFeedbackPayloadsEqual(
  a: FeedbackPayload | undefined,
  b: FeedbackPayload | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}
